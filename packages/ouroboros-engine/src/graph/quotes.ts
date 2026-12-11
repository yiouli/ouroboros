/**
 * The check behind `ob context record`'s quotes: a person's words are recorded only once they are found word for
 * word where that person typed them. What a person said is read from the files Claude Code itself keeps for each
 * session, and the graph keeps no copy of them. An entry counts as a person's words when it is:
 *
 *   - a prompt or a slash command whose `turnOrigin` is `human`;
 *   - a prompt whose `turnOrigin` is `sdk`, which a program submitted, and only for a command that
 *     runs in that session: ob's own headless runs submit prompts that hold copies of other text,
 *     an agent's brief among them, so such a prompt of another session says nothing of who wrote it;
 *   - an answer of an answered question prompt, with its question and options;
 *   - what the person typed when they refused a tool call in a terminal session.
 *
 * Whatever Claude Code marks `isMeta`, `isCompactSummary` or `isSidechain` is never a person's
 * words, whatever `turnOrigin` it carries, and neither is any other entry: a helper agent's
 * report, a task notification, a tool result, a local command's output, what an agent wrote. A
 * file in which no entry holds a `turnOrigin` is read by what `userText` gives, and a prompt of
 * it counts as a program's when its session ran under one (`entrypoint` is `sdk-cli`).
 *
 * The owner's words the command center relay carried to a session are found in the relay's own session.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { entries, projectSlug, userText, type SessionEntry } from "@pixie/ob-cli/session";

/** Where a check runs: the repository, the folder it was called in, and its environment. */
export interface QuoteContext { root: string; cwd: string; env: NodeJS.ProcessEnv }

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const git = (c: QuoteContext, args: string[]): string | null => {
  try { return execFileSync("git", args, { cwd: c.root, env: c.env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 }); } catch { return null; }
};

/**
 * The words of `quote` as they stand in `text`, or null when `text` doesn't hold them. A quote is
 * found when it appears in the text once every run of white space, in both, is read as one space.
 */
export function quoteIn(text: string, quote: string): string | null {
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  return new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")).exec(text)?.[0] ?? null;
}

// ---- what a person said --------------------------------------------------------------------------

const LIMIT = "A sentence can be quoted only on the machine that holds its session, and only while Claude Code still keeps that session.";
/** What an entry is when no person typed it, as a refusal names it. */
const NEVER = {
  agent: "what an agent wrote", sidechain: "a helper agent's own conversation", question: "a question prompt's own text", result: "a tool result",
  summary: "a compaction summary", report: "a helper agent's report", notification: "a task notification", output: "a local command's output",
  added: "text that Claude Code added", program: "a prompt that a program submitted", unmarked: "an entry that Claude Code doesn't mark as a person's",
};
/** The tags Claude Code opens its own text with, in a user entry it doesn't mark `isMeta`. */
const OUTPUT = /^\s*<local-command-std(?:out|err)>/;
const NOTIFICATION = /^\s*<task-notification>/;

interface Words { kind: "said" | "answer"; text: string; via?: "sdk"; question?: string; options?: { label: string; description: string }[] }

/** Each answer of an answered question prompt, with the question it was given to and that question's options. */
function answers(result: Record<string, unknown>): Words[] {
  const asked = Array.isArray(result.questions) ? result.questions.filter(isObject) : [];
  return Object.entries(result.answers as Record<string, unknown>).flatMap(([question, answer]): Words[] => {
    if (!isText(answer)) return [];
    const options = asked.find((q) => q.question === question)?.options;
    return [{
      kind: "answer", text: answer, ...(isText(question) ? { question } : {}),
      options: (Array.isArray(options) ? options : []).filter(isObject).filter((o) => isText(o.label)).map((o) => ({ label: o.label as string, description: typeof o.description === "string" ? o.description : "" })),
    }];
  });
}

/**
 * What an entry holds: the words a person said in it, and what its other text is. `marked` says
 * the file holds a `turnOrigin` somewhere, and `own` that the command runs in the file's session.
 */
function readEntry(e: SessionEntry, marked: boolean, own: boolean): { words: Words[]; other: string } {
  const none = (other: string) => ({ words: [], other });
  if (e.type === "assistant") return none(NEVER.agent);
  if (e.type !== "user") return none("");
  if (e.isSidechain) return none(NEVER.sidechain);
  const result = e.toolUseResult;
  if (isObject(result) && isObject(result.answers)) return { words: answers(result), other: NEVER.question };
  // A refusal typed in a terminal. How Claude Code keeps one that a program passes on is not known, so that one is not read.
  if (e.toolDenialKind === "user-rejected" && isText(e.userFeedback) && e.entrypoint === "cli") return { words: [{ kind: "said", text: e.userFeedback }], other: NEVER.result };
  if (e.isCompactSummary) return none(NEVER.summary);
  const content = e.message?.content;
  if (result !== undefined || (Array.isArray(content) && content.some((b) => isObject(b) && b.type === "tool_result"))) return none(NEVER.result);
  const raw = typeof content === "string" ? content : "";
  if (e.turnOrigin === "peer") return none(NEVER.report);
  if (e.turnOrigin === "task_notification" || NOTIFICATION.test(raw)) return none(NEVER.notification);
  if (OUTPUT.test(raw)) return none(NEVER.output);
  if (e.isMeta) return none(NEVER.added);
  const text = userText(e);
  if (!text.trim()) return none("");
  // A program submitted the prompt: its turnOrigin says so, or, in a file that holds none, the way its session ran.
  if (marked ? e.turnOrigin === "sdk" : e.entrypoint === "sdk-cli") return own ? { words: [{ kind: "said", text, via: "sdk" }], other: "" } : none(NEVER.program);
  if (!marked || e.turnOrigin === "human") return { words: [{ kind: "said", text }], other: "" };
  return none(NEVER.unmarked);
}

/** Every piece of text an entry holds, for saying where a quote that no person typed was found. */
function everyText(e: SessionEntry): string[] {
  const out: string[] = [];
  const collect = (v: unknown, depth: number): void => {
    if (typeof v === "string") out.push(v);
    else if (depth < 8 && Array.isArray(v)) for (const x of v) collect(x, depth + 1);
    else if (depth < 8 && isObject(v)) for (const x of Object.values(v)) collect(x, depth + 1);
  };
  collect(e.message?.content, 0);
  if (isObject(e.toolUseResult)) collect(e.toolUseResult.questions, 0);
  return out;
}

/** The folders Claude Code keeps the project's sessions in: one for the main checkout and one for each worktree. */
export function sessionFolders(c: QuoteContext): { config: string; folders: string[] } {
  const config = c.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let checkouts = (git(c, ["worktree", "list", "--porcelain"]) ?? "").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
  if (!checkouts.length) { try { checkouts = [realpathSync(c.root)]; } catch { checkouts = [c.root]; } }
  return { config, folders: [...new Set(checkouts.map((path) => join(config, "projects", projectSlug(path))))] };
}

interface SessionFile { id: string; file: string; changed: number }

/** The session files of those folders, the one that changed last first. A helper agent's file sits in a folder of its session and is not one of them. */
function sessionFiles(folders: string[]): SessionFile[] {
  const out: SessionFile[] = [];
  for (const dir of folders) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      try { const s = statSync(join(dir, name)); if (s.isFile()) out.push({ id: name.slice(0, -".jsonl".length), file: join(dir, name), changed: s.mtimeMs }); } catch { /* gone since it was listed */ }
    }
  }
  return out.sort((a, b) => b.changed - a.changed || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

interface Said extends Words { session: string; entry?: string; at?: string; quote: string }
/** A line of a session's file that is a user or an assistant entry. Every other line, a request's record among them, holds nobody's words. */
const SPOKEN = /"type"\s*:\s*"(?:user|assistant)"/;

/**
 * Reads the files newest first for an entry in which a person said the quote, and stops at the
 * first that holds one, taking its newest such entry. `elsewhere` names up to three sessions
 * that hold the quote only where no person typed it.
 */
function findSaid(files: SessionFile[], quote: string, own: string | undefined): { said?: Said; elsewhere: { session: string; what: string }[]; unread: number } {
  // JSON never escapes a letter or a digit, so a line that holds the quote holds each of its runs of
  // them as it is. A file without the three longest is skipped unread. Of the others, only the lines
  // of a user or an assistant entry that hold them are parsed, and the ones that say whether the file
  // is marked. A quote with no such run skips nothing.
  const pins = [...new Set(quote.match(/[A-Za-z0-9]+/g) ?? [])].sort((a, b) => b.length - a.length).slice(0, 3);
  const keep = (line: string) => SPOKEN.test(line) && (line.includes('"turnOrigin"') || pins.every((p) => line.includes(p)));
  const elsewhere: { session: string; what: string }[] = [];
  let unread = 0;
  for (const s of files) {
    let all: SessionEntry[];
    try {
      if (pins.length) { const bytes = readFileSync(s.file); if (!pins.every((p) => bytes.includes(p))) continue; }
      all = entries(s.file, keep);
    } catch { unread++; continue; }
    const marked = all.some((e) => e.type === "user" && typeof e.turnOrigin === "string");
    let other = "";
    for (const e of all.reverse()) {
      const read = readEntry(e, marked, s.id === own);
      for (const w of read.words) {
        const found = quoteIn(w.text, quote);
        if (found !== null) return { said: { ...w, session: s.id, ...(isText(e.uuid) ? { entry: e.uuid } : {}), ...(isText(e.timestamp) && !Number.isNaN(Date.parse(e.timestamp)) ? { at: e.timestamp } : {}), quote: found }, elsewhere, unread };
      }
      if (read.other && other !== NEVER.program && (!other || read.other === NEVER.program) && everyText(e).some((t) => quoteIn(t, quote) !== null)) other = read.other;
    }
    if (other && elsewhere.length < 3) elsewhere.push({ session: s.id, what: other });
  }
  return { elsewhere, unread };
}

/** Whether a person typed or answered the quote, word for word, in a session of the project that Claude Code still keeps. */
export function personSaid(c: QuoteContext, quote: string): boolean {
  return Boolean(findSaid(sessionFiles(sessionFolders(c).folders), quote, c.env.CLAUDE_CODE_SESSION_ID || undefined).said);
}


// ---- what the owner said through the command center relay ------------------------------------------

/**
 * The folder the command center runs its relay sessions in: `relay/` under its state folder, which
 * is `PIXIE_RELAY_STATE_DIR`, or `~/.pixie-relay` when that is unset (`command-center/relay/src/config.ts`).
 */
function relayFolder(c: QuoteContext): string {
  const home = c.env.HOME || homedir();
  const set = c.env.PIXIE_RELAY_STATE_DIR;
  const state = set ? (set === "~" ? home : set.startsWith("~/") ? join(home, set.slice(2)) : set) : join(home, ".pixie-relay");
  return join(resolve(state), "relay");
}

/** The owner's whole message in a relay's prompt: the text between its `<owner-message>` and `</owner-message>` lines. */
const OWNER_MESSAGE = /^<owner-message>\n([\s\S]*?)\n<\/owner-message>$/m;
type Fields = SessionEntry & { origin?: { kind?: unknown; name?: unknown; body?: unknown }; promptSource?: unknown };
const timeOf = (e: SessionEntry) => (isText(e.timestamp) && !Number.isNaN(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : null);

/** The relay's prompt that carried the quote into `session` (the running one, unless named), or why none did. */
export function relayedWords(c: QuoteContext, quote: string, named?: string):
  { best: { session: string; entry: string; at: number; text: string; quote: string } } | { why: string } {
  const session = named ?? (c.env.CLAUDE_CODE_SESSION_ID || undefined);
  if (!session) return { why: "the command names no session: give --session <id>, or run it in the session the relayed message reached" };
  const { config, folders } = sessionFolders(c);
  const own = sessionFiles(folders).find((f) => f.id === session);
  if (!own) return { why: `Claude Code keeps no session ${session} of this project under ${join(config, "projects")}. ${LIMIT}` };
  let peers: number[] = [];
  try {
    peers = (entries(own.file) as Fields[]).filter((e) => e.type === "user" && isObject(e.origin) && e.origin.kind === "peer"
      && typeof e.origin.name === "string" && e.origin.name.startsWith("relay-") && isText(e.origin.body) && quoteIn(e.origin.body, quote) !== null)
      .map((e) => timeOf(e) ?? own.changed).sort((a, b) => b - a);
  } catch { return { why: `session ${session}'s file could not be read` }; }
  if (!peers.length) return { why: `no peer message from the relay in session ${session} holds the quote word for word` };
  const latest = peers[0]!;
  const relayDir = join(config, "projects", projectSlug(relayFolder(c)));
  let best: { session: string; entry: string; at: number; text: string; quote: string } | undefined;
  for (const f of sessionFiles([relayDir])) {
    let all: SessionEntry[];
    try { all = entries(f.file, (line) => line.includes("owner-message") && SPOKEN.test(line)); } catch { continue; }
    for (const e of all as Fields[]) {
      if (e.type !== "user" || e.promptSource !== "sdk" || e.isSidechain || !isText(e.uuid)) continue;
      const when = timeOf(e);
      if (when === null || when > latest || (best && when <= best.at)) continue;
      const content = e.message?.content;
      const raw = typeof content === "string" ? content : Array.isArray(content) ? content.filter(isObject).filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n") : "";
      const owner = OWNER_MESSAGE.exec(raw)?.[1];
      const found = owner === undefined ? null : quoteIn(owner, quote);
      // A prompt counts only at or before a peer message that holds the same words.
      if (owner !== undefined && found !== null && peers.some((p) => when <= p)) best = { session: f.id, entry: e.uuid, at: when, text: owner, quote: found };
    }
  }
  if (!best) return { why: `no prompt of the relay's sessions holds the quote word for word between its owner-message lines, at or before the peer message, under ${relayDir}. ${LIMIT}` };
  return { best };
}
