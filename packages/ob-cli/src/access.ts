/**
 * `ob access`: whether each activity's working access is proven on this machine (docs/ob-hello).
 *
 * The profile says what the team needs (docs/profile-schema, "Version 6: units and checks"): for each
 * unit its build (`run.setup`, `run.build`), how it runs
 * (`run.launch`, waited on through `run.ready`), and a check each for deploy and each observe kind; for
 * the project, the ticket adapter and the docs and source control checks. A check is a call (a command,
 * or a tool's name and its JSON arguments) and the pattern its output must match. Whether it works here
 * is a proof result, kept outside the repo in `<state>/access/[<unit>/]<name>.json`, because a login is
 * one person's. A result belongs to the exact record it ran: its `record` is a hash of the settings, so a
 * changed record is unproven again.
 */
import { spawn, spawnSync } from "node:child_process";
import { withLockSync } from "./queue.js";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "./redact.js";
import { pluginRoot, pluginServerTool } from "./mcpconfig.js";
import { getPath, partSetting } from "./profile.js";
import { OBSERVE_KINDS } from "./schema.js";
import { unitsOf } from "./parts.js";

/** What a unit holds a record of. */
export const UNIT_NAMES = ["build", "environment", "test_browser", "deploy", ...OBSERVE_KINDS] as const;
/** What only the project holds: the ticket adapter and the project's two checks. */
export const PROJECT_NAMES = ["tickets", "docs", "source_control"] as const;
/** Everything `ob access` proves. */
export const ACCESS_NAMES = [...UNIT_NAMES, ...PROJECT_NAMES] as const;
export type AccessName = (typeof ACCESS_NAMES)[number];
export type AccessState = "not set up" | "never proven" | "proven" | "desk only" | "stale" | "failing";
/** The names only the project has: `--part` with one is a usage error. */
export const PROJECT_ONLY: ReadonlySet<AccessName> = new Set(PROJECT_NAMES);
/** The names proven by a call, which also has a headless half; the build and environment have none. */
const isKind = (name: AccessName): boolean => name !== "build" && name !== "environment";

export interface Result { at: string; ok: boolean; ms: number; /** The last output lines, redacted. */ detail: string }
export interface ProofFile {
  /** The hash of the settings the proof ran (`recordHash`). */
  record: string;
  desk?: Result;
  headless?: Result;
  /** When the desk proof last passed. A failing access keeps it. */
  lastGood?: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const text = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
const filled = (v: unknown) => v !== undefined && v !== null && v !== "";

// ---- records -----------------------------------------------------------------------------------

/** A setting's value by its full key: `units.<unit>.<path>` inside the units tree, any other key as it is. */
function get(values: Record<string, unknown>, key: string): unknown {
  const m = /^units\.([^.]+)\.(.+)$/.exec(key);
  return m ? getPath(unitsOf(values)[m[1]!] ?? {}, m[2]!) : values[key];
}

/** The keys of a check's call and expected pattern. */
function checkKeys(name: AccessName, unit?: string): { call: string; expect: string } | undefined {
  const at = name === "deploy" ? `units.${unit}.deploy.check` : name === "test_browser" ? `units.${unit}.run.browser.check` : (OBSERVE_KINDS as readonly string[]).includes(name) ? `units.${unit}.observe.${name}.check`
    : name === "docs" ? "docs.check" : name === "source_control" ? "source_control.check" : undefined;
  return at ? { call: `${at}.call`, expect: `${at}.expect` } : undefined;
}

/** The settings a name's proof runs, as full keys in a fixed order. */
export function recordSettings(name: AccessName, unit?: string): string[] {
  if (name === "tickets") return ["tickets.adapter", "project.repo"];
  if (!unit && !PROJECT_ONLY.has(name)) return [];
  const keys = checkKeys(name, unit);
  if (keys) return [keys.call, keys.expect];
  if (name === "build") return [`units.${unit}.run.setup`, `units.${unit}.run.build`];
  return ["launch", "ready.url", "ready.check"].map((k) => `units.${unit}.run.${k}`);
}

/** The hash a proof result is stored under. An unset setting hashes as the empty string. */
export function recordHash(name: AccessName, values: Record<string, unknown>, unit?: string): string {
  const h = createHash("sha256");
  for (const k of recordSettings(name, unit)) h.update(`${k}\0${text(get(values, k))}\0`);
  return h.digest("hex");
}

/** Whether a unit sets any setting of a name's record. */
export const holds = (name: AccessName, values: Record<string, unknown>, unit: string): boolean =>
  recordSettings(name, unit).some((k) => filled(get(values, k)));

/** The profile's values with `--try` candidates in place, a unit's (`units.<name>.<path>`) merged into its unit. */
export function withTries(values: Record<string, unknown>, tries: Record<string, unknown>): Record<string, unknown> {
  type Tree = Record<string, unknown>;
  const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);
  const out = { ...values };
  for (const [k, value] of Object.entries(tries)) {
    const t = partSetting(k);
    if (!t) { out[k] = value; continue; }
    const tree = structuredClone(isTree(out[t.field]) ? out[t.field] : {}) as Record<string, Tree>;
    let node: Tree = (tree[t.name] ??= {});
    const keys = t.leaf.split(".");
    for (const key of keys.slice(0, -1)) node = (isTree(node[key]) ? node[key] : (node[key] = {})) as Tree;
    node[keys.at(-1)!] = value;
    out[t.field] = tree;
  }
  return out;
}

/** Whether the profile holds something to prove for a name. A unit's name needs a unit. */
function setUp(name: AccessName, values: Record<string, unknown>, unconfirmed: Set<string>, unit?: string): boolean {
  if (!unit && !PROJECT_ONLY.has(name)) return false;
  if (name === "tickets") return filled(values["tickets.adapter"]);
  if (name === "build") return filled(get(values, `units.${unit}.run.build`));
  // An environment needs its launch, a check its call: the first setting of each record.
  return filled(get(values, recordSettings(name, unit)[0]!));
}

/** The state of one access: the first rule that holds, from the top. Only the desk result ages. */
export function accessState(name: AccessName, values: Record<string, unknown>, unconfirmed: Set<string>, file: ProofFile | undefined, now = new Date(), unit?: string): AccessState {
  if (!setUp(name, values, unconfirmed, unit)) return "not set up";
  if (!file || !file.desk || file.record !== recordHash(name, values, unit)) return "never proven";
  if (!file.desk.ok) return "failing";
  if (now.getTime() - Date.parse(file.desk.at) > DAY_MS) return "stale";
  if (!isKind(name) || file.headless?.ok) return "proven";
  return "desk only";
}

/** `<state>/access/<name>.json` for a project record, `<state>/access/<unit>/<name>.json` for a unit's. */
const proofPath = (stateDir: string, name: AccessName, unit?: string) => join(stateDir, "access", ...(unit ? [unit] : []), `${name}.json`);

export function readProofFile(stateDir: string, name: AccessName, unit?: string): ProofFile | undefined {
  const f = proofPath(stateDir, name, unit);
  if (!existsSync(f)) return undefined;
  try { return JSON.parse(readFileSync(f, "utf8")) as ProofFile; } catch { return undefined; }
}

export function writeProofFile(stateDir: string, name: AccessName, file: ProofFile, unit?: string): void {
  mkdirSync(join(stateDir, "access", ...(unit ? [unit] : [])), { recursive: true });
  writeFileSync(proofPath(stateDir, name, unit), JSON.stringify(file, null, 2) + "\n");
}

export interface AccessRow {
  /** The unit whose record the row is, or `project`. */ part: string;
  name: AccessName; state: AccessState; /** How old the desk result is, or "" without one. */ age: string;
  /** A check's call or the ticket adapter; "" for the build and environment. */ call: string;
}

function age(at: string | undefined, now: Date): string {
  if (!at) return "";
  const hours = Math.floor((now.getTime() - Date.parse(at)) / HOUR_MS);
  return hours < 1 ? "under 1 h" : hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/** What a row shows of a record: a check's call, or the ticket adapter. */
const shownCall = (name: AccessName, values: Record<string, unknown>, unit?: string): string => {
  if (name === "tickets") return text(values["tickets.adapter"]);
  const keys = checkKeys(name, unit);
  return keys && (unit || PROJECT_ONLY.has(name)) ? text(get(values, keys.call)) : "";
};

/**
 * The rows of `ob access list`: for each unit, one for each name it holds a record of, then one for
 * each project name. With `part`, one row for each name that unit may hold.
 */
export function accessList(values: Record<string, unknown>, unconfirmed: Set<string>, stateDir: string, now = new Date(), opts: { part?: string } = {}): AccessRow[] {
  const row = (name: AccessName, unit?: string): AccessRow => {
    const file = readProofFile(stateDir, name, unit);
    const state = accessState(name, values, unconfirmed, file, now, unit);
    const proven = state !== "not set up" && state !== "never proven";
    return { part: unit ?? "project", name, state, age: proven ? age(file?.desk?.at, now) : "", call: shownCall(name, values, unit) };
  };
  if (opts.part) return UNIT_NAMES.map((n) => row(n, opts.part));
  return [
    ...Object.keys(unitsOf(values)).flatMap((u) => UNIT_NAMES.filter((n) => holds(n, values, u)).map((n) => row(n, u))),
    ...PROJECT_NAMES.map((n) => row(n)),
  ];
}

/** `<part>  <name>  <state>  <age>  <call>`, leaving out what a row lacks, and the part when every row is the project's. */
export function renderAccessList(rows: AccessRow[]): string {
  const width = rows.some((r) => r.part !== "project") ? Math.max(...rows.map((r) => r.part.length)) : -1;
  return rows.map((r) => [...(width < 0 ? [] : [r.part.padEnd(width)]), r.name.padEnd(14), r.state.padEnd(12), r.age.padEnd(9), r.call].join("  ").trimEnd()).join("\n");
}

// ---- desk proofs -------------------------------------------------------------------------------

export interface ProveInput {
  /** The repo root, where every command runs. */
  root: string;
  stateDir: string;
  values: Record<string, unknown>;
  unconfirmed: Set<string>;
  /** Candidate values, from `--try`, that stand in for the profile's without being written. */
  tries?: Record<string, unknown>;
  now?: Date;
  /**
   * Set by the ob command: the build and environment proofs then wait for the machine's heavy-run
   * lock and hold it while they run, saying each holder they wait for. Unit tests leave it unset.
   */
  queue?: { say: (s: string) => void };
  /** The unit whose record to prove; a project name ignores it. */
  part?: string;
}

/** The proofs heavy enough to wait for the heavy-run queue. Every headless session waits for it too. */
const HEAVY: ReadonlySet<AccessName> = new Set(["build", "environment"]);
/** The label of a proof's turn in the heavy-run queue: `access <name> <unit>`. */
const lockLabel = (names: string, unit?: string) => `access ${names}${unit ? ` ${unit}` : ""}`;
export interface ProveOutcome { name: AccessName; /** 0 proven, 1 failed, 2 nothing to prove. */ code: 0 | 1 | 2; ok: boolean; ms: number; detail: string }

const PROOF_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** The dependency install's limit: a one-time setup of the worktree. */
const SETUP_TIMEOUT_MS = 600_000;
/**
 * How long a build may run on the devbox: a build recorded for the devbox is light and quick. A full build
 * or anything that needs a built image runs where the engineer picked for heavy work (the project's
 * environment through envd), and the devbox never carries it.
 */
export const DEVBOX_BUDGET_MS = 120_000;
/** How long a build run in the project's environment may take, its bring-up included. */
const ENVIRONMENT_TIMEOUT_MS = 3_600_000;

/**
 * Whether a command runs in the project's environment through envd rather than on this machine: it starts
 * with `pixie-env` (an `exec` into a service, a `run`, or an `up` before one), or the plugin's own copy of it.
 */
export function inEnvironment(cmd: string): boolean {
  return /^\s*(?:node\s+)?(?:\S*\/)?pixie-env(?:\.js)?\s/.test(cmd);
}

/** Whether a command only waits on the source-control provider's CI, such as `gh run watch`. */
const onCi = (cmd: string) => /^\s*gh\s+run\s/.test(cmd);

/**
 * Whether every command a build proof runs leaves this machine, in the environment or on CI.
 * Such a proof doesn't wait for the heavy-run queue, so lanes prove their builds in parallel.
 */
function offDevbox(name: AccessName, s: Scope): boolean {
  if (name !== "build") return false;
  const cmds = recordSettings(name, s.unit).map((k) => text(get(s.values, k))).filter((c): c is string => !!c);
  return cmds.length > 0 && cmds.every((c) => inEnvironment(c) || onCi(c));
}

/** Where a command runs, and its time limit there. */
const placeOf = (cmd: string) => inEnvironment(cmd)
  ? { where: "in the environment", timeoutMs: ENVIRONMENT_TIMEOUT_MS }
  : { where: "on the devbox", timeoutMs: DEVBOX_BUDGET_MS };

/** What a devbox run over its budget means, and what to record instead. */
const overBudget = (what: string) =>
  `${what} ran past the devbox's ${DEVBOX_BUDGET_MS / 1000} s budget, so it is too heavy for this machine: record only a ` +
  "quick form for the devbox (one package, no full build), and run the whole of it in the project's environment, as " +
  "`pixie-env exec <env> <service> -- <command>`";

interface Ran { code: number; out: string; ms: number }

/**
 * Runs one command line through `sh -c` from the repo root, with stdout and stderr together. Where
 * coreutils' `timeout` is there, it stops the command's whole process group at the limit, so a suite's
 * workers don't go on loading the machine after the shell that started them was stopped.
 */
function sh(cmd: string, root: string, timeoutMs: number): Ran {
  const start = Date.now();
  const limit = String(Math.ceil(timeoutMs / 1000));
  const wrapped = 'if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 "$OB_LIMIT" sh -c "$OB_CMD"; else exec sh -c "$OB_CMD"; fi';
  const r = spawnSync("sh", ["-c", wrapped], { cwd: root, encoding: "utf8", timeout: timeoutMs + 15_000, maxBuffer: MAX_OUTPUT_BYTES, env: { ...process.env, OB_CMD: cmd, OB_LIMIT: limit } });
  const ms = Date.now() - start;
  const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
  const timedOut = (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") || (r.status === 124 && ms >= timeoutMs);
  if (timedOut) return { code: 124, out: `${out}\ntimed out after ${limit} s`.trim(), ms };
  return { code: r.status ?? 1, out, ms };
}

/** The last 20 lines of an output, with secrets, emails and home paths taken out. */
const tail = (out: string): string => redact(out).text.split("\n").slice(-20).join("\n").trim();

const nap = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// ---- the environment proof ---------------------------------------------------------------------

/** How long the unit may take to come up: a full stack's first bring-up can take many minutes. */
const READY_WAIT_S = 1800;
const HTTP_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 1_000;

/** One GET from a separate process, since the proof runs synchronously: the status, or 0 when nothing answered. */
function httpStatus(url: string): number {
  const script = `fetch(process.argv[1], { redirect: "follow", signal: AbortSignal.timeout(${HTTP_TIMEOUT_MS}) }).then((r) => console.log(r.status), () => process.exit(1))`;
  const r = spawnSync(process.execPath, ["-e", script, url], { encoding: "utf8", timeout: HTTP_TIMEOUT_MS + 5_000 });
  return Number(r.stdout?.trim()) || 0;
}

/** Whether the process group still has a member. */
const groupAlive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };

/**
 * The environment proof, the project's own way (D6): start `run.launch` in a process group of its own,
 * wait until `run.ready.url` answers below 500 or `run.ready.check` exits 0, then stop the group. A
 * launch that exits 0 may have started the unit in the background; one that exits non-zero failed.
 */
function proveEnvironment(values: Record<string, unknown>, unit: string, root: string): Omit<ProveOutcome, "name" | "code"> {
  const start = Date.now();
  const done = (ok: boolean, detail: string) => ({ ok, ms: Date.now() - start, detail });
  const v = (k: string) => text(get(values, `units.${unit}.run.${k}`));
  const url = v("ready.url");
  const check = v("ready.check");
  if (!url && !check) return done(false, `units.${unit}.run.ready.url or .ready.check must say when the unit is up`);
  const dir = mkdtempSync(join(tmpdir(), "ob-launch-"));
  const log = join(dir, "out.log");
  const status = join(dir, "status");
  const fd = openSync(log, "w");
  // The inner shell runs the launch as written; the outer one records how it ended.
  const child = spawn("sh", ["-c", 'sh -c "$OB_LAUNCH"; echo $? > "$OB_LAUNCH_STATUS"'], {
    cwd: root, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, OB_LAUNCH: v("launch"), OB_LAUNCH_STATUS: status },
  });
  closeSync(fd);
  child.unref();
  const output = () => tail(readFileSync(log, "utf8")) || "(no output)";
  const ready = (): string | undefined => {
    if (url) { const s = httpStatus(url); return s > 0 && s < 500 ? `${url} answered ${s}` : undefined; }
    return sh(check, root, PROOF_TIMEOUT_MS).code === 0 ? `${check} passed` : undefined;
  };
  try {
    const end = start + READY_WAIT_S * 1000;
    for (;;) {
      const up = ready();
      if (up) return done(true, `the unit came up: ${up}`);
      const exited = existsSync(status) ? readFileSync(status, "utf8").trim() : "";
      if (exited && exited !== "0") return done(false, `the launch exited ${exited} before the unit was ready:\n${output()}`);
      if (Date.now() >= end) return done(false, `the unit was not ready within ${READY_WAIT_S} s:\n${output()}`);
      nap(READY_POLL_MS);
    }
  } finally {
    // Stop what the launch started in its process group; what it handed to a daemon outlives the proof.
    if (child.pid && groupAlive(child.pid)) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
      for (let i = 0; i < 50 && groupAlive(child.pid); i++) nap(100);
      if (groupAlive(child.pid)) try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- build and calls -------------------------------------------------------------------

/** A check to run: its call, the pattern its output must match, and the key of that pattern for a message. */
interface Call { call: string; expect: string; expectKey: string }

/** A repository given as owner/name. */
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** What a name's proof calls, or why there is no such call. */
function callOf(name: AccessName, values: Record<string, unknown>, unit?: string): Call | string {
  if (name === "tickets") {
    const adapter = text(values["tickets.adapter"]);
    if (adapter !== "builtin:github") return `ob runs only the builtin:github ticket adapter so far, not ${adapter}`;
    const repo = text(values["project.repo"]);
    if (repo && !REPO.test(repo)) return `project.repo is not owner/name: ${repo}`;
    // The built-in adapter reads issues through gh: listing one proves it can.
    return { call: `gh issue list --limit 1 --json number${repo ? ` -R ${repo}` : ""}`, expect: "^\\s*\\[", expectKey: "the builtin:github check" };
  }
  const keys = checkKeys(name, unit)!;
  return { call: text(get(values, keys.call)), expect: text(get(values, keys.expect)), expectKey: keys.expect };
}

/** The pattern a call's output must match: undefined when nothing is expected, a string when it is not valid. */
function expectPattern(c: Call): RegExp | undefined | string {
  if (!c.expect) return undefined;
  try { return new RegExp(c.expect, "m"); } catch { return `${c.expectKey} is not a valid regular expression: ${c.expect}`; }
}

/** Whether output satisfies a pattern, or is not blank when nothing is expected, with the reason when it doesn't. */
function judgeOutput(pattern: RegExp | undefined, out: string, what: string): Omit<Result, "at" | "ms"> {
  if (pattern ? pattern.test(out) : out.trim() !== "") return { ok: true, detail: tail(out) };
  return { ok: false, detail: `${pattern ? `the ${what} doesn't match ${pattern.source}` : `the ${what} is empty`}${out.trim() ? `:\n${tail(out)}` : ""}` };
}

/** A command's proof: the call exits 0 and its output matches what is expected, or is not blank when nothing is. */
function proveCommand(c: Call, root: string): Omit<ProveOutcome, "name" | "code"> {
  const pattern = expectPattern(c);
  if (typeof pattern === "string") return { ok: false, ms: 0, detail: pattern };
  const r = sh(c.call, root, PROOF_TIMEOUT_MS);
  if (r.code !== 0) return { ok: false, ms: r.ms, detail: tail(r.out) || `exited ${r.code}` };
  return { ...judgeOutput(pattern, r.out, "output"), ms: r.ms };
}

/** `<state>/access/installed.json`: the setup commands each worktree has run, so a build proof runs each once. */
const installedFile = (stateDir: string) => join(stateDir, "access", "installed.json");
function installed(stateDir: string): Record<string, string[]> {
  try { return JSON.parse(readFileSync(installedFile(stateDir), "utf8")) as Record<string, string[]>; } catch { return {}; }
}

/**
 * The build proof: `run.setup` the first time this worktree proves it, then `run.build`. A failed setup
 * is the setup's failure, and the build does not run.
 */
function proveBuild(values: Record<string, unknown>, unit: string, root: string, stateDir: string): Omit<ProveOutcome, "name" | "code"> {
  const build = text(get(values, `units.${unit}.run.build`));
  const setup = text(get(values, `units.${unit}.run.setup`));
  let ms = 0;
  const done = installed(stateDir);
  if (setup && !(done[root] ?? []).includes(setup)) {
    const i = sh(setup, root, inEnvironment(setup) ? ENVIRONMENT_TIMEOUT_MS : SETUP_TIMEOUT_MS);
    ms += i.ms;
    if (i.code !== 0) return { ok: false, ms, detail: `the setup failed (${setup}), so the build did not run:\n${tail(i.out) || `exited ${i.code}`}` };
    mkdirSync(join(stateDir, "access"), { recursive: true });
    writeFileSync(installedFile(stateDir), JSON.stringify({ ...done, [root]: [...(done[root] ?? []), setup] }, null, 2) + "\n");
  }
  const place = placeOf(build);
  const b = sh(build, root, place.timeoutMs);
  ms += b.ms;
  if (b.code === 124 && !inEnvironment(build)) return { ok: false, ms, detail: overBudget("the build") };
  if (b.code !== 0) return { ok: false, ms, detail: `the build failed:\n${tail(b.out) || `exited ${b.code}`}` };
  return { ok: true, ms, detail: `the build passed in ${Math.round(b.ms / 1000)} s ${place.where}` };
}

/** What a proof reads: the profile's values with the candidates in place, and the unit for a unit's name. */
function scopeOf(name: AccessName, input: ProveInput) {
  const tries = input.tries ?? {};
  return {
    values: withTries(input.values, tries),
    unconfirmed: new Set([...input.unconfirmed].filter((k) => !(k in tries))),
    unit: PROJECT_ONLY.has(name) ? undefined : input.part,
  };
}
type Scope = ReturnType<typeof scopeOf>;

/**
 * Proves one name at the desk and records the result under the hash of the record it ran. A failed
 * proof of `--try` candidates never overwrites a result recorded for another record, so a working
 * setup survives a failed attempt to change it.
 */
export function proveAccess(name: AccessName, input: ProveInput): ProveOutcome {
  const s = scopeOf(name, input);
  if (!input.queue || !HEAVY.has(name) || offDevbox(name, s)) return proveDesk(name, input, s);
  return withLockSync({ label: lockLabel(name, s.unit), repo: input.root, say: input.queue.say }, () => proveDesk(name, input, s));
}

function proveDesk(name: AccessName, input: ProveInput, s: Scope): ProveOutcome {
  const { values, unconfirmed, unit } = s;
  const now = input.now ?? new Date();
  const nothing = (detail: string): ProveOutcome => ({ name, code: 2, ok: false, ms: 0, detail });
  if (!unit && !PROJECT_ONLY.has(name)) return nothing(`${name} belongs to a unit: name it with --part or --path`);
  if (!setUp(name, values, unconfirmed, unit)) return nothing("no record to prove");
  let r: Omit<ProveOutcome, "name" | "code">;
  if (name === "build") r = proveBuild(values, unit!, input.root, input.stateDir);
  else if (name === "environment") r = proveEnvironment(values, unit!, input.root);
  else {
    const c = callOf(name, values, unit);
    if (typeof c === "string") return nothing(c);
    if (isToolCall(c.call)) {
      // Code can call a tool only through a session, so the one headless run stands for the desk too.
      const plan = toolPlan(name, c);
      if (typeof plan === "string") r = { ok: false, ms: 0, detail: plan };
      else return recordResult(name, input, s, runSession([plan], input, lockLabel(name, unit))[name]!, true);
    } else r = proveCommand(c, input.root);
  }
  return recordResult(name, input, s, { ...r, at: now.toISOString() }, false);
}

/**
 * Records a desk result (with `both`, also as the headless one) under the hash of the record it
 * ran. A failed proof of `--try` candidates never overwrites a result recorded for another record.
 */
function recordResult(name: AccessName, input: ProveInput, s: Scope, r: Result, both: boolean): ProveOutcome {
  const record = recordHash(name, s.values, s.unit);
  const before = readProofFile(input.stateDir, name, s.unit);
  const same = before?.record === record;
  const outcome: ProveOutcome = { name, code: r.ok ? 0 : 1, ok: r.ok, ms: r.ms, detail: r.detail };
  if (!r.ok && Object.keys(input.tries ?? {}).length && before && !same) return outcome;
  const desk: Result = { at: r.at, ok: r.ok, ms: r.ms, detail: r.detail };
  const headless = both ? desk : same ? before?.headless : undefined;
  const lastGood = r.ok ? desk.at : same ? before?.lastGood : undefined;
  writeProofFile(input.stateDir, name, {
    record, desk,
    ...(headless ? { headless } : {}),
    ...(lastGood ? { lastGood } : {}),
  }, s.unit);
  return outcome;
}

/** One outcome as `<name>  proven|failed|nothing to prove`, then its detail indented. */
export function renderProve(o: ProveOutcome): string {
  const head = `${o.name.padEnd(14)}  ${o.code === 0 ? `proven in ${o.ms} ms` : o.code === 1 ? "failed" : `nothing to prove: ${o.detail}`}`;
  return o.code === 2 || !o.detail ? head : `${head}\n${o.detail.split("\n").map((l) => `    ${l}`).join("\n")}`;
}

// ---- the headless runner -----------------------------------------------------------------------

/** The variables a running Claude Code session sets for its children: a copy of the command center's PARENT_SESSION_VARS. */
const PARENT_SESSION_VARS = new Set([
  "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "AI_AGENT", "CLAUDE_AGENT_SDK_VERSION", "MCP_CONNECTION_NONBLOCKING",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EMIT_STARTUP_TIMING", "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
  "CLAUDE_CODE_ENABLE_TASKS", "CC_API_URL", "CC_SESSION_TOKEN", "CC_PERMISSION_MODE", "CC_MODE_ANSWERS",
]);
const KEPT_VARS = new Set(["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "TMPDIR"]);
const KEPT_PREFIXES = ["LC_", "XDG_", "ANTHROPIC_", "CLAUDE_", "OB_"];
const HEADLESS_TIMEOUT_MS = 180_000;
const HEADLESS_MODEL = "haiku";

/**
 * The environment of the headless proof: what a login service has, never a desk shell's own
 * exports, and never a parent session's variables. It is stricter than any one service, so an
 * access that passes it passes there.
 */
export function headlessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    !PARENT_SESSION_VARS.has(k) && (KEPT_VARS.has(k) || KEPT_PREFIXES.some((p) => k.startsWith(p)))));
}

/**
 * Claude Code's own tools a check may never call: each runs commands, writes files or starts agents,
 * which a proof never needs, so a committed profile can never widen the session that far.
 */
const DENIED_OWN_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit", "Agent", "Task", "Skill", "SlashCommand"]);

/** The session's arguments: it may run only the inner proofs and the named tools, and asks nothing. */
export function headlessArgs(prompt: string, tools: string[], ob: string): string[] {
  return ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", HEADLESS_MODEL, "--permission-mode", "dontAsk",
    "--no-session-persistence", "--allowedTools", `Bash(${ob} access prove * --inner *)`, ...tools];
}

interface ToolCall { tool: string; args: Record<string, unknown> }
/** What one name asks of the session: an inner proof of a command, or a tool call judged from the stream. */
type Plan = { name: AccessName; check: Call } & ({ inner: true } | { inner: false; call: ToolCall });

/** A tool server's tool, `mcp__<server>__<tool>`. */
const TOOL_SERVER_TOOL = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;
/** One of Claude Code's own tools, such as Artifact. */
const OWN_TOOL = /^[A-Z][A-Za-z0-9]*$/;

/** The first word of a call and the rest. */
const split = (call: string): [string, string] => {
  const t = call.trim();
  const sp = t.indexOf(" ");
  return sp < 0 ? [t, ""] : [t.slice(0, sp), t.slice(sp + 1).trim()];
};

/** Whether a check's call is a tool's name and its JSON arguments rather than a command. */
export function isToolCall(call: string): boolean {
  const [first, rest] = split(call);
  return first.startsWith("mcp__") || (OWN_TOOL.test(first) && rest.startsWith("{"));
}

/** The vendor browser's tool, as a session names it. */
export const vendorBrowserTool = (tool: string, root = pluginRoot()): string => pluginServerTool("vendor-browser", tool, root);

/** A tool call's plan, or why it can't be made: the session may call only tool servers' tools and harmless own tools. */
function toolPlan(name: AccessName, c: Call): Plan | string {
  const [tool, rest] = split(c.call);
  if (OWN_TOOL.test(tool) && DENIED_OWN_TOOLS.has(tool)) return `${tool} runs commands or changes files, so no check may call it`;
  if (!OWN_TOOL.test(tool) && !TOOL_SERVER_TOOL.test(tool)) return `${tool} is not a tool server's tool (mcp__<server>__<tool>)`;
  try {
    return { name, check: c, inner: false, call: { tool, args: rest ? (JSON.parse(rest) as Record<string, unknown>) : {} } };
  } catch (e) {
    return `the check's call is not <tool> <json arguments>: ${(e as Error).message}`;
  }
}

interface ToolRun { tool: string; isError: boolean; text: string }

/** The tool calls of a stream-json session, in order, each with its result. */
function toolRuns(stdout: string): ToolRun[] {
  const runs = new Map<string, ToolRun>();
  for (const line of stdout.split("\n")) {
    let ev: { type?: string; message?: { content?: unknown } };
    try { ev = JSON.parse(line) as typeof ev; } catch { continue; }
    const blocks = Array.isArray(ev.message?.content) ? (ev.message!.content as Record<string, unknown>[]) : [];
    for (const b of blocks) {
      if (ev.type === "assistant" && b.type === "tool_use") runs.set(String(b.id), { tool: String(b.name), isError: true, text: "the tool returned no result" });
      if (ev.type === "user" && b.type === "tool_result" && runs.has(String(b.tool_use_id))) {
        const content = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c.text ?? "").join("\n") : "";
        runs.set(String(b.tool_use_id), { tool: runs.get(String(b.tool_use_id))!.tool, isError: b.is_error === true, text: content });
      }
    }
  }
  return [...runs.values()];
}

/** Judges one tool plan from the session's tool runs, consuming the run it uses. */
function judgeTool(plan: Extract<Plan, { inner: false }>, runs: ToolRun[]): Omit<Result, "at"> {
  const i = runs.findIndex((r) => r.tool === plan.call.tool);
  if (i < 0) return { ok: false, ms: 0, detail: `the session did not call ${plan.call.tool}` };
  const run = runs.splice(i, 1)[0]!;
  if (run.isError) return { ok: false, ms: 0, detail: tail(run.text) || "the tool returned an error" };
  const pattern = expectPattern(plan.check);
  if (typeof pattern === "string") return { ok: false, ms: 0, detail: pattern };
  return { ...judgeOutput(pattern, run.text, "result"), ms: 0 };
}

/** The bundled ob, as the session runs it; quoted when its path has a space. */
function obCommand(): string {
  const ob = join(pluginRoot(), "bin", "ob");
  return /\s/.test(ob) ? `'${ob}'` : ob;
}

/**
 * Runs one headless session for every plan and returns each name's result. The ob command's
 * session waits for a turn in the heavy-run queue and holds it while it runs.
 */
function runSession(plans: Plan[], input: ProveInput, label: string): Partial<Record<AccessName, Result>> {
  if (!input.queue) return runSessionNow(plans, input.root, input.stateDir);
  return withLockSync({ label, repo: input.root, say: input.queue.say }, () => runSessionNow(plans, input.root, input.stateDir));
}

function runSessionNow(plans: Plan[], root: string, stateDir: string): Partial<Record<AccessName, Result>> {
  const ob = obCommand();
  const innerFile = join(stateDir, "access", `.inner-${createHash("sha256").update(`${process.pid}${Date.now()}${Math.random()}`).digest("hex").slice(0, 12)}.json`);
  const inner = plans.filter((p) => p.inner);
  mkdirSync(join(stateDir, "access"), { recursive: true });
  writeFileSync(innerFile, JSON.stringify({ names: Object.fromEntries(inner.map((p) => [p.name, p.check])), results: {} }));
  const steps = plans.map((p) => p.inner
    ? `Run this exact command with the Bash tool: \`${ob} access prove ${p.name} --inner ${innerFile}\``
    : `Call the tool \`${p.call.tool}\` with exactly these arguments: ${JSON.stringify(p.call.args)}`);
  const prompt = ["You are checking that ouroboros's access works in a headless session. Do exactly these steps, in order, and nothing else. Do not explain.",
    ...steps.map((s, i) => `${i + 1}. ${s}`), "After the last step, reply with the word done."].join("\n");
  const tools = [...new Set(plans.flatMap((p) => (p.inner ? [] : [p.call.tool])))];
  const cmd = process.env.OB_ACCESS_HEADLESS_CMD || process.env.OB_CLAUDE_BIN || "claude";
  const timeout = Number(process.env.OB_ACCESS_HEADLESS_TIMEOUT_MS) || HEADLESS_TIMEOUT_MS;
  const start = Date.now();
  // CLAUDE_CODE_ARTIFACT turns Claude Code's artifact tools on in a claude -p session, as the command center does.
  const env = { ...headlessEnv(), CLAUDE_CODE_ARTIFACT: "1" };
  const r = spawnSync(cmd, headlessArgs(prompt, tools, ob), { cwd: root, env, encoding: "utf8", timeout, maxBuffer: MAX_OUTPUT_BYTES });
  const ms = Date.now() - start;
  const at = new Date().toISOString();
  let failure = "";
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") failure = `the headless session did not end within ${Math.round(timeout / 1000)} s`;
  else if (r.error) failure = `could not start the headless session (${cmd}): ${r.error.message}`;
  else if (r.status !== 0) failure = `the headless session exited ${r.status ?? r.signal}: ${tail(r.stderr ?? "")}`;
  let innerResults: Record<string, Result> = {};
  try { innerResults = (JSON.parse(readFileSync(innerFile, "utf8")) as { results: Record<string, Result> }).results; } catch { /* the session never wrote it */ }
  rmSync(innerFile, { force: true });
  const runs = toolRuns(r.stdout ?? "");
  const out: Partial<Record<AccessName, Result>> = {};
  for (const p of plans) {
    if (p.inner) out[p.name] = innerResults[p.name] ?? { at, ok: false, ms, detail: failure || "the headless session did not run the inner proof" };
    else out[p.name] = failure ? { at, ok: false, ms, detail: failure } : { at, ...judgeTool(p, runs), ms };
  }
  return out;
}

/**
 * `ob access prove --headless`: one session for every name. A command runs inside the session as an
 * inner proof; a tool's call is judged from the session's stream and stored as both results. A
 * headless result is written only beside a desk result of the same record.
 */
export function proveHeadless(names: AccessName[], input: ProveInput): ProveOutcome[] {
  const outcomes = new Map<AccessName, ProveOutcome>();
  const plans: Plan[] = [];
  const scopes = new Map<AccessName, Scope>();
  for (const name of names) {
    const nothing = (detail: string) => outcomes.set(name, { name, code: 2, ok: false, ms: 0, detail });
    const s = scopeOf(name, input);
    scopes.set(name, s);
    if (!isKind(name)) { nothing("no headless half: it counts as proven on the desk alone"); continue; }
    if (!s.unit && !PROJECT_ONLY.has(name)) { nothing(`${name} belongs to a unit: name it with --part or --path`); continue; }
    if (!setUp(name, s.values, s.unconfirmed, s.unit)) { nothing("no record to prove"); continue; }
    const c = callOf(name, s.values, s.unit);
    if (typeof c === "string") { nothing(c); continue; }
    if (!isToolCall(c.call)) { plans.push({ name, check: c, inner: true }); continue; }
    const plan = toolPlan(name, c);
    if (typeof plan === "string") outcomes.set(name, recordResult(name, input, s, { at: (input.now ?? new Date()).toISOString(), ok: false, ms: 0, detail: plan }, true));
    else plans.push(plan);
  }
  const results = plans.length ? runSession(plans, input, lockLabel(plans.map((p) => p.name).join(" "), input.part)) : {};
  for (const p of plans) {
    const r = results[p.name]!;
    const s = scopes.get(p.name)!;
    if (!p.inner) { outcomes.set(p.name, recordResult(p.name, input, s, r, true)); continue; }
    const record = recordHash(p.name, s.values, s.unit);
    const before = readProofFile(input.stateDir, p.name, s.unit);
    const outcome: ProveOutcome = { name: p.name, code: r.ok ? 0 : 1, ok: r.ok, ms: r.ms, detail: r.detail };
    if (before && before.record !== record) { outcomes.set(p.name, { ...outcome, detail: `${r.detail}\nnot recorded: run the desk proof of this record first` }); continue; }
    writeProofFile(input.stateDir, p.name, { ...(before ?? { record }), headless: r }, s.unit);
    outcomes.set(p.name, outcome);
  }
  return names.map((n) => outcomes.get(n)!);
}

/** `ob access prove <name> --inner <file>`: proves the check the inner file holds, never the profile's, and writes the result back. */
export function proveInner(name: AccessName, file: string, root: string): ProveOutcome {
  const f = JSON.parse(readFileSync(file, "utf8")) as { names: Record<string, Partial<Call>>; results: Record<string, Result> };
  const c = f.names[name];
  if (!c || typeof c.call !== "string" || !isKind(name)) return { name, code: 2, ok: false, ms: 0, detail: `the inner file holds no check for ${name}` };
  const r = proveCommand({ call: c.call, expect: text(c.expect), expectKey: text(c.expectKey) }, root);
  f.results[name] = { at: new Date().toISOString(), ok: r.ok, ms: r.ms, detail: r.detail };
  writeFileSync(file, JSON.stringify(f));
  return { name, code: r.ok ? 0 : 1, ok: r.ok, ms: r.ms, detail: r.detail };
}

// ---- the check before use ----------------------------------------------------------------------

export interface CheckOutcome { state: AccessState; text: string }

/**
 * `ob access check <name>`: the state, for a step about to use the access. It runs the desk proof
 * again first when the desk result is stale or missing. It only guides: the step decides.
 */
export function checkAccess(name: AccessName, input: ProveInput): CheckOutcome {
  const now = input.now ?? new Date();
  const { values, unconfirmed, unit } = scopeOf(name, input);
  const stateNow = () => accessState(name, values, unconfirmed, readProofFile(input.stateDir, name, unit), now, unit);
  let state = stateNow();
  if (state === "stale" || state === "never proven") {
    proveAccess(name, input);
    state = stateNow();
  }
  const file = readProofFile(input.stateDir, name, unit);
  const label = state === "proven" ? `proven ${age(file?.desk?.at, now)} ago`
    : state === "desk only" ? `desk only, proven ${age(file?.desk?.at, now)} ago at the desk`
    : state === "failing" ? `failing since ${file?.desk?.at}, ${file?.lastGood ? `last worked ${file.lastGood}` : "never worked"}`
    : state;
  const lines = [[unit, name.padEnd(14), label, shownCall(name, values, unit)].filter(Boolean).join("  ").trimEnd()];
  if (state === "desk only") lines.push("  not proven in a headless session: a session a service starts may not reach it");
  if (state === "failing") {
    lines.push(...(file?.desk?.detail ?? "").split("\n").filter(Boolean).map((l) => `  ${l}`));
    lines.push("  fix: run /ob:hello");
  }
  if (state === "not set up") lines.push("  fix: run /ob:hello to set it up");
  return { state, text: lines.join("\n") };
}

// ---- proofs in the background --------------------------------------------------------------------

/** What `<state>/access/.running-<pid>` holds while a proof runs: the names, the unit asked for, and when it started. */
export interface Running { names: AccessName[]; part: string | null; headless: boolean; at: string }
/** What `<state>/access/.last-<unit|project>.<name>.json` holds: the last proof's exit code and what it printed. */
interface Last { code: number; at: string; text: string }

export const runningPath = (stateDir: string, pid: number) => join(stateDir, "access", `.running-${pid}`);
const lastPath = (stateDir: string, name: AccessName, part: string | null) => join(stateDir, "access", `.last-${part ?? "project"}.${name}.json`);

export function writeRunning(stateDir: string, pid: number, r: Running): void {
  mkdirSync(join(stateDir, "access"), { recursive: true });
  writeFileSync(runningPath(stateDir, pid), JSON.stringify(r));
}

/** Records how the proof of a name ended, for `ob access wait`. A project name is recorded as the project's. */
export function writeLast(stateDir: string, name: AccessName, part: string | null, code: number, text: string): void {
  mkdirSync(join(stateDir, "access"), { recursive: true });
  writeFileSync(lastPath(stateDir, name, PROJECT_ONLY.has(name) ? null : part), JSON.stringify({ code, at: new Date().toISOString(), text } satisfies Last));
}

/** Each proof marker in the state folder, with its pid. An empty marker (from an older ob) names nothing. */
function markers(stateDir: string): (Running & { pid: number; file: string })[] {
  const dir = join(stateDir, "access");
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^\.running-\d+$/.test(f)); } catch { return []; }
  return files.flatMap((f) => {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as Running;
      return [{ ...r, pid: Number(f.slice(".running-".length)), file: join(dir, f) }];
    } catch { return []; }
  });
}

export interface WaitOutcome { code: 0 | 1 | 124; text: string }

/**
 * `ob access wait <name> [--part <name>] [--timeout <s>]`: waits while a proof of that name runs,
 * then gives how it ended: 0 proven, 1 failed, 124 still running when the timeout passed. A marker
 * whose process is gone without a result counts as a failed proof, and is removed. A project name's
 * proof is the project's, whatever unit its run named.
 */
export function waitForProof(stateDir: string, name: AccessName, part: string | null, timeoutS: number, alive: (pid: number) => boolean): WaitOutcome {
  const end = Date.now() + timeoutS * 1000;
  const poll = Number(process.env.OB_QUEUE_POLL_MS) || 1_000;
  const project = PROJECT_ONLY.has(name);
  const unit = project ? null : part;
  for (;;) {
    const mine = markers(stateDir).filter((m) => m.names?.includes(name) && (project || (m.part ?? null) === unit));
    const live = mine.filter((m) => alive(m.pid));
    if (!live.length) {
      for (const m of mine) rmSync(m.file, { force: true });
      let last: Last | undefined;
      try { last = JSON.parse(readFileSync(lastPath(stateDir, name, unit), "utf8")) as Last; } catch { /* none yet */ }
      const lost = mine.find((m) => !last || Date.parse(last.at) < Date.parse(m.at));
      if (lost) return { code: 1, text: `the proof of ${name} (pid ${lost.pid}) stopped before it recorded a result` };
      if (!last) return { code: 1, text: `no proof of ${name}${unit ? ` for ${unit}` : ""} has run` };
      return { code: last.code === 0 ? 0 : 1, text: last.text };
    }
    if (Date.now() >= end) return { code: 124, text: `the proof of ${name} is still running (pid ${live.map((m) => m.pid).join(", ")})` };
    nap(Math.min(poll, Math.max(0, end - Date.now())));
  }
}
