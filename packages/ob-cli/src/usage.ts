/**
 * What sessions run, measured (docs/ob/gh-69-drop-queue-measure-usage.md on ob-records). For each Bash call an
 * agent makes in an ob project, ob's hook starts `ob usage watch` outside the session: it finds the shell Claude
 * Code started for the call, samples that shell's process tree until it exits, and raises the peak CPU, memory
 * and disk use stored for the command's pattern, in `<state>/usage.json` on this machine. A pattern is heavy here
 * when a peak exceeds this machine's total over the most sessions allowed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { withFileLock } from "./lock.js";
import { redact } from "./redact.js";
import { segments, tokenize } from "./shell.js";

export interface Peak { cpu: number; memoryGb: number; diskMbps: number }
export interface Measured extends Peak { runs: number; last: string }
export type Usage = Record<string, Measured>;
export interface Machine { cores: number; memoryGb: number; diskMbps: number }
export interface Limits extends Peak { maxSessions: number }

export const DEFAULT_MAX_SESSIONS = 16;
/** Shell words that do no work of their own. */
const IDLE = new Set(["cd", "echo", "export", "true", "false", ":", "set", "unset", "source", ".", "printf", "sleep", "test", "[", "exit", "pwd", "wait"]);
/** Words that run the command after them, with the arguments they take first. */
const WRAPPERS: Record<string, number> = { env: 0, time: 0, nice: 0, nohup: 0, sudo: 0, exec: 0, timeout: 1 };
const INTERPRETERS = new Set(["bash", "sh", "zsh", "node", "python", "python3", "tsx", "ts-node", "deno", "bun"]);
const PLAIN = /^[a-z][a-z0-9_:.-]{0,23}$/;
const SCRIPT = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]{1,120}$/;
const plain = (w: string) => PLAIN.test(w) && !/\d{4}/.test(w);

/** One part's safe form: the program, then its first plain word, or an interpreter's script. */
function partOf(seg: string[]): string | null {
  let i = 0;
  for (;;) {
    while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i]!)) i++;
    const w = seg[i];
    if (w === undefined) return null;
    const name = basename(w);
    if (!(name in WRAPPERS)) break;
    i++;
    while (seg[i]?.startsWith("-")) i++;
    i += WRAPPERS[name]!;
  }
  const program = basename(seg[i]!);
  if (!plain(program) || IDLE.has(program)) return null;
  const args = seg.slice(i + 1);
  if (INTERPRETERS.has(program)) {
    const script = args.find((w) => !w.startsWith("-"));
    return script && SCRIPT.test(script) && /\.[a-z]+$/.test(script) ? `${program} ${script}` : program;
  }
  // Plain words, past every flag and a long flag's value: the word after it when that word isn't plain, or when
  // another plain word follows (`--filter web test`); otherwise the flag is a switch (`--no-bail test`).
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const plainAfter = (k: number) => args.slice(k, end).some((x) => !x.startsWith("-") && plain(x));
  const plainWords: string[] = [];
  for (let k = 0; k < end && plainWords.length < 2; k++) {
    const w = args[k]!;
    if (w.startsWith("--")) {
      const next = args[k + 1];
      if (!w.includes("=") && k + 1 < end && next && !next.startsWith("-") && (!plain(next) || plainAfter(k + 2))) k++;
      continue;
    }
    if (w.startsWith("-")) continue;
    if (!plain(w)) { if (plainWords.length) break; continue; }
    plainWords.push(w);
  }
  const [first, second] = plainWords;
  if (!first) return program;
  return ["run", "exec", "x"].includes(first) && second ? `${program} ${first} ${second}` : `${program} ${first}`;
}

/** The parts of a command, each in its safe form, in order; nothing when it does no work. */
export function partsOf(command: string): string[] {
  let tokens: string[];
  try { tokens = tokenize(command); } catch { return []; }
  return [...segments(tokens)].map(partOf).filter((p): p is string => !!p && redact(p, "/nonexistent-home").text === p);
}

/** A command's pattern: its parts joined in order, or null for a command that does no work. */
export function patternOf(command: string): string | null {
  const parts = partsOf(command);
  return parts.length ? parts.join(" && ") : null;
}

// ---- the file -------------------------------------------------------------------------------------

const usageFile = (stateDir: string) => join(stateDir, "usage.json");

export function readUsage(stateDir: string): Usage {
  try { return JSON.parse(readFileSync(usageFile(stateDir), "utf8")) as Usage; } catch { return {}; }
}

function writeUsage(stateDir: string, usage: Usage): void {
  const tmp = `${usageFile(stateDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(usage, null, 2) + "\n");
  renameSync(tmp, usageFile(stateDir));
}

/** Raises the stored peaks of a pattern by one run's, and counts the run. */
export function recordPeak(stateDir: string, pattern: string, peak: Peak, now = new Date()): void {
  mkdirSync(stateDir, { recursive: true });
  withFileLock(`${usageFile(stateDir)}.lock`, 30_000, "the usage file", () => {
    const usage = readUsage(stateDir);
    const was = usage[pattern] ?? { cpu: 0, memoryGb: 0, diskMbps: 0, runs: 0, last: "" };
    usage[pattern] = {
      cpu: Math.max(was.cpu, peak.cpu), memoryGb: Math.max(was.memoryGb, peak.memoryGb), diskMbps: Math.max(was.diskMbps, peak.diskMbps),
      runs: was.runs + 1, last: now.toISOString(),
    };
    writeUsage(stateDir, usage);
  });
}

/** Removes one pattern; false when there was none. */
export function forget(stateDir: string, pattern: string): boolean {
  if (!existsSync(usageFile(stateDir))) return false;
  return withFileLock(`${usageFile(stateDir)}.lock`, 30_000, "the usage file", () => {
    const usage = readUsage(stateDir);
    if (!(pattern in usage)) return false;
    delete usage[pattern];
    writeUsage(stateDir, usage);
    return true;
  });
}

// ---- heavy, on this machine -----------------------------------------------------------------------

export const obHome = (env: NodeJS.ProcessEnv = process.env) => env.OB_STATE_HOME ?? join(homedir(), ".ouroboros");
const machineFile = (home: string) => join(home, "machine.json");

export function setMaxSessions(home: string, n: number): void {
  mkdirSync(home, { recursive: true });
  let m: Record<string, unknown> = {};
  try { m = JSON.parse(readFileSync(machineFile(home), "utf8")) as Record<string, unknown>; } catch { /* a first setting */ }
  writeFileSync(machineFile(home), JSON.stringify({ ...m, max_sessions: n }) + "\n");
}

function maxSessions(home: string): number {
  try {
    const n = (JSON.parse(readFileSync(machineFile(home), "utf8")) as { max_sessions?: unknown }).max_sessions;
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_SESSIONS;
  } catch { return DEFAULT_MAX_SESSIONS; }
}

/** A disk's throughput has no system call: 150 MB/s for a spinning disk, else 500. */
function diskMbps(dir: string): number {
  try {
    const source = execFileSync("df", ["--output=source", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop()!;
    const dev = realpathSync(join("/sys/class/block", basename(source)));
    const disk = existsSync(join(dev, "partition")) ? dirname(dev) : dev;
    return readFileSync(join(disk, "queue", "rotational"), "utf8").trim() === "1" ? 150 : 500;
  } catch { return 500; }
}

export const thisMachine = (home: string): Machine => ({ cores: availableParallelism(), memoryGb: totalmem() / 2 ** 30, diskMbps: diskMbps(existsSync(home) ? home : homedir()) });

/** Each resource's share of one session: the machine's total over the most sessions allowed. */
export function limitsOf(m: Machine, home: string): Limits {
  const n = maxSessions(home);
  return { maxSessions: n, cpu: m.cores / n, memoryGb: m.memoryGb / n, diskMbps: m.diskMbps / n };
}

const over = (p: Peak, l: Limits) => p.cpu > l.cpu || p.memoryGb > l.memoryGb || p.diskMbps > l.diskMbps;

/** Whether `parts` holds `want`'s parts in order. */
function holds(parts: string[], want: string[]): boolean {
  let i = 0;
  for (const p of parts) if (p === want[i]) i++;
  return i === want.length;
}

/** The heavy pattern a command holds, if any. */
export function heavyIn(command: string, usage: Usage, limits: Limits): string | undefined {
  const parts = partsOf(command);
  if (!parts.length) return undefined;
  return Object.keys(usage).find((k) => over(usage[k]!, limits) && holds(parts, k.split(" && ")));
}

const f1 = (n: number) => n.toFixed(1);
export const describePeak = (p: Peak) => `${f1(p.cpu)} cores, ${f1(p.memoryGb)} GB and ${f1(p.diskMbps)} MB/s`;

/** `ob usage`: each pattern with its peaks, runs and whether it is heavy here. */
export function usageList(stateDir: string, limits: Limits): string {
  const usage = readUsage(stateDir);
  const keys = Object.keys(usage).sort();
  const head = `Commands ob sessions ran in this project on this machine. Heavy above ${describePeak(limits)}: this machine's share for each of ${limits.maxSessions} sessions.`;
  if (!keys.length) return `${head}\nNothing measured yet.`;
  const width = Math.max(...keys.map((k) => k.length));
  return [head, ...keys.map((k) => {
    const u = usage[k]!;
    return `${k.padEnd(width)}  ${f1(u.cpu).padStart(5)} cores  ${f1(u.memoryGb).padStart(5)} GB  ${f1(u.diskMbps).padStart(6)} MB/s  ${u.runs} run${u.runs === 1 ? "" : "s"}  ${over(u, limits) ? "heavy" : ""}`.trimEnd();
  })].join("\n");
}

// ---- watching ---------------------------------------------------------------------------------------

const TICK = 100;
const PAGE = 4096;
interface Proc { ppid: number; cpuTicks: number; rssPages: number; ioBytes: number }

/** Every process on the machine, from /proc. */
function procs(): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      let io = 0;
      try { const t = readFileSync(`/proc/${d}/io`, "utf8"); io = Number(/read_bytes: (\d+)/.exec(t)?.[1] ?? 0) + Number(/write_bytes: (\d+)/.exec(t)?.[1] ?? 0); } catch { /* another user's */ }
      out.set(Number(d), { ppid: Number(f[1]), cpuTicks: Number(f[11]) + Number(f[12]), rssPages: Number(f[21]), ioBytes: io });
    } catch { /* gone meanwhile */ }
  }
  return out;
}

function tree(all: Map<number, Proc>, root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const [pid, p] of all) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), pid]);
  const out: number[] = [];
  for (let todo = [root]; todo.length;) { const pid = todo.pop()!; if (!all.has(pid)) continue; out.push(pid); todo.push(...(kids.get(pid) ?? [])); }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Samples a process and its descendants every `everyMs` until the root exits, and returns the peaks. Linux only. */
export async function watchTree(root: number, everyMs = 1000): Promise<Peak> {
  const peak: Peak = { cpu: 0, memoryGb: 0, diskMbps: 0 };
  let last = new Map<number, Proc>();
  let at = Date.now();
  for (;;) {
    const all = procs();
    const pids = tree(all, root);
    if (!pids.length) return peak;
    const now = Date.now();
    const secs = Math.max(0.001, (now - at) / 1000);
    let rss = 0; let ticks = 0; let io = 0;
    for (const pid of pids) {
      const p = all.get(pid)!;
      const was = last.get(pid);
      rss += p.rssPages;
      if (was) { ticks += Math.max(0, p.cpuTicks - was.cpuTicks); io += Math.max(0, p.ioBytes - was.ioBytes); }
    }
    peak.memoryGb = Math.max(peak.memoryGb, (rss * PAGE) / 2 ** 30);
    if (last.size) { peak.cpu = Math.max(peak.cpu, ticks / TICK / secs); peak.diskMbps = Math.max(peak.diskMbps, io / 2 ** 20 / secs); }
    last = new Map(pids.map((pid) => [pid, all.get(pid)!]));
    at = now;
    await sleep(everyMs);
  }
}

/** The shell Claude Code started for `command`: a child of `claude` whose command line evals it, found within 10 s. */
async function shellFor(claude: number, command: string): Promise<number | undefined> {
  const probe = command.split(/['"\\\n]/)[0]!.trim().slice(0, 60);
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200)) {
    for (const [pid, p] of procs()) {
      if (p.ppid !== claude) continue;
      let line = "";
      try { line = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { continue; }
      if (line.includes(" eval ") || line.includes("eval '")) { if (!probe || line.includes(probe)) return pid; }
    }
  }
  return undefined;
}

/** The nearest `claude` process above this one. */
export function claudeAbove(pid = process.ppid): number | undefined {
  for (let i = 0; i < 8 && pid > 1; i++) {
    try {
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "claude") return pid;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch { return undefined; }
  }
  return undefined;
}

/** `ob usage watch`: measures one Bash call, named by OB_USAGE_COMMAND and OB_USAGE_CLAUDE, into `stateDir`. */
export async function usageWatch(stateDir: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const command = env.OB_USAGE_COMMAND ?? "";
  const claude = Number(env.OB_USAGE_CLAUDE);
  const pattern = patternOf(command);
  if (process.platform !== "linux" || !pattern || !claude) return 0;
  const shell = await shellFor(claude, command);
  if (!shell) return 0;
  recordPeak(stateDir, pattern, await watchTree(shell));
  return 0;
}
