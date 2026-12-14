/* oxlint-disable no-restricted-imports */
/* Exception: the mirror reads a session's transcript file directly, outside any Effect fiber. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { signedOutReply } from "../../../../lib/signed-out/signedOut.ts";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import { textOf, typedText } from "../../session/functions/typedText.ts";
import type { ExtendedConversation } from "../../types.ts";

/** A transcript entry as a chat thread sees it: a reply to post, typed text, or nothing to post. */
/** `at`: when the entry was written, in ms, when the transcript says; catch-up keeps the last 24 hours by it. */
export type MirrorEntry =
  | { uuid: string; kind: "reply"; text: string; at?: number }
  | { uuid: string; kind: "user"; text: string; at?: number }
  /**
   * A message written while a turn ran, which Claude Code records as a `queued_command` attachment
   * holding its text, never as a user entry. Only a supervisor's is posted (GH-717).
   */
  | { uuid: string; kind: "queued"; text: string; at?: number }
  /** A message another Claude Code session sent, such as the supervisor's (SV-R66), with its words as sent. */
  | { uuid: string; kind: "peer"; text: string; at?: number }
  | { uuid: string; kind: "other"; at?: number };

/** The model Claude Code names on a reply it wrote itself rather than the model (GH-492). */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * The text posted for a turn Claude Code could not run (GH-492): a warning, with what to do when
 * the cause is one the owner fixes on the machine, and Claude Code's own words quoted under it. A
 * failed sign-in says what the owner's direct message says (SV-R80).
 */
const errorReply = (error: string | undefined, text: string, machine: string): string => {
  if (error === "authentication_failed") return signedOutReply(machine, text);
  const quoted = text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const headline =
    error === "rate_limit"
      ? // Claude Code's own words, quoted below, say when the limit resets (GH-670).
        ":no_entry_sign: **The Claude Code account on this machine hit its usage limit**, so this session cannot answer until the limit resets. " +
        "Send your message again after that."
      : ":warning: **Claude Code could not answer.**";
  return `${headline}\n\n${quoted}`;
};

/**
 * Each entry with a uuid, read for the mirror: an assistant entry's text blocks (tool calls and
 * thinking skipped), a person's typed text. `machine` is the machine's name in Slack, which a
 * failed sign-in's reply names.
 */
export const toMirrorEntries = (
  conversations: readonly ExtendedConversation[],
  machine = "this machine",
): MirrorEntry[] =>
  conversations.flatMap((c): MirrorEntry[] => {
    if (!("uuid" in c) || typeof c.uuid !== "string") return [];
    const { uuid } = c;
    const written =
      "timestamp" in c && typeof c.timestamp === "string" ? Date.parse(c.timestamp) : Number.NaN;
    const when = Number.isNaN(written) ? {} : { at: written };
    if (c.type === "assistant") {
      const text = textOf(c.message.content).trim();
      const isError = c.isApiErrorMessage === true;
      // Claude Code's own placeholders, such as "No response requested." after a killed turn.
      const isPlaceholder = !isError && c.message.model === SYNTHETIC_MODEL;
      if (text === "" || isPlaceholder) return [{ uuid, kind: "other", ...when }];
      return [
        { uuid, kind: "reply", text: isError ? errorReply(c.error, text, machine) : text, ...when },
      ];
    }
    if (c.type === "user") {
      // Tool results, command caveats and other meta entries are not something a person typed.
      const text = typedText(c);
      if (text !== null) return [{ uuid, kind: "user", text, ...when }];
      if (c.origin?.kind === "peer" && c.origin.body !== undefined)
        return [{ uuid, kind: "peer", text: c.origin.body, ...when }];
      return [{ uuid, kind: "other", ...when }];
    }
    if (
      c.type === "attachment" &&
      c.attachment.type === "queued_command" &&
      "prompt" in c.attachment &&
      typeof c.attachment.prompt === "string" &&
      c.attachment.prompt.trim() !== ""
    )
      return [{ uuid, kind: "queued", text: c.attachment.prompt.trim(), ...when }];
    return [{ uuid, kind: "other", ...when }];
  });

/** The entries after `uuid`, or all of them when it is null or no longer in the file (design §6.5). */
export const entriesAfter = (
  entries: readonly MirrorEntry[],
  uuid: string | null,
): MirrorEntry[] => {
  if (uuid === null) return [...entries];
  const at = entries.findIndex((e) => e.uuid === uuid);
  return at < 0 ? [...entries] : entries.slice(at + 1);
};

/**
 * How much of a transcript a chat thread reads at a time (GH-291). Reading a whole transcript
 * runs on the thread that also holds the Slack connection: an 85 MB one held it for seconds,
 * past Slack's 5-second ping, so Slack dropped and reconnected in a loop. A thread only ever
 * needs the end of its session, so reads go backwards from the end and stop at the budget.
 */
const CHUNK_BYTES = 256 * 1024;
/** The budget: enough for a long turn's replies, small enough to parse in a few tens of ms. */
export const TAIL_BYTES = 1024 * 1024;
/** Past the budget only to finish one entry larger than it, so a huge entry still shows. */
const MAX_BYTES = 32 * 1024 * 1024;

const readAt = (fd: number, position: number, length: number): Buffer => {
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return read === length ? buffer : buffer.subarray(0, read);
};

/** The complete lines of `buffer`, dropping its first line when it starts mid-file. */
const completeLines = (buffer: Buffer, atStart: boolean): string => {
  if (atStart) return buffer.toString("utf8");
  const newline = buffer.indexOf(0x0a);
  return newline < 0 ? "" : buffer.subarray(newline + 1).toString("utf8");
};

/**
 * The thread's entries after `uuid`, read from the end of the transcript (GH-291): back to the
 * entry `uuid` names, or for a thread with no place yet (null) back to the last message the
 * owner typed. Either way the read stops at {@link TAIL_BYTES}, and then the newest entries
 * within it are a gap the caller summarizes. A transcript shorter than that is read whole, and
 * a `uuid` not in it gives every entry, as before. `from` is when the first entry returned was
 * written, which is where a summary of them starts.
 */
export const readTranscriptTail = (
  filePath: string,
  uuid: string | null,
  machine?: string,
): { entries: MirrorEntry[]; bytesRead: number; from: number | null } => {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return { entries: [], bytesRead: 0, from: null };
  }
  try {
    const size = fstatSync(fd).size;
    const needle = uuid === null ? null : Buffer.from(`"uuid":"${uuid}"`);
    const chunks: Buffer[] = [];
    let position = size;
    let bytesRead = 0;
    // Each step looks only at the chunk it read, so a read past the budget stays linear.
    let lineStartSeen = false; // a newline that starts a complete line is in the window
    let anchorSeen = false; // the anchor is in the window
    let anchorComplete = false; // and a newline before it, so its line is whole
    while (position > 0) {
      const length = Math.min(CHUNK_BYTES, position);
      position -= length;
      const chunk = readAt(fd, position, length);
      const isLast = chunks.length === 0;
      const newline = chunk.indexOf(0x0a);
      if (anchorSeen && newline >= 0) anchorComplete = true;
      if (needle !== null && !anchorSeen) {
        // The needle may straddle this chunk and the one after it.
        const after = chunks[0]?.subarray(0, needle.length - 1) ?? Buffer.alloc(0);
        const at = Buffer.concat([chunk, after]).indexOf(needle);
        anchorSeen = at >= 0;
        anchorComplete = anchorSeen && newline >= 0 && newline < at;
      }
      chunks.unshift(chunk);
      bytesRead += length;
      // The file's final newline ends the last line; it starts none.
      if (newline >= 0 && !(isLast && newline === chunk.length - 1)) lineStartSeen = true;
      if (position === 0) break;
      if (anchorComplete) break;
      if (bytesRead >= MAX_BYTES || (bytesRead >= TAIL_BYTES && lineStartSeen)) break;
    }
    const conversations = parseJsonl(completeLines(Buffer.concat(chunks), position === 0));
    const all = toMirrorEntries(conversations, machine);
    const lastTyped = all.findLastIndex((e) => e.kind === "user");
    const entries =
      uuid !== null ? entriesAfter(all, uuid) : lastTyped < 0 ? all : all.slice(lastTyped);
    const first = entries[0];
    const firstEntry =
      first === undefined
        ? undefined
        : conversations.find((c) => "uuid" in c && c.uuid === first.uuid);
    const at =
      firstEntry !== undefined &&
      "timestamp" in firstEntry &&
      typeof firstEntry.timestamp === "string"
        ? Date.parse(firstEntry.timestamp)
        : Number.NaN;
    return { entries, bytesRead, from: Number.isNaN(at) ? null : at };
  } finally {
    closeSync(fd);
  }
};

/** The entries after `uuid`, from the end of the transcript only (see {@link readTranscriptTail}). */
export const readEntriesAfter = (
  filePath: string,
  uuid: string | null,
  machine?: string,
): MirrorEntry[] => readTranscriptTail(filePath, uuid, machine).entries;

/** What a compaction writes in the transcript; the session's context window starts after it. */
const COMPACT_BOUNDARY = Buffer.from('"compact_boundary"');

/**
 * The session's context window (quiet-slack design, "Dive in"): the entries after the last
 * compaction, or the whole transcript when it was never compacted, without the summary Claude Code
 * writes after compacting. The file is read backwards to the last compaction, up to
 * {@link MAX_BYTES}, so a long transcript is never read whole for it.
 */
export const contextWindowEntries = (filePath: string, machine?: string): MirrorEntry[] => {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return [];
  }
  try {
    const chunks: Buffer[] = [];
    let position = fstatSync(fd).size;
    let bytesRead = 0;
    // Once the boundary is seen, reading goes on only until the start of its line is in.
    let boundarySeen = false;
    while (position > 0 && bytesRead < MAX_BYTES) {
      const length = Math.min(CHUNK_BYTES, position);
      position -= length;
      const chunk = readAt(fd, position, length);
      if (boundarySeen && chunk.includes(0x0a)) {
        chunks.unshift(chunk);
        break;
      }
      // The needle may straddle this chunk and the one after it.
      const after = chunks[0]?.subarray(0, COMPACT_BOUNDARY.length - 1) ?? Buffer.alloc(0);
      const at = Buffer.concat([chunk, after]).lastIndexOf(COMPACT_BOUNDARY);
      chunks.unshift(chunk);
      bytesRead += length;
      if (at < 0) continue;
      boundarySeen = true;
      if (chunk.lastIndexOf(0x0a, at) >= 0) break;
    }
    const conversations = parseJsonl(completeLines(Buffer.concat(chunks), position === 0));
    const boundary = conversations.findLastIndex(
      (c) => c.type === "system" && "subtype" in c && c.subtype === "compact_boundary",
    );
    return toMirrorEntries(
      conversations
        .slice(boundary + 1)
        .filter((c) => !("isCompactSummary" in c && c.isCompactSummary === true)),
      machine,
    );
  } finally {
    closeSync(fd);
  }
};
