/**
 * The `agent` runner (catalog-reference.md, "steps for agent"; docs/ouroboros/implementation.md,
 * section 12.5): an agent carries out the case's steps, each a plain sentence under `say`, and its
 * only tools are the drivers the case lists.
 *
 * The run core starts no particular agent. The runner runs the command line it was given, the
 * profile's `verification.agent_command`, with `{ brief, steps, mcp: <file>, outDir }` on standard
 * input, and reads `{ verdict: "pass" | "fail", steps: [{ id, account }] }` from standard output.
 * The `mcp` file configures one MCP server, which reaches the drivers through the run's driver
 * bridge (driver-bridge.ts), so each action and observation goes through a driver, against the
 * run's own target, and is kept with what the driver saw.
 *
 * The agent stops at the first step that does not hold, so a failing run fails at the last step it
 * gave an account for. The run's evidence is `account.json`: each step, the agent's account of it,
 * and every driver call made for it. When the agent answers `pass` and every step has a driver
 * call, a second judge reads that file: the same command, given a judge's brief and no tools. The
 * account check (evidence-checks.ts) fails a step with no driver call and a second judge that
 * disagrees, either of which turns the pass into an `error`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseDef } from "../case.js";
import { caseDrivers } from "../case.js";
import { askAgent } from "../agent-command.js";
import { DriverBridge, type DriverCall } from "../driver-bridge.js";
import type { CaseRunner, Driver, RunContext, RunEvidence, RunnerResult, RunTarget, StepRecord } from "../run.js";

export const ACCOUNT_SCHEMA = "ouroboros/account@1";
export const ACCOUNT_FILE = "account.json";
/** The file in a run's folder that configures the agent's one MCP server. */
export const AGENT_MCP_FILE = "agent-mcp.json";
/** The name the agent's MCP server is configured under. */
export const DRIVERS_SERVER = "drivers";

/** The MCP server an agent reaches a run's drivers through, as an MCP configuration names one. */
export interface DriversServer { command: string; args: string[]; env?: Record<string, string> }
export interface AgentRunnerOptions {
  /** The command line of `verification.agent_command`. */
  command?: string[];
  /** The MCP server that offers the drivers of the run whose folder this is. */
  server?: (outDir: string) => DriversServer;
  /** The environment the agent command runs with; default the process's own. */
  env?: NodeJS.ProcessEnv;
}

export interface AccountStep { id: string; role: "action" | "expectation"; say: string; status: StepRecord["status"]; account?: string; calls: DriverCall[] }
export interface AccountFile {
  schema: typeof ACCOUNT_SCHEMA;
  case: string;
  title: string;
  /** The agent's own verdict. */
  verdict: "pass" | "fail";
  steps: AccountStep[];
  /** The second judge's answer, or why none was asked. */
  judge?: { verdict: "yes" | "no"; why: string } | { skipped: string };
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const KINDS = ["do", "expect"] as const;
const ROLE = { do: "action", expect: "expectation" } as const;

/** What is wrong with one step of an agent case, as `{ field, what }`; none for a good step. The catalog's check reads the same list. */
export function agentStepProblems(step: unknown, i: number): { field: string; what: string }[] {
  const at = `steps[${i}]`;
  if (!isMap(step)) return [{ field: at, what: "a map with an id and one of do and expect" }];
  const out: { field: string; what: string }[] = [];
  if (typeof step.id !== "string" || !step.id) out.push({ field: `${at}.id`, what: "required" });
  if (step.never !== undefined) out.push({ field: `${at}.never`, what: "an agent case's step is do or expect" });
  const kinds = KINDS.filter((k) => step[k] !== undefined);
  if (kinds.length !== 1) out.push({ field: at, what: "exactly one of do and expect" });
  else {
    const call = step[kinds[0]!];
    if (!isMap(call) || Object.keys(call).length !== 1 || typeof call.say !== "string" || !call.say.trim()) out.push({ field: `${at}.${kinds[0]}`, what: "one key, say, with a plain sentence under it" });
  }
  if (step.drivers !== undefined) {
    if (i !== 0) out.push({ field: `${at}.drivers`, what: "the drivers the agent may use go on the first step" });
    else if (!Array.isArray(step.drivers) || !step.drivers.length || step.drivers.some((d) => typeof d !== "string" || !d)) out.push({ field: `${at}.drivers`, what: "a list of at least one driver's name" });
  }
  return out;
}

const short = (text: string, max = 200) => (text.length > max ? `${text.slice(0, max)}...` : text);

/** The brief the agent reads: the claim, its tools, how to answer, and the steps. */
function briefOf(c: CaseDef, steps: { id: string; kind: "do" | "expect"; say: string }[], drivers: string[], t: RunTarget): string {
  const routes = Object.entries(t.urls).map(([k, v]) => `${k} is ${v}`);
  return [
    `You are checking one claim about a product: ${JSON.stringify(c.title)}.`,
    `Carry out the steps below, in order. Your only tools are the drivers ${drivers.join(", ")}. Every action and every observation goes through a driver's tool, and each tool call names the step it serves in "step".`,
    "A do step is something to do. An expect step is something that must be true: observe it through a driver before you say that it holds.",
    "Stop at the first step that does not hold, and give no account for the steps after it.",
    ...(routes.length ? [`The target's routes: ${routes.join("; ")}.`] : []),
    'Answer with one JSON object and nothing else: { "verdict": "pass" or "fail", "steps": [{ "id": "<the step\'s id>", "account": "<what you did, and what the drivers showed>" }] }. The verdict is "pass" only when every step held.',
    "The steps:",
    ...steps.map((s, i) => `${i + 1}. ${s.id} (${s.kind}): ${s.say}`),
  ].join("\n");
}

/** The brief the second judge reads, beside the account file. */
function judgeBrief(c: CaseDef): string {
  return [
    `A case claims: ${JSON.stringify(c.title)}.`,
    `An agent carried out its steps and answered that every one held. The file ${ACCOUNT_FILE} holds each step, the agent's account of it, and every call it made through a driver, with what the driver saw.`,
    "Answer yes only when the driver calls themselves show that every do step was done and every expect step is true. An account the calls do not back counts for nothing.",
  ].join("\n");
}

export class AgentCaseRunner implements CaseRunner {
  readonly name = "agent";
  readonly modes = ["agentic" as const];

  constructor(readonly options: AgentRunnerOptions = {}) {}

  async run(c: CaseDef, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<RunnerResult> {
    const defs = Array.isArray(c.steps) ? c.steps : [];
    if (!defs.length) return { verdict: "error", steps: [], summary: "the agent case names no steps" };
    const problem = defs.flatMap((s, i) => agentStepProblems(s, i))[0];
    if (problem) return { verdict: "error", steps: [], summary: `${problem.field}: ${problem.what}` };
    const { command, server } = this.options;
    if (!command?.length) return { verdict: "error", steps: [], summary: "no agent command was given to this run: verification.agent_command names the command an agent case starts" };
    if (!server) return { verdict: "error", steps: [], summary: "no MCP server was given to this run for the agent to reach its drivers through" };
    const said = defs.map((s) => { const kind = s.do !== undefined ? ("do" as const) : ("expect" as const); return { id: s.id, kind, say: String((s[kind] as { say: string }).say) }; });
    const steps: StepRecord[] = said.map((s) => ({ id: s.id, role: ROLE[s.kind], status: "skipped", expected: s.say }));
    const names = caseDrivers(c);
    const drivers = new Map<string, Driver>();
    for (const name of names) {
      const d = ctx.drivers.get(name);
      if (!d) return { verdict: "error", steps, summary: `the case lists no ${name} driver the run holds: list its extension in verification.extensions` };
      drivers.set(name, d);
    }

    const bridge = new DriverBridge({ drivers, steps: said.map((s) => s.id), target: t, out, ctx });
    const mcp = join(out.dir, AGENT_MCP_FILE);
    let answer: Record<string, unknown>;
    try {
      await bridge.listen();
      mkdirSync(out.dir, { recursive: true });
      writeFileSync(mcp, `${JSON.stringify({ mcpServers: { [DRIVERS_SERVER]: server(out.dir) } }, null, 2)}\n`, { mode: 0o600 });
      answer = await askAgent(command, { brief: briefOf(c, said, names, t), steps: said, mcp, outDir: out.dir }, { cwd: t.root, signal: ctx.signal, ...(this.options.env ? { env: this.options.env } : {}) });
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      return { verdict: "error", steps, summary: (e as Error).message };
    } finally {
      await bridge.close().catch(() => {});
      rmSync(mcp, { force: true });
      for (const d of drivers.values()) await d.finish?.(out).catch(() => {});
    }

    const callsOf = (id: string) => bridge.calls.filter((x) => x.step === id);
    const accounts = new Map<string, string>();
    for (const s of Array.isArray(answer.steps) ? answer.steps : []) if (isMap(s) && typeof s.id === "string" && typeof s.account === "string" && s.account.trim()) accounts.set(s.id, s.account.trim());
    for (const rec of steps) {
      const calls = callsOf(rec.id);
      const account = accounts.get(rec.id);
      if (account) rec.seen = account;
      if (calls.length) Object.assign(rec, { at: calls[0]!.at, tookMs: Math.max(0, Date.parse(calls.at(-1)!.at) - Date.parse(calls[0]!.at)) });
    }
    const file = (verdict: "pass" | "fail", judge?: AccountFile["judge"]): AccountFile => ({
      schema: ACCOUNT_SCHEMA, case: c.id, title: c.title, verdict,
      steps: said.map((s, i) => ({ id: s.id, role: ROLE[s.kind], say: s.say, status: steps[i]!.status, ...(accounts.has(s.id) ? { account: accounts.get(s.id)! } : {}), calls: callsOf(s.id) })),
      ...(judge ? { judge } : {}),
    });
    const write = (doc: AccountFile) => out.write("account", ACCOUNT_FILE, `${JSON.stringify(doc, null, 2)}\n`);

    if (answer.verdict !== "pass" && answer.verdict !== "fail") return { verdict: "error", steps, summary: `the agent answered with a verdict that is neither pass nor fail: ${short(JSON.stringify(answer.verdict) ?? "none")}` };
    if (answer.verdict === "fail") {
      // The agent stops at the step that did not hold, so that is the last one it gave an account for.
      const failed = Math.max(0, steps.findLastIndex((s) => accounts.has(s.id)));
      steps.forEach((s, i) => { s.status = i < failed ? "ok" : i === failed ? "failed" : "skipped"; });
      write(file("fail"));
      const at = steps[failed]!;
      return { verdict: "fail", failedStep: at.id, steps, summary: `Fails at ${at.id}: ${short(at.seen ?? "the agent gave no account of it")}` };
    }
    const silent = steps.find((s) => !accounts.has(s.id));
    if (silent) return { verdict: "error", failedStep: silent.id, steps, summary: `the agent answered pass and gave no account of step ${silent.id}` };
    for (const s of steps) s.status = "ok";
    const bare = steps.filter((s) => !callsOf(s.id).length).map((s) => s.id);
    if (bare.length) {
      write(file("pass", { skipped: `no driver call was made for ${bare.join(", ")}, so there is nothing for a second judge to read` }));
      return { verdict: "pass", steps, summary: `The agent answered pass, with no driver call for ${bare.join(", ")}` };
    }
    write(file("pass"));
    let judge: { verdict: "yes" | "no"; why: string };
    try { judge = await ctx.judge(judgeBrief(c), [join(out.dir, ACCOUNT_FILE)]); } catch (e) {
      if (ctx.signal.aborted) throw e;
      judge = { verdict: "no", why: `the second judge failed: ${(e as Error).message}` };
    }
    write(file("pass", judge));
    return { verdict: "pass", steps, summary: `Passes: the agent's account of ${steps.length} step${steps.length === 1 ? "" : "s"}, backed by ${bridge.calls.length} driver call${bridge.calls.length === 1 ? "" : "s"}` };
  }
}
