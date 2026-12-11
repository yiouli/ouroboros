/**
 * The plugin-session driver: graded evals of a Claude Code plugin, run as real headless sessions
 * with the plugin loaded. A headless prompt cannot load a plugin, run a slash command or see hooks
 * and the plugin's own commands, so skills and commands are graded this way instead.
 *
 * A target is a module (target.mjs) whose default export is { name, scenarios, teeth?, samples?,
 * minPass? }. Each scenario builds a fixture repo (setup), may add environment (env) and MCP
 * servers (mcp), sends its turns to a headless Claude Code with the plugin loaded, and grades the
 * transcript and the repo's state (grade). Each scenario runs `samples` times and passes when at
 * least `minPass` samples pass. A sample whose session hits its time limit, or whose grade says
 * `void`, is void: it runs once more alone and never counts as a failure. A scenario short of
 * `minPass` runs as many samples again, alone, and passes at the same share of all of them (two of
 * three becomes four of six). Teeth run the scenarios named in teeth.mustFail against a copy of
 * the plugin that teeth.mutate broke, and at least one of them must fail. A run with `broken` set
 * runs every scenario on that broken copy alone, and fails when the copy fails, as a before run needs.
 *
 * Ported from tests/ouroboros/lib/ob-eval.mjs, drive.mjs and evals-cli.mjs (V1).
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { pooledMap } from "./drivers.js";
import type { Json } from "./util.js";

/** A turn's `content`, when set, is sent in place of its text: content blocks, such as text and images. */
export type Turn = string | { text: string; content?: Json[]; before?: () => void; ready?: () => boolean; readyTimeoutMs?: number };
export interface Event { type: string; subtype?: string; message?: Json; result?: string; parent_tool_use_id?: string | null; [k: string]: Json }

/**
 * Drives one headless Claude Code process through several turns. Each turn is sent only after the
 * previous one's result event, because a message written mid-turn joins the running turn. `error`
 * says why a session could not be graded: the binary did not start, or the session ended (or timed
 * out) before answering every turn.
 */
export function drive({ bin, cwd, turns, args = [], env = process.env, timeoutMs = 10 * 60_000 }: { bin: string; cwd: string; turns: Turn[]; args?: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ events: Event[]; code: number | null; stderr: string; error?: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const events: Event[] = [];
    // Each event carries `ms`, the milliseconds since the session started, so a grade can read when a question came.
    const started = Date.now();
    const child = spawn(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let error: string | undefined;
    // A notification turn also ends in a result, so a turn counts as answered only by a result after it was sent.
    let sent = 0;
    let lastAnswered = true;
    let timedOut = false;
    child.on("error", (e) => { error ??= `could not start ${bin}: ${e.message}`; });
    // A session that exits early closes its input, and the next turn's write fails; close says why.
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => { stderr += d; });
    // Busy from a turn's first assistant event to its result. A background subagent's notification
    // starts a turn no user message announced, so idleness is read from the stream.
    let idle = true;
    const send = (turn: Turn) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      idle = false; sent++; lastAnswered = false;
      if (typeof turn === "object" && turn.before) turn.before();
      const text = typeof turn === "object" ? turn.text : turn;
      const content = typeof turn === "object" && turn.content ? turn.content : text;
      child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
    };
    const denyPrompt = (ev: Event) => {
      const request = ev.request as Json | undefined;
      if (request?.subtype !== "can_use_tool" || !child.stdin.writable) return;
      child.stdin.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: ev.request_id, response: { behavior: "deny", message: "No answer: the eval driver answers only through its question hook" } } }) + "\n");
    };
    let i = 0;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    // A turn with ready() waits until it holds and the session is idle: a session whose subagents run
    // in the background ends its turn early and resumes on their notifications, so the next turn must
    // neither overtake them nor join the turn one of them started.
    let waiting: NodeJS.Timeout | null = null;
    const next = () => {
      if (i >= turns.length) { child.stdin.end(); return; }
      const turn = turns[i] as Turn;
      const ready = typeof turn === "object" ? turn.ready : undefined;
      if (ready && !ready()) {
        if (waiting) return;
        const until = Date.now() + ((typeof turn === "object" && turn.readyTimeoutMs) || 20 * 60_000);
        waiting = setInterval(() => { if ((idle && ready()) || Date.now() > until) { clearInterval(waiting!); waiting = null; i++; send(turn); } }, 3_000);
        return;
      }
      if (waiting) { clearInterval(waiting); waiting = null; }
      i++; send(turn);
    };
    next();
    createInterface({ input: child.stdout }).on("line", (line) => {
      let ev: Event;
      try { ev = JSON.parse(line) as Event; } catch { return; }
      ev.ms = Date.now() - started;
      events.push(ev);
      if (ev.type === "assistant") idle = false;
      // A prompt the session's hooks left standing (it runs with --permission-prompt-tool stdio to
      // offer AskUserQuestion) is refused, so the session never waits on a person.
      if (ev.type === "control_request") denyPrompt(ev);
      if (ev.type === "result") { idle = true; lastAnswered = true; next(); }
    });
    // Settled on close, once the last events are read; exit never comes when the binary did not start.
    // A process left holding the session's stdout would keep close away, so exit settles it soon after.
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); if (waiting) clearInterval(waiting);
      // Results cannot be tied to turns once a notification interleaves, so a finished session is also
      // one that exited cleanly after its input closed; a crash or a timeout never does.
      const answered = lastAnswered ? sent : sent - 1;
      if (!error && (answered < turns.length || code !== 0)) error = `the session ${timedOut ? `timed out after ${timeoutMs}ms` : `ended (exit ${code ?? signal})`} after answering ${Math.min(answered, turns.length)} of ${turns.length} turns`;
      resolve({ events, code, stderr, ...(error ? { error } : {}), ...(timedOut ? { timedOut } : {}) });
    };
    child.on("close", finish);
    child.on("exit", (code, signal) => { setTimeout(() => finish(code, signal), 2_000); });
  });
}

export interface ToolUse { name: string; input: Json; parent: string | null }
export interface Summary { toolUses: ToolUse[]; toolResults: string[]; skills: string[]; agents: string[]; bash: string[]; final: string; texts: string[]; init: Event | undefined }

/** Tool uses, Skill calls, subagents, Bash commands and the final text, from a transcript. */
export function summarize(events: Event[]): Summary {
  const toolUses: ToolUse[] = [];
  const toolResults: string[] = [];
  for (const ev of events) {
    const content = (ev.message?.content ?? []) as Json[];
    if (!Array.isArray(content)) continue;
    if (ev.type === "assistant") for (const b of content) if (b.type === "tool_use") toolUses.push({ name: b.name, input: b.input ?? {}, parent: ev.parent_tool_use_id ?? null });
    if (ev.type === "user") for (const b of content) if (b.type === "tool_result") toolResults.push(typeof b.content === "string" ? b.content : (b.content ?? []).map((c: Json) => c.text ?? "").join("\n"));
  }
  const results = events.filter((e) => e.type === "result");
  return {
    toolUses,
    toolResults,
    skills: toolUses.filter((t) => t.name === "Skill").map((t) => String(t.input.skill ?? t.input.command ?? "")),
    agents: toolUses.filter((t) => t.name === "Agent" || t.name === "Task").map((t) => String(t.input.subagent_type ?? "")),
    bash: toolUses.filter((t) => t.name === "Bash").map((t) => String(t.input.command ?? "")),
    final: String(results.at(-1)?.result ?? ""),
    texts: results.map((r) => String(r.result ?? "")),
    init: events.find((e) => e.type === "system" && e.subtype === "init"),
  };
}

/** Whether a binary is an executable file, by path or on the PATH. */
export function runnable(bin: string): boolean {
  const candidates = bin.includes("/") ? [bin] : (process.env.PATH ?? "").split(":").filter(Boolean).map((d) => join(d, bin));
  return candidates.some((p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } });
}

/** The Claude Code binary: $OB_CLAUDE_BIN, else the newest VS Code extension's, else claude. */
export function claudeBin(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OB_CLAUDE_BIN) return env.OB_CLAUDE_BIN;
  try {
    const found = execFileSync("bash", ["-c", "ls -d $HOME/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1"]).toString().trim();
    if (found) return found;
  } catch { /* fall through */ }
  return "claude";
}

export interface SampleContext extends Summary {
  repo: string; state: string; events: Event[]; exitCode: number | null;
  exists: (rel: string) => boolean; read: (rel: string) => string; git: (...a: string[]) => string;
}
/**
 * One of a scenario's answers: the first whose `match`, a regular expression, finds an
 * AskUserQuestion question answers it with `pick`: an option's label, a list of labels that answers a
 * multi-select, or `{ type }`, typed text.
 */
export interface Answer { match: string; pick: string | string[] | { type: string } }

/**
 * What a session needs so its AskUserQuestion calls are answered headlessly: the PreToolUse hook
 * (`hook`, tests/ouroboros/lib/answer-questions.mjs) in its settings, the answers file the hook reads
 * through OB_EVAL_ANSWERS, and the flag that makes a headless session offer AskUserQuestion at all.
 */
export function questionAnswering(state: string, answers: Answer[], hook: string): { hooks: Json; env: Record<string, string>; args: string[] } {
  const file = join(state, "answers.json");
  writeFileSync(file, JSON.stringify(answers));
  return {
    hooks: { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}` }] }] },
    env: { OB_EVAL_ANSWERS: file },
    args: ["--permission-prompt-tool", "stdio"],
  };
}

/**
 * Whether a background lane of /ob:hello is still running in a sample: a lane file,
 * `<OB_STATE_HOME>/<repo>/hello/<nonce>/<lane>.json` (the run folder under ob's work dir), that
 * holds `"running": true`.
 */
export function lanesRunning(stateHome: string): boolean {
  const dirs = (d: string) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(d, e.name)); } catch { return []; } };
  for (const run of dirs(stateHome).flatMap((repo) => dirs(join(repo, "hello"))))
    for (const f of readdirSync(run).filter((n) => n.endsWith(".json"))) {
      try { if ((JSON.parse(readFileSync(join(run, f), "utf8")) as Json).running === true) return true; } catch { /* a file being written */ }
    }
  return false;
}

/** Each turn held while a lane runs, besides its own ready(), so background lanes finish inside the sample. */
const heldForLanes = (turns: Turn[], state: string): Turn[] => turns.map((t) => {
  const turn = typeof t === "string" ? { text: t } : t;
  return { ...turn, ready: () => (turn.ready ? turn.ready() : true) && !lanesRunning(state) };
});

export interface PluginScenario {
  id: string;
  setup: () => string | Promise<string>;
  turns: Turn[];
  /** Answers to the session's AskUserQuestion calls; with them, the driver installs its question hook. */
  answers?: Answer[];
  env?: (c: { repo: string; state: string }) => Json;
  mcp?: (c: { repo: string; state: string }) => Json;
  /** A grade with `void` set says the sample could not be judged, as when the session waited on a lock. */
  grade: (ctx: SampleContext) => Grade | Promise<Grade>;
  /** The session's limit, for a scenario longer than the driver's default. */
  timeoutMs?: number;
}
/** Why a sample could not be judged: its session hit its time limit, or it waited on a lock. */
export type VoidReason = "timeout" | "lock";
export interface Grade { pass: boolean; detail?: string; void?: VoidReason }
export interface PluginTarget { name: string; scenarios: PluginScenario[]; samples?: number; minPass?: number; teeth?: { mutate: (pluginDir: string) => void; mustFail: string[] } }
export interface RunOptions {
  plugin: string; bin: string; model: string; samples?: number | undefined; parallel: number; noTeeth?: boolean; timeoutMs?: number; scenarios?: string[] | undefined; broken?: boolean;
  /** The question hook a scenario with `answers` installs: `<tests root>/lib/answer-questions.mjs`. */
  answerHook?: string;
}

const gitIn = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString();

export interface SampleResult { pass: boolean; detail?: string; void?: VoidReason; error?: boolean; final?: string; skills?: string[]; bash?: string[] }

async function runSample(pluginDir: string, scenario: PluginScenario, opts: RunOptions): Promise<SampleResult> {
  const repo = await scenario.setup();
  const state = mkdtempSync(join(tmpdir(), "ob-eval-state-"));
  const settings = join(state, "settings.json");
  if (scenario.answers && !opts.answerHook) throw new Error(`${scenario.id} has answers, but the run has no question hook (answerHook)`);
  const asking = scenario.answers && opts.answerHook ? questionAnswering(state, scenario.answers, opts.answerHook) : undefined;
  writeFileSync(settings, JSON.stringify({ disableClaudeAiConnectors: true, ...(asking ? { hooks: asking.hooks } : {}) }));
  // The plugin's own servers, keyed as Claude Code names them, since --strict-mcp-config drops them.
  // A plugin without an ob of its own (not ouroboros) has none.
  const ob = join(pluginDir, "bin/ob");
  const servers = existsSync(ob) ? JSON.parse(execFileSync(ob, ["mcp-config"], { env: { ...process.env, OB_PLUGIN_ROOT: pluginDir } }).toString()) : { mcpServers: {} };
  if (scenario.mcp) Object.assign(servers.mcpServers, await scenario.mcp({ repo, state }));
  const mcp = join(state, "mcp.json");
  writeFileSync(mcp, JSON.stringify(servers));
  // The plugin under test's ob comes first, so another checkout's ob on the PATH never answers for it.
  const env: NodeJS.ProcessEnv = { ...process.env, OB_STATE_HOME: state, PATH: `${join(pluginDir, "bin")}:${process.env.PATH ?? ""}` };
  // This session's own Claude Code markers go before the scenario's env, so a scenario can still set one.
  // The sign-in token stays: where no one is logged in, such as a container, it is the session's only sign-in.
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete env[k];
  const extra = scenario.env ? { ...(await scenario.env({ repo, state })) } : {};
  if (extra.PATH_PREPEND) { env.PATH = `${extra.PATH_PREPEND}:${env.PATH}`; delete extra.PATH_PREPEND; }
  Object.assign(env, extra, asking?.env ?? {});
  // No user settings source, so the user's own plugins stay out; the plugin under test comes in by --plugin-dir.
  const args = ["--plugin-dir", pluginDir, "--setting-sources", "project,local", "--model", opts.model, "--settings", settings, "--strict-mcp-config", "--mcp-config", mcp, "--dangerously-skip-permissions", ...(asking?.args ?? [])];
  const { events, code, stderr, error, timedOut } = await drive({ bin: opts.bin, cwd: repo, turns: heldForLanes(scenario.turns, state), args, env, ...(scenario.timeoutMs ?? opts.timeoutMs ? { timeoutMs: scenario.timeoutMs ?? opts.timeoutMs } : {}) });
  const s = summarize(events);
  // A session that did not answer every turn cannot be graded on them.
  if (error) return { pass: false, error: true, ...(timedOut ? { void: "timeout" as const } : {}), detail: `${error}${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}`, final: s.final.slice(0, 400), skills: s.skills, bash: s.bash.slice(0, 20) };
  const ctx: SampleContext = {
    ...s, repo, state, events, exitCode: code,
    exists: (rel) => existsSync(join(repo, rel)),
    read: (rel) => (existsSync(join(repo, rel)) ? readFileSync(join(repo, rel), "utf8") : ""),
    git: (...a) => { try { return gitIn(repo, ...a); } catch { return ""; } },
  };
  let verdict: Grade;
  try { verdict = await scenario.grade(ctx); } catch (e) { verdict = { pass: false, detail: `grader threw: ${(e as Error).message}` }; }
  return { ...verdict, final: s.final.slice(0, 400), skills: s.skills, bash: s.bash.slice(0, 20) };
}

/**
 * One scenario's call: `passes` of the `samples` that were graded, `void` samples that were not,
 * `need` passes for the call, and `results` in the order they ran. `called` is false when too few
 * samples were graded to make the call, and `pass` is then false too.
 */
export interface ScenarioReport { passes: number; samples: number; need: number; void: number; extended: boolean; pass: boolean; called: boolean; results: SampleResult[] }
export interface PluginReport {
  target: string; model: string; samples: number; minPass: number;
  conditions: Record<string, Record<string, ScenarioReport>>;
  verdict: "PASS" | "FAIL" | "ERROR"; teeth: "TEETH" | "NO TEETH" | "none";
}

/**
 * The call on one scenario in one condition, from its `first` samples: each void sample runs once
 * more alone, and a treatment scenario short of its count runs as many samples again, alone. The
 * call is made once enough samples were graded, or once the ones still void could not change it.
 */
async function callScenario(condition: string, first: SampleResult[], run: () => Promise<SampleResult>, samples: number, minPass: number): Promise<ScenarioReport> {
  const results = [...first];
  const retryVoid = async (from: number) => { for (let i = from, end = results.length; i < end; i++) if (results[i]!.void) results.push(await run()); };
  // A crashed session on a broken copy never counts as that copy failing: it says nothing about it.
  const passed = (r: SampleResult) => r.pass || (condition !== "treatment" && !!r.error && !r.void);
  const tally = () => { const graded = results.filter((r) => !r.void); return { graded: graded.length, passes: graded.filter(passed).length }; };
  await retryVoid(0);
  let t = tally();
  let need = minPass;
  let extended = false;
  if (condition !== "teeth" && samples > 1 && t.graded >= samples && t.passes < minPass) {
    // The same share of twice the samples, given only when the extra samples can still reach it.
    const total = samples * 2;
    const more = Math.ceil((minPass * total) / samples);
    if (t.passes + samples >= more) {
      extended = true;
      need = more;
      const from = results.length;
      for (let i = 0; i < samples; i++) results.push(await run());
      await retryVoid(from);
      t = tally();
    }
  }
  const wanted = extended ? samples * 2 : samples;
  const called = t.graded >= wanted || t.passes >= need || t.passes + (wanted - t.graded) < need;
  return { passes: t.passes, samples: t.graded, need, void: results.length - t.graded, extended, pass: called && t.passes >= need, called, results };
}

export async function runPluginTarget(target: PluginTarget, opts: RunOptions): Promise<PluginReport> {
  const samples = opts.samples ?? target.samples ?? 3;
  const minPass = Math.min(samples, target.minPass ?? Math.ceil((samples * 2) / 3));
  const only = opts.scenarios?.length ? new Set(opts.scenarios) : undefined;
  const chosen = only ? target.scenarios.filter((s) => only.has(s.id)) : target.scenarios;
  const brokenCopy = (mutate: (dir: string) => void) => {
    const dir = join(mkdtempSync(join(tmpdir(), "ob-eval-teeth-")), "ouroboros");
    cpSync(opts.plugin, dir, { recursive: true });
    mutate(dir);
    return dir;
  };
  if (opts.broken && !target.teeth) throw new Error(`--broken: ${target.name} has no teeth.mutate to break the plugin with`);
  // Absolute, because each session runs with the fixture repo as its cwd.
  const conditions: { name: string; plugin: string }[] = opts.broken && target.teeth ? [{ name: "broken", plugin: brokenCopy(target.teeth.mutate) }] : [{ name: "treatment", plugin: resolvePath(opts.plugin) }];
  const teethScenarios = chosen.filter((s) => target.teeth?.mustFail.includes(s.id));
  if (target.teeth && !opts.noTeeth && !opts.broken && teethScenarios.length) conditions.push({ name: "teeth", plugin: brokenCopy(target.teeth.mutate) });
  const report: PluginReport = { target: target.name, model: opts.model, samples, minPass, conditions: {}, verdict: "FAIL", teeth: "none" };
  for (const c of conditions) {
    const scenarios = c.name === "teeth" ? teethScenarios : chosen;
    const jobs = scenarios.flatMap((s) => Array.from({ length: samples }, () => s));
    const results = await pooledMap(jobs, opts.parallel, (s) => runSample(c.plugin, s, opts));
    report.conditions[c.name] = {};
    // Retries and extra samples run one scenario at a time, alone.
    for (const s of scenarios) {
      const first = results.filter((_, i) => jobs[i] === s);
      report.conditions[c.name]![s.id] = await callScenario(c.name, first, () => runSample(c.plugin, s, opts), samples, minPass);
    }
  }
  const treatment = Object.values(report.conditions.treatment ?? report.conditions.broken ?? {});
  const teeth = report.conditions.teeth ? Object.values(report.conditions.teeth) : undefined;
  const treatmentOk = treatment.every((r) => r.pass);
  const teethOk = !teeth || teeth.some((r) => r.called && !r.pass);
  // A FAIL needs a call that failed; a run short of graded samples for its calls is an ERROR.
  const failed = treatment.some((r) => r.called && !r.pass) || (!!teeth && !teethOk && teeth.every((r) => r.called));
  report.verdict = treatmentOk && teethOk ? "PASS" : failed ? "FAIL" : "ERROR";
  report.teeth = report.conditions.teeth ? (teethOk ? "TEETH" : "NO TEETH") : "none";
  return report;
}

/** Plugin-session targets under a root: <root>/skills/<skill>/evals/<target>/ and <root>/evals/<target>/. */
export function pluginTargets(root: string): { skill: string; name: string; file: string }[] {
  const out: { skill: string; name: string; file: string }[] = [];
  const skills = join(root, "skills");
  for (const skill of existsSync(skills) ? readdirSync(skills) : []) {
    const ev = join(skills, skill, "evals");
    if (existsSync(ev)) for (const t of readdirSync(ev)) if (existsSync(join(ev, t, "target.mjs"))) out.push({ skill, name: t, file: join(ev, t, "target.mjs") });
  }
  const top = join(root, "evals");
  for (const t of existsSync(top) ? readdirSync(top) : []) if (existsSync(join(top, t, "target.mjs"))) out.push({ skill: t, name: t, file: join(top, t, "target.mjs") });
  return out;
}

/**
 * `ob-engine eval plugin --root <dir> --plugin <dir> <target or skill>... | --all [--scenario <id>]...
 * [--broken] [--samples N] [--model M] [--parallel N] [--no-teeth]`. `--scenario` runs only the
 * scenarios it names, and a named target that holds none of them is skipped. `--broken` runs them on
 * the target's teeth.mutate copy alone, and exits 1 when that copy fails, as it must. Sessions run one at a time unless
 * `--parallel` says otherwise. Prints one line per scenario and condition, writes each target's
 * results.json under <root>/.reports/<target>/<time>/, and returns the exit code.
 */
export async function pluginCli(argv: string[], out: (s: string) => void = (s) => process.stdout.write(`${s}\n`), err: (s: string) => void = (s) => process.stderr.write(`${s}\n`)): Promise<number> {
  const args = [...argv];
  const opt = (name: string, dflt?: string) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v; };
  const flag = (name: string) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  // Every --scenario is taken with what follows it, so a last one with no id is refused below, not dropped.
  const scenarioIds: string[] = [];
  while (args.includes("--scenario")) scenarioIds.push(opt("--scenario") ?? "");
  const root = opt("--root");
  const plugin = opt("--plugin");
  const samplesArg = opt("--samples");
  const model = opt("--model", process.env.OB_EVAL_MODEL ?? "sonnet") as string;
  const parallelArg = opt("--parallel", "1") as string;
  const noTeeth = flag("--no-teeth");
  const broken = flag("--broken");
  const all = flag("--all");
  if (!root || !plugin) { err("usage: ob-engine eval plugin --root <tests dir> --plugin <plugin dir> <target or skill>... | --all [--scenario <id>]... [--broken] [--samples N] [--model M] [--parallel N] [--no-teeth]"); return 64; }
  if (scenarioIds.some((id) => !id || id.startsWith("--"))) { err("evals: --scenario takes a scenario id"); return 64; }
  for (const [name, v] of [["--samples", samplesArg], ["--parallel", parallelArg]] as const) {
    if (v !== undefined && !/^[1-9]\d*$/.test(v)) { err(`evals: ${name} must be a positive integer, got "${v}"`); return 64; }
  }
  const parallel = Number(parallelArg);
  const known = pluginTargets(root);
  const wanted = all ? known : known.filter((t) => args.includes(t.skill) || args.includes(t.name));
  const unknown = args.filter((a) => !known.some((t) => t.skill === a || t.name === a));
  if (unknown.length || !wanted.length) { err(`evals: no target for ${unknown.join(", ") || "(none given)"}. Known: ${known.map((t) => t.name).join(", ")}`); return 64; }
  const targets: { t: (typeof known)[number]; target: PluginTarget }[] = [];
  for (const t of wanted) targets.push({ t, target: (await import(pathToFileURL(t.file).href)).default as PluginTarget });
  const held = (target: PluginTarget) => target.scenarios.filter((s) => scenarioIds.includes(s.id));
  const missing = scenarioIds.filter((id) => !targets.some(({ target }) => target.scenarios.some((s) => s.id === id)));
  if (missing.length) { err(`evals: no scenario ${missing.join(", ")} in ${targets.map(({ t }) => t.name).join(", ")}`); return 64; }
  const run = scenarioIds.length ? targets.filter(({ target }) => held(target).length) : targets;
  const toothless = broken ? run.filter(({ target }) => !target.teeth) : [];
  if (toothless.length) { err(`evals: --broken: ${toothless.map(({ t }) => t.name).join(", ")} has no teeth.mutate to break the plugin with`); return 64; }
  const bin = claudeBin();
  if (!runnable(bin)) { err(`evals: cannot run claude: ${bin} is not an executable file${bin.includes("/") ? "" : " on the PATH"}. Install Claude Code, or set OB_CLAUDE_BIN to its binary.`); return 64; }
  out(`evals: ${run.length} target(s)${scenarioIds.length ? `, scenarios ${scenarioIds.join(", ")}` : ""}, model ${model}, claude ${bin}, ${parallel} at a time`);
  let failed = 0;
  const hook = join(root, "lib", "answer-questions.mjs");
  for (const { t, target } of run) {
    const report = await runPluginTarget(target, { plugin, bin, model, samples: samplesArg ? Number(samplesArg) : undefined, parallel, noTeeth, broken, scenarios: scenarioIds.length ? scenarioIds : undefined, ...(existsSync(hook) ? { answerHook: resolvePath(hook) } : {}) });
    const dir = join(root, ".reports", t.name, new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), JSON.stringify(report, null, 2));
    for (const [cond, scen] of Object.entries(report.conditions)) for (const [id, r] of Object.entries(scen)) {
      const notes = [r.extended ? `${report.samples} more alone` : "", r.void ? `${r.void} void` : ""].filter(Boolean).join(", ");
      const call = !r.called ? "  <- too few graded samples to call" : r.pass ? "" : `  <- below ${r.need}`;
      out(`  ${cond.padEnd(9)} ${t.name}/${id}: ${r.passes}/${r.samples}${notes ? ` (${notes})` : ""}${call}`);
      if (!r.pass && cond !== "teeth") for (const x of r.results.filter((x) => !x.pass)) out(`      ${x.void ? `void (${x.void}): ` : ""}${x.detail}`);
    }
    out(`${report.verdict}  ${t.name} (${report.teeth})  report: ${join(dir, "results.json")}`);
    if (report.verdict !== "PASS") failed++;
  }
  return failed ? 1 : 0;
}
