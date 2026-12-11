/**
 * `ob prose`: how ob checks the wording of a message written for a person
 * (docs/writing-style/implementation.md). `check` is the rule check; `reader` prints the reader's
 * description as the outside reader gets it; `learn` records a person's correction in their own
 * part of the project settings.
 */
import { existsSync, readFileSync } from "node:fs";
import { checkProse, RULES } from "./prose-rules.js";
import { loadProfile } from "./profile.js";
import { writeValues } from "./set.js";
import { MAX_READS, MAX_VERDICT_READS, PASS_LINE, proseRead, readInputs, readStatus, SPARE_LINE, type ReadResult } from "./prose-read.js";

interface Io { out: (s: string) => void; err: (s: string) => void; stdin?: () => string }

export const PROSE_USAGE = `ob prose <command>
  check <file>|- [--only <rule>,<rule>] [--json]   the rule check: "<line>: <rule>: <text>" per hit,
                              exit 1 on any hit, 0 on none; rules: ${RULES.join(", ")}
  read <file> [--reader owner] [--seen <file>]... [--job <file>] [--reads <n>] [--json] [--print-input]
                              a verdict by the outside reader: can this reader follow each sentence, and
                              could they do without it; --reads n judges on the middle of n reads (default 1);
                              exit 0 on a pass, 1 when it does not pass, 3 when the outside reader could not
                              run; --print-input calls no model
  status <file>               the record of a read of this exact text, or "not read" (exit 1)
  reader [--reader owner]     the reader's description, as the outside reader gets it
  learn --sentence "<text>" [--why "<what stopped them>"]   record a correction in your own settings:
  learn --word "<term>" --say "<plain words>"                 a sentence you could not follow, a term the
  learn --skip "<what they did not need>"                     rule check flags from now on, or what you did not need`;

export type ReaderKind = "owner";

const OWNER = "The project owner. A software engineer who built this product and reads its code. They did not watch the session that produced this message, and they read it once, with nothing else open: not the ticket, not the design, not the code. What they do not hold in mind is the inside of one piece of work: the numbered steps, sections, rows and versions of its documents, the names of files inside a skill, what a ticket or pull request number stands for unless the message says, and any label an agent made up while working.";
const OWNER_KNOWS = [
  "GitHub, pull requests, Slack and Claude Code",
  "the product's parts by the names its code uses",
  "ob's commands and working words: /ob:build, /ob:fix, skill, hook, design doc, increment, stack, draft, proof, eval, sample, gate, teeth, lander, profile",
];
/** How many of the newest stumbles and skips the outside reader is shown. */
export const NEWEST = 20;

export interface Reader { kind: ReaderKind; description: string; knows: string[]; stumbles: string[]; skips: string[] }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter((s) => s.trim()) : []);
const stringMap = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)])) : {};

/** The profile's values, or none when there is no readable profile. */
function profileValues(): Record<string, unknown> {
  try { return loadProfile().values; } catch { return {}; }
}

/** The reader's description from the settings: the owner, the person ob works with. */
export function readerOf(kind: ReaderKind, values: Record<string, unknown> = profileValues()): Reader {
  const own = typeof values["communication.reader"] === "string" ? (values["communication.reader"] as string).trim() : "";
  const knows = strings(values["communication.reader_knows"]);
  return {
    kind,
    description: own || OWNER,
    knows: knows.length ? knows : own ? [] : OWNER_KNOWS,
    stumbles: strings(values["communication.reader_stumbles"]).slice(-NEWEST),
    skips: strings(values["communication.reader_skips"]).slice(-NEWEST),
  };
}

/** The reader's description as text. Without stumbles and skips it is what every session starts with. */
export function renderReader(r: Reader, opts: { corrections?: boolean } = {}): string {
  const lines = ["The reader:", r.description];
  if (r.knows.length) lines.push("They know:", ...r.knows.map((k) => `- ${k}`));
  if (opts.corrections !== false) {
    if (r.stumbles.length) lines.push("Passages this reader has said they could not follow:", ...r.stumbles.map((s) => `- ${s}`));
    if (r.skips.length) lines.push("What this reader has said they did not need:", ...r.skips.map((s) => `- ${s}`));
  }
  return lines.join("\n");
}

/** The person's own words for the rule check. */
export function readerWords(values: Record<string, unknown> = profileValues()): Record<string, string> {
  return stringMap(values["communication.reader_words"]);
}

function readInput(arg: string, io: Io): string | null {
  if (arg === "-") {
    try { return io.stdin ? io.stdin() : readFileSync(0, "utf8"); } catch { return ""; }
  }
  if (!existsSync(arg)) { io.err(`ob prose: no file at ${arg}`); return null; }
  return readFileSync(arg, "utf8");
}

/** Flags of the form --name value, and the rest in order. Returns null on a flag without a value. */
function parseArgs(rest: string[], valued: string[], bare: string[]): { flags: Record<string, string>; on: Set<string>; args: string[] } | null {
  const flags: Record<string, string> = {};
  const on = new Set<string>();
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (valued.includes(a)) { const v = rest[++i]; if (v === undefined) return null; flags[a.slice(2)] = v; }
    else if (bare.includes(a)) on.add(a.slice(2));
    else if (a.startsWith("--") && a !== "-") return null;
    else args.push(a);
  }
  return { flags, on, args };
}

function check(rest: string[], io: Io): number {
  const p = parseArgs(rest, ["--only"], ["--json"]);
  if (!p || p.args.length !== 1) { io.err(PROSE_USAGE); return 64; }
  const only = p.flags.only === undefined ? undefined : p.flags.only.split(",").map((s) => s.trim()).filter(Boolean);
  if (only && (!only.length || only.some((r) => !(RULES as readonly string[]).includes(r)))) { io.err(PROSE_USAGE); return 64; }
  const text = readInput(p.args[0]!, io);
  if (text === null) return 2;
  const hits = checkProse(text, { only, extraWords: readerWords() });
  if (p.on.has("json")) io.out(JSON.stringify(hits.map(({ line, rule, message }) => ({ line, rule, message }))));
  else for (const h of hits) io.out(`${h.line}: ${h.rule}: ${h.message}`);
  return hits.length ? 1 : 0;
}

function learn(rest: string[], io: Io): number {
  const p = parseArgs(rest, ["--sentence", "--why", "--word", "--say", "--skip"], []);
  if (!p || p.args.length) { io.err(PROSE_USAGE); return 64; }
  const { sentence, why, word, say, skip } = p.flags;
  const kinds = [sentence, word, skip].filter((x) => x !== undefined).length;
  if (kinds !== 1 || (word !== undefined && !say?.trim()) || (why !== undefined && sentence === undefined) || (say !== undefined && word === undefined)) { io.err(PROSE_USAGE); return 64; }
  const values = loadProfile().values;
  const append = (path: string, item: string) => {
    const items = strings(values[path]);
    return { path, value: items.includes(item) ? items : [...items, item] };
  };
  let entry: { path: string; value: unknown };
  if (sentence !== undefined) entry = append("communication.reader_stumbles", `"${sentence.trim()}"${why?.trim() ? ` ${why.trim()}` : ""}`);
  else if (skip !== undefined) entry = append("communication.reader_skips", skip.trim());
  else entry = { path: "communication.reader_words", value: { ...readerWords(values), [word!.trim()]: say!.trim() } };
  for (const line of writeValues([entry])) io.out(line);
  return 0;
}

const pct = (x: number) => `${Math.round(100 * x)}%`;

/** A read's result as the writer reads it: what to answer, and whether it passed. */
export function renderRead(r: ReadResult): string {
  const lines = [`cannot follow: ${r.findings.length} of ${r.sentences} units`];
  for (const f of r.findings) lines.push(`  [${f.id}] line ${f.line}, ${f.kind}: "${f.quote}" ${f.why}`);
  lines.push(`could do without: ${r.spare.length} units`);
  for (const s of r.spare) lines.push(`  [${s.id}] line ${s.line}, ${s.kind} (${s.words} words): ${s.why}`);
  lines.push(`retelling: ${r.retelling}`);
  if (r.readShares) lines.push(`judged on the middle of ${r.readShares.length} reads, which could not follow ${r.readShares.map((x) => pct(x.keyShare)).join(", ")} and could do without ${r.readShares.map((x) => pct(x.spareShare)).join(", ")}; the findings above are the middle read's`);
  lines.push(`verdict ${r.read} of at most ${MAX_READS}: cannot follow ${pct(r.keyShare)} of units as a word, a pointer or a phrase (pass line ${pct(PASS_LINE)}); could do without ${pct(r.spareShare)} of words (pass line ${pct(SPARE_LINE)}); ${r.words} words, first draft ${r.firstWords}`);
  const why: string[] = [];
  if (r.keyShare > PASS_LINE) why.push("too many units the reader cannot follow");
  if (r.spareShare > SPARE_LINE) why.push("too many words the reader could do without");
  if (r.words > r.firstWords) why.push(`${r.words - r.firstWords} words longer than the first draft`);
  lines.push(r.pass ? "pass" : `not passed: ${why.join("; ")}`);
  return lines.join("\n");
}

function read(rest: string[], io: Io): number {
  const seen: string[] = [];
  const kept: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--seen") { const f = rest[++i]; if (!f) { io.err(PROSE_USAGE); return 64; } seen.push(f); }
    else kept.push(rest[i]!);
  }
  const p = parseArgs(kept, ["--reader", "--job", "--reads"], ["--json", "--print-input"]);
  const kind = p?.flags.reader ?? "owner";
  const reads = p?.flags.reads === undefined ? 1 : Number(p.flags.reads);
  if (!p || p.args.length !== 1 || kind !== "owner" || !Number.isInteger(reads) || reads < 1 || reads > MAX_VERDICT_READS) { io.err(PROSE_USAGE); return 64; }
  const file = p.args[0]!;
  for (const f of [file, ...seen, ...(p.flags.job ? [p.flags.job] : [])]) if (!existsSync(f)) { io.err(`ob prose: no file at ${f}`); return 2; }
  if (p.on.has("print-input")) {
    const i = readInputs(readFileSync(file, "utf8"), { reader: kind, seen, job: p.flags.job });
    io.out(`==== the first question's instructions\n${i.reader}\n==== the second question's instructions\n${i.needs}\n==== the numbered message, the input of both\n${i.numbered}`);
    return 0;
  }
  const r = proseRead({ file, reader: kind, seen, job: p.flags.job, reads });
  if (!r.result) { io.err(`ob prose read: the outside reader could not run: ${r.error}. Send the message with the rule check only, and say so.`); return 3; }
  io.out(p.on.has("json") ? JSON.stringify(r.result) : renderRead(r.result));
  return r.code;
}

export function proseCommand(cmd: string | undefined, rest: string[], io: Io): number {
  if (cmd === "check") return check(rest, io);
  if (cmd === "read") return read(rest, io);
  if (cmd === "status") {
    if (rest.length !== 1) { io.err(PROSE_USAGE); return 64; }
    const r = readStatus(rest[0]!);
    if (!r) { io.out("not read"); return 1; }
    io.out(`read ${r.at} by ${r.model}, read ${r.read} of its chain: ${r.pass ? "pass" : "not passed"}\n${renderRead(r)}`);
    return 0;
  }
  if (cmd === "learn") return learn(rest, io);
  if (cmd === "reader") {
    const p = parseArgs(rest, ["--reader"], []);
    const kind = p?.flags.reader ?? "owner";
    if (!p || p.args.length || kind !== "owner") { io.err(PROSE_USAGE); return 64; }
    io.out(renderReader(readerOf(kind)));
    return 0;
  }
  io.err(PROSE_USAGE);
  return 64;
}
