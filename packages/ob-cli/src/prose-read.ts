/**
 * The outside reader of `ob prose read` (docs/writing-style/implementation.md, "The outside reader").
 * Each read numbers the message's units and asks two separate model calls, one after the other,
 * with no tools and no settings: can this reader follow each unit, and could they do without it.
 * The reader's description goes into the instructions and the numbered message alone into the
 * input, the layout the kept examples pin.
 *
 * A read keeps a record under the fingerprint of the exact text, which the send guard looks up, and
 * a chain per file path, so a rewrite is measured against its own first draft.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { claudeRunner, replyObject, resultText, type ClaudeRunner } from "./session.js";
import { pluginRoot } from "./mcpconfig.js";
import { loadProfile } from "./profile.js";
import { readerOf, type ReaderKind } from "./prose.js";
import { repoStateDir } from "./work.js";

export type Kind = "word" | "pointer" | "phrase" | "who" | "meaning" | "packed";
export type Spare = "twice" | "empty" | "explains" | "deep" | "outside" | "wordy";
export interface Finding { id: number; line: number; kind: Kind; quote: string; why: string; unit: string }
export interface SpareFinding { id: number; line: number; kind: Spare; words: number; why: string; unit: string }
export interface ReadResult {
  fingerprint: string;
  file: string;
  reader: ReaderKind;
  model: string;
  sentences: number;
  words: number;
  firstWords: number;
  read: number;
  findings: Finding[];
  spare: SpareFinding[];
  flaggedShare: number;
  keyShare: number;
  spareShare: number;
  pass: boolean;
  retelling: string;
  at: string;
  /** Every read's shares, in the order they ran, when the verdict took more than one read. */
  readShares?: { keyShare: number; spareShare: number }[];
}

/** The pass lines of conditions 1 and 2, set between the kept examples the owner accepted and those they rejected, and changed only with them. The owner set the first at 21%. */
export const PASS_LINE = 0.21;
export const SPARE_LINE = 0.2;
/** A chain ends after this many reads; the message then goes out with what its last read found. */
export const MAX_READS = 3;
/** The most reads one verdict may take. */
export const MAX_VERDICT_READS = 5;
const READ_MS = 120_000;
const LOCK_WAIT_MS = 300_000;
const KINDS: readonly Kind[] = ["word", "pointer", "phrase", "who", "meaning", "packed"];
const KEY_KINDS: readonly Kind[] = ["word", "pointer", "phrase"];
const SPARES: readonly Spare[] = ["twice", "empty", "explains", "deep", "outside", "wordy"];
export const BUILT_IN_JOB = "A message from an agent to the person it works with. The reader acts on it: they approve, answer or correct.";

// ---- the units -------------------------------------------------------------------------------

export interface Unit { id: number; line: number; text: string; words: number }

const countWords = (s: string) => s.split(/\s+/).filter(Boolean).length;
/** A paragraph that opens with "Part of", "Resolves", "Fixes" or "Closes" and a ticket or pull request reference. */
const POINTER_PARAGRAPH = /^(?:Part of|Resolves|Fixes|Closes)\s+\[?(?:#\d+|[A-Z][A-Z0-9]+-\d+)/;

/**
 * Numbers every sentence of a paragraph, and every list item, table row and heading. Fenced blocks,
 * table separators and a pull request's pointer paragraph stay in place unnumbered, and a line that
 * is only an HTML comment goes.
 */
export function numberUnits(text: string): { numbered: string; units: Unit[] } {
  const out: string[] = [];
  const units: Unit[] = [];
  let fence = false;
  let para: { line: number; text: string }[] = [];
  const add = (line: number, t: string) => { const u = { id: units.length + 1, line, text: t, words: countWords(t) }; units.push(u); return `[${u.id}] ${t}`; };
  const flush = () => {
    if (!para.length) return;
    const joined = para.map((p) => p.text.trim()).join(" ");
    const line = para[0]!.line;
    para = [];
    // The pointer paragraph of a pull request only says where things are: the ticket, the design and
    // the place in the stack. The reader flagged it about half the time despite its instructions, so
    // it stays in the message unnumbered and is never judged (the owner's decision, issue #594).
    if (POINTER_PARAGRAPH.test(joined)) { out.push(joined); return; }
    out.push(joined.split(/(?<=[.!?])\s+(?=[A-Z"`*[(])/).filter((s) => s.trim()).map((s) => add(line, s)).join(" "));
  };
  text.replace(/\r\n?/g, "\n").split("\n").forEach((raw, i) => {
    const n = i + 1;
    if (/^\s*(```|````)/.test(raw)) { flush(); fence = !fence; out.push(raw); return; }
    if (fence) { out.push(raw); return; }
    if (!raw.trim()) { flush(); out.push(""); return; }
    if (/^\s*<!--.*-->\s*$/.test(raw)) { flush(); return; }
    if (/^\s*\|?\s*:?-{3,}/.test(raw)) { flush(); out.push(raw); return; }
    if (/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|\|)/.test(raw)) { flush(); out.push(add(n, raw.trim())); return; }
    para.push({ line: n, text: raw });
  });
  flush();
  return { numbered: out.join("\n") + "\n", units };
}

// ---- the fingerprint, the record and the chain -----------------------------------------------

/** The sha256 of a text as the send guard sees it: line endings normalised, trailing spaces gone, and no Proof section that holds ob's marker. */
export function proseFingerprint(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+Proof\s*$/.test(lines[i]!)) {
      let j = i + 1;
      while (j < lines.length && !/^##\s/.test(lines[j]!)) j++;
      if (lines.slice(i, j).some((l) => l.includes("ob-proof v1"))) { i = j - 1; continue; }
    }
    kept.push(lines[i]!);
  }
  return createHash("sha256").update(kept.join("\n").replace(/\n+$/, "")).digest("hex");
}

const proseDir = (state: string) => join(state, "prose");
const recordPath = (state: string, fp: string) => join(proseDir(state), "reads", `${fp}.json`);
const chainPath = (state: string, file: string) => join(proseDir(state), "chains", `${createHash("sha256").update(resolve(file)).digest("hex")}.json`);

/** The record of a read of this exact text, if one exists. */
export function readStatus(file: string, state = repoStateDir()): ReadResult | undefined {
  if (!existsSync(file)) return undefined;
  const p = recordPath(state, proseFingerprint(readFileSync(file, "utf8")));
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as ReadResult) : undefined;
}

const writeJson = (p: string, v: unknown) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + "\n"); };

// ---- the instructions ------------------------------------------------------------------------

/** Fills `{{name}}` and keeps or drops each `{{#name}}...{{/name}}` block by whether `name` has text. */
function fill(template: string, values: Record<string, string>): string {
  return template
    .replace(/\{\{#(\w+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}\n?/g, (_, k: string, body: string) => (values[k]?.trim() ? body : ""))
    .replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? "");
}

export interface Inputs { reader: string; needs: string; numbered: string; units: Unit[] }

export function readInputs(text: string, o: { reader: ReaderKind; seen: string[]; job?: string; values?: Record<string, unknown>; env?: NodeJS.ProcessEnv }): Inputs {
  const env = o.env ?? process.env;
  const r = readerOf(o.reader, o.values);
  const refs = join(pluginRoot(env), "guidance", "writing");
  const template = (override: string | undefined, name: string) => readFileSync(override || join(refs, name), "utf8");
  const seen = o.seen.length ? o.seen.map((f) => `<already_read>\n${readFileSync(f, "utf8").trim()}\n</already_read>`).join("\n") : "nothing";
  const values = {
    reader: r.description,
    knows: r.knows.length ? r.knows.map((k) => `- ${k}`).join("\n") : "nothing in particular",
    stumbles: r.stumbles.map((s) => `- ${s}`).join("\n"),
    skips: r.skips.map((s) => `- ${s}`).join("\n"),
    job: o.job ? readFileSync(o.job, "utf8").trim() : BUILT_IN_JOB,
    seen,
  };
  const { numbered, units } = numberUnits(text);
  return { reader: fill(template(env.OB_PROSE_READER_FILE, "reader.md"), values), needs: fill(template(env.OB_PROSE_NEEDS_FILE, "needs.md"), values), numbered, units };
}

// ---- the lock --------------------------------------------------------------------------------

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** One read at a time on this machine, across every repository. Returns a release, or undefined after the wait. */
function lock(path: string, waitMs: number): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* gone */ } };
    } catch {
      let holder = 0;
      try { holder = Number(readFileSync(path, "utf8")); } catch { continue; }
      const stale = !holder || !alive(holder) || Date.now() - statSync(path).mtimeMs > READ_MS * 3;
      if (stale) { try { unlinkSync(path); } catch { /* raced */ } continue; }
      if (Date.now() >= until) return undefined;
      sleep(500);
    }
  }
}

// ---- the calls -------------------------------------------------------------------------------

function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (k !== "CLAUDECODE" && (!k.startsWith("CLAUDE_CODE_") || k === "CLAUDE_CODE_OAUTH_TOKEN")) out[k] = v;
  return { ...out, OB_NESTED: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
}

/** One question: the reply's verdicts by unit id, asking again once when one is missing. */
function ask(runner: ClaudeRunner, system: string, input: string, model: string, field: "v" | "n", n: number, deadline: number, env: NodeJS.ProcessEnv): { units: Record<string, unknown>[]; reply: Record<string, unknown> } | string {
  const dir = mkdtempSync(join(tmpdir(), "ob-prose-read-"));
  try {
    const promptFile = join(dir, "instructions.md");
    writeFileSync(promptFile, system);
    const cwd = join(dir, "cwd");
    mkdirSync(cwd);
    const args = ["-p", "--output-format", "json", "--model", model, "--system-prompt-file", promptFile, "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--setting-sources", "", "--tools", ""];
    let why = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) return why || "the read ran out of time";
      const r = runner(args, { input, cwd, timeoutMs: left, env });
      if (!r.ok) { why = "claude failed or timed out"; continue; }
      const reply = replyObject(resultText(r.stdout));
      const units = Array.isArray(reply?.units) ? (reply!.units as Record<string, unknown>[]) : [];
      const ids = new Set(units.filter((u) => typeof u[field] === "string").map((u) => Number(u.id)));
      if (units.length && Array.from({ length: n }, (_, i) => i + 1).every((i) => ids.has(i))) return { units, reply: reply! };
      why = `the reply did not give a verdict for each of the ${n} units`;
    }
    return why;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- a read ----------------------------------------------------------------------------------

export interface ReadOptions { file: string; reader: ReaderKind; seen: string[]; job?: string; runner?: ClaudeRunner; env?: NodeJS.ProcessEnv; state?: string; values?: Record<string, unknown>; reads?: number }
export interface ReadOutcome { code: 0 | 1 | 3; result?: ReadResult; error?: string }

export function proseRead(o: ReadOptions): ReadOutcome {
  const env = o.env ?? process.env;
  const state = o.state ?? repoStateDir();
  let values = o.values;
  if (!values) { try { values = loadProfile().values; } catch { values = {}; } }
  const text = readFileSync(o.file, "utf8");
  const inputs = readInputs(text, { reader: o.reader, seen: o.seen, job: o.job, values, env });
  const model = String(values["communication.reader_model"] ?? "sonnet");
  const n = inputs.units.length;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const byId = new Map(inputs.units.map((u) => [u.id, u]));
  /** One read: the two questions, each in its own model call, behind the machine's lock. */
  const once = (): { findings: Finding[]; spare: SpareFinding[]; retelling: string } | string => {
    const release = lock(env.OB_PROSE_LOCK || join(homedir(), ".ouroboros", "prose-read.lock"), LOCK_WAIT_MS);
    if (!release) return "another read held the lock for 300 seconds";
    let follow: ReturnType<typeof ask>;
    let need: ReturnType<typeof ask>;
    try {
      const deadline = Date.now() + READ_MS;
      const runEnv = cleanEnv(env);
      const runner = o.runner ?? claudeRunner;
      follow = ask(runner, inputs.reader, inputs.numbered, model, "v", n, deadline, runEnv);
      if (typeof follow === "string") return `the first question: ${follow}`;
      need = ask(runner, inputs.needs, inputs.numbered, model, "n", n, deadline, runEnv);
      if (typeof need === "string") return `the second question: ${need}`;
    } finally {
      release();
    }
    const findings: Finding[] = [];
    for (const u of follow.units) {
      const v = str(u.v) === "shorthand" ? "phrase" : str(u.v);
      const unit = byId.get(Number(u.id));
      if (!unit || v === "ok" || !(KINDS as readonly string[]).includes(v)) continue;
      findings.push({ id: unit.id, line: unit.line, kind: v as Kind, quote: str(u.q), why: str(u.why), unit: unit.text });
    }
    const spare: SpareFinding[] = [];
    for (const u of need.units) {
      const k = str(u.n);
      const unit = byId.get(Number(u.id));
      if (!unit || !(SPARES as readonly string[]).includes(k)) continue;
      spare.push({ id: unit.id, line: unit.line, kind: k as Spare, words: unit.words, why: str(u.why), unit: unit.text });
    }
    return { findings, spare, retelling: str(follow.reply.retelling) };
  };
  const words = inputs.units.reduce((s, u) => s + u.words, 0);
  const shareOf = (r: { findings: Finding[]; spare: SpareFinding[] }) => ({
    keyShare: n ? r.findings.filter((f) => KEY_KINDS.includes(f.kind)).length / n : 0,
    spareShare: words ? r.spare.filter((x) => x.kind !== "wordy").reduce((t, f) => t + f.words, 0) / words : 0,
  });
  // A verdict is judged on the middle of its reads: each share is the middle one, and the findings
  // and retelling are those of the read whose first share is the middle one.
  const count = Math.max(1, Math.min(MAX_VERDICT_READS, Math.floor(o.reads ?? 1)));
  const runs: { findings: Finding[]; spare: SpareFinding[]; retelling: string; keyShare: number; spareShare: number }[] = [];
  for (let i = 0; i < count; i++) {
    const r = once();
    if (typeof r === "string") return { code: 3, error: r };
    runs.push({ ...r, ...shareOf(r) });
  }
  const mid = <T,>(xs: T[], key: (x: T) => number) => [...xs].sort((a, b) => key(a) - key(b))[Math.floor((xs.length - 1) / 2)]!;
  const chosen = mid(runs, (r) => r.keyShare);
  const findings = chosen.findings;
  const spare = chosen.spare;
  const chainFile = chainPath(state, o.file);
  const chain = existsSync(chainFile) ? (JSON.parse(readFileSync(chainFile, "utf8")) as { firstWords: number; reads: number }) : { firstWords: words, reads: 0 };
  const read = chain.reads + 1;
  const keyShare = chosen.keyShare;
  const spareShare = mid(runs, (r) => r.spareShare).spareShare;
  const pass = keyShare <= PASS_LINE && spareShare <= SPARE_LINE && words <= chain.firstWords;
  const result: ReadResult = {
    fingerprint: proseFingerprint(text),
    file: resolve(o.file),
    reader: o.reader,
    model,
    sentences: n,
    words,
    firstWords: chain.firstWords,
    read,
    findings,
    spare,
    flaggedShare: n ? findings.length / n : 0,
    keyShare,
    spareShare,
    pass,
    retelling: chosen.retelling,
    at: new Date().toISOString(),
    ...(runs.length > 1 ? { readShares: runs.map((r) => ({ keyShare: r.keyShare, spareShare: r.spareShare })) } : {}),
  };
  writeJson(recordPath(state, result.fingerprint), result);
  if (pass || read >= MAX_READS) rmSync(chainFile, { force: true });
  else writeJson(chainFile, { firstWords: chain.firstWords, reads: read });
  return { code: pass ? 0 : 1, result };
}
