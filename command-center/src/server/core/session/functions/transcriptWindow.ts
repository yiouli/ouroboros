import type { FileSystem } from "@effect/platform";
import { Effect, Option } from "effect";

/**
 * How much of a transcript the session page loads at once (GH-291). A page shows a turn: the
 * last message the person typed and everything after it. A long autonomous turn stops at these
 * caps, which hold far more than two screens of conversation, so a turn of a few thousand tool
 * calls or one with large tool outputs never sends the browser more than it can render.
 */
export const WINDOW_MAX_ENTRIES = 200;
export const WINDOW_MAX_BYTES = 4 * 1024 * 1024;
/** Entries appended since the page's last read are sent alone up to this size, else a fresh window. */
export const AFTER_MAX_BYTES = 2 * WINDOW_MAX_BYTES;
const CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;

/** A byte-range view of one transcript file. */
export type TranscriptReader = {
  readonly size: number;
  readonly read: (start: number, end: number) => Effect.Effect<Uint8Array, unknown>;
};

/** One complete transcript line and the byte offset it starts at. */
export type TranscriptLine = { readonly start: number; readonly text: string };

export type TranscriptWindow = {
  readonly lines: readonly TranscriptLine[];
  /** Where the next older window ends, or null when this window starts at the file's start. */
  readonly olderCursor: number | null;
  /** The offset just past this window's last complete line. */
  readonly endOffset: number;
};

const decoder = new TextDecoder();

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b: unknown) =>
      typeof b === "object" &&
      b !== null &&
      "type" in b &&
      b.type === "text" &&
      "text" in b &&
      typeof b.text === "string"
        ? [b.text]
        : [],
    )
    .join("\n\n");
};

/**
 * Whether a transcript line is a message a person typed: a user entry with text, not a tool
 * result, a meta entry, the summary Claude Code writes after compacting, or a command caveat.
 */
export const isTypedUserLine = (line: string): boolean => {
  if (!line.includes('"user"')) return false;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof entry !== "object" || entry === null) return false;
  const field = (o: object, key: string): unknown => Reflect.get(o, key);
  if (field(entry, "type") !== "user") return false;
  if (field(entry, "isMeta") === true || field(entry, "isCompactSummary") === true) return false;
  const message = field(entry, "message");
  if (typeof message !== "object" || message === null) return false;
  const text = textOf(field(message, "content")).trim();
  return text !== "" && !text.startsWith("<");
};

const isCompleteJson = (line: string): boolean => {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
};

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

/**
 * The offset just past the file's last complete line. A last line with no newline yet is one
 * Claude Code is still writing, unless it already parses whole.
 */
const completeEnd = (reader: TranscriptReader) =>
  Effect.gen(function* () {
    let end = reader.size;
    let tail: Uint8Array = new Uint8Array(0);
    while (end > 0) {
      const start = Math.max(0, end - CHUNK_BYTES);
      tail = concat(yield* reader.read(start, end), tail);
      end = start;
      const at = tail.lastIndexOf(NEWLINE);
      if (at === tail.length - 1) return reader.size;
      if (at >= 0) {
        const last = decoder.decode(tail.subarray(at + 1));
        return isCompleteJson(last) ? reader.size : start + at + 1;
      }
    }
    return isCompleteJson(decoder.decode(tail)) ? reader.size : 0;
  });

/**
 * The window that ends at `end` (a line boundary, or null for the file's end): back to the last
 * message a person typed before it, or to the caps, whichever comes first. At least one line is
 * included when there is one, however large.
 */
export const readWindowBefore = (reader: TranscriptReader, end: number | null) =>
  Effect.gen(function* () {
    const endOffset = end === null ? yield* completeEnd(reader) : Math.min(end, reader.size);
    const lines: TranscriptLine[] = [];
    let bytes = 0;
    let pos = endOffset;
    let carry: Uint8Array = new Uint8Array(0);

    // Take one line, newest first; true once the window is full.
    const take = (lineStart: number, raw: Uint8Array): boolean => {
      const text = decoder.decode(raw);
      if (text.trim() === "") return false;
      lines.push({ start: lineStart, text });
      bytes += raw.length + 1;
      return (
        isTypedUserLine(text) || lines.length >= WINDOW_MAX_ENTRIES || bytes >= WINDOW_MAX_BYTES
      );
    };
    const done = (): TranscriptWindow => {
      lines.reverse();
      const first = lines[0]?.start ?? 0;
      return { lines, olderCursor: first > 0 ? first : null, endOffset };
    };

    while (pos > 0) {
      const start = Math.max(0, pos - CHUNK_BYTES);
      // The chunk, then the unfinished first line of the chunk after it, which has no newline.
      const buffer = concat(yield* reader.read(start, pos), carry);
      pos = start;
      let segmentEnd = buffer.length;
      for (let i = buffer.length - 1; i >= 0; i--) {
        if (buffer[i] !== NEWLINE) continue;
        if (take(start + i + 1, buffer.subarray(i + 1, segmentEnd))) return done();
        segmentEnd = i;
      }
      // The part before the chunk's first newline is a whole line only at the file's start.
      if (start === 0) {
        take(0, buffer.subarray(0, segmentEnd));
        return done();
      }
      carry = buffer.subarray(0, segmentEnd);
    }
    return done();
  });

/**
 * The complete lines after `from`, or null when `from` is no longer a line boundary inside the
 * file (it shrank or was replaced) or more than {@link AFTER_MAX_BYTES} were appended, so the
 * caller sends a fresh window instead.
 */
export const readLinesAfter = (reader: TranscriptReader, from: number) =>
  Effect.gen(function* () {
    if (from > reader.size) return null;
    if (from > 0) {
      const before = yield* reader.read(from - 1, from);
      if (before[0] !== NEWLINE) return null;
    }
    const end = yield* completeEnd(reader);
    if (end <= from) return { lines: [], endOffset: from };
    if (end - from > AFTER_MAX_BYTES) return null;
    const buffer = yield* reader.read(from, end);
    const lines: TranscriptLine[] = [];
    let lineStart = 0;
    for (let i = 0; i <= buffer.length; i++) {
      if (i < buffer.length && buffer[i] !== NEWLINE) continue;
      const text = decoder.decode(buffer.subarray(lineStart, i));
      if (text.trim() !== "") lines.push({ start: from + lineStart, text });
      lineStart = i + 1;
    }
    return { lines, endOffset: end };
  });

/** A reader over a transcript file, open for the scope's duration. */
export const openTranscriptReader = (fs: FileSystem.FileSystem, filePath: string) =>
  Effect.gen(function* () {
    const file = yield* fs.open(filePath, { flag: "r" });
    const info = yield* file.stat;
    const reader: TranscriptReader = {
      size: Number(info.size),
      read: (start, end) =>
        Effect.gen(function* () {
          if (end <= start) return new Uint8Array(0);
          yield* file.seek(start, "start");
          const out = new Uint8Array(end - start);
          let filled = 0;
          while (filled < out.length) {
            const chunk = yield* file.readAlloc(out.length - filled);
            if (Option.isNone(chunk) || chunk.value.length === 0) break;
            out.set(chunk.value, filled);
            filled += chunk.value.length;
          }
          return filled === out.length ? out : out.subarray(0, filled);
        }),
    };
    return reader;
  });
