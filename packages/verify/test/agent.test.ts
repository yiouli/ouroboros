// The agent runner with a fake agent command, so no model runs: the agent's calls go through the
// run's drivers and are kept in its account, a second judge that disagrees turns the pass into an
// error, a step no driver call backs does too, and a failing answer fails at the step it stopped on.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountChecks, agentStepProblems, bridgeClient, caseDrivers, coreRegistry, judgeWith, runCase, worktreeTarget, type CaseDef, type RunRecord } from "../src/index.js";

const AGENT = [process.execPath, fileURLToPath(new URL("./fake-agent/agent.mjs", import.meta.url))];
const scratch = () => mkdtempSync(join(tmpdir(), "agent-"));
const STEPS: CaseDef["steps"] = [
  { id: "greet", do: { say: "Write the greeting into hello.txt" }, drivers: ["file"] },
  { id: "greeted", expect: { say: "hello.txt holds the greeting for Ada" } },
];
const kase = (over: Partial<CaseDef> = {}): CaseDef => ({ schema: "ouroboros/case@1", id: "greets", title: "The greeting names Ada", component: "x", tier: "interface", mode: "agentic", runner: "agent", steps: STEPS, ...over });
const WRITE = { tool: "file_act", step: "greet", call: { write: "hello.txt", text: "Hello, Ada" } };
const READ = { tool: "file_observe", step: "greeted", call: { path: "hello.txt", contains: "Ada" } };
const ACCOUNTS = { greet: "I wrote the greeting.", greeted: "The file holds Hello, Ada." };

/** One run of the case in a scratch folder whose `fake-agent.json` holds the plan. */
async function run(plan: Record<string, unknown>, c: CaseDef = kase(), o: { command?: string[] | null } = {}) {
  const root = scratch();
  writeFileSync(join(root, "fake-agent.json"), JSON.stringify(plan));
  const out = join(root, "out");
  const command = o.command === null ? undefined : (o.command ?? AGENT);
  const reg = coreRegistry({ agent: { ...(command ? { command } : {}), server: (outDir) => ({ command: "the-bridge", args: [outDir] }) } });
  const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: out, judge: judgeWith(AGENT, { cwd: root, outDir: out }) });
  const read = (name: string) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const judged = () => (existsSync(join(root, "judge-requests.jsonl")) ? readFileSync(join(root, "judge-requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { r, root, out, read, judged };
}
const checks = (r: RunRecord) => r.evidence.find((e) => e.kind === "account")?.checks;

describe("the agent runner", () => {
  it("passes when the agent's calls go through the drivers and the second judge agrees", async () => {
    const { r, root, out, read, judged } = await run({ calls: [WRITE, READ], accounts: ACCOUNTS, judge: "yes" });
    expect(r.verdict, r.summary).toBe("pass");
    expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe("Hello, Ada");
    expect(r.steps).toEqual([
      expect.objectContaining({ id: "greet", role: "action", status: "ok", expected: "Write the greeting into hello.txt", seen: "I wrote the greeting." }),
      expect.objectContaining({ id: "greeted", role: "expectation", status: "ok", seen: "The file holds Hello, Ada." }),
    ]);
    expect(checks(r)).toEqual([{ name: "driver-evidence", ok: true }, { name: "second-judge", ok: true, detail: "the calls back the account" }]);
    const account = JSON.parse(readFileSync(join(out, "account.json"), "utf8"));
    expect(account).toMatchObject({ schema: "ouroboros/account@1", case: "greets", verdict: "pass", judge: { verdict: "yes" } });
    expect(account.steps[0].calls).toEqual([expect.objectContaining({ step: "greet", driver: "file", how: "act", call: WRITE.call, ok: true })]);
    expect(account.steps[1].calls[0]).toMatchObject({ driver: "file", how: "observe", ok: true });
    // The request is the design's: a brief, the steps, the MCP file and the run's folder.
    const request = read("agent-request.json");
    expect(Object.keys(request).sort()).toEqual(["brief", "mcp", "outDir", "steps"]);
    expect(request.steps).toEqual([{ id: "greet", kind: "do", say: "Write the greeting into hello.txt" }, { id: "greeted", kind: "expect", say: "hello.txt holds the greeting for Ada" }]);
    expect(request.brief).toContain("The greeting names Ada");
    // The second judge is the same command with a brief, the account file and no tools.
    expect(judged()).toEqual([{ brief: expect.stringContaining("The greeting names Ada"), files: [join(out, "account.json")], mcp: null, outDir: out }]);
    // The agent's only tools are the listed driver's, and nothing of the bridge is left behind.
    expect(read("answers.json").tools.map((t: { name: string }) => t.name)).toEqual(["file_act", "file_observe"]);
    expect(existsSync(join(out, "drivers-bridge.json"))).toBe(false);
    expect(existsSync(join(out, "agent-mcp.json"))).toBe(false);
  });

  it("gives error when the second judge's verdict differs from the agent's pass", async () => {
    const { r } = await run({ calls: [WRITE, READ], accounts: ACCOUNTS, judge: "no", why: "the file was never read" });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("second-judge");
    expect(checks(r)).toEqual([{ name: "driver-evidence", ok: true }, { name: "second-judge", ok: false, detail: "the agent answered pass and the second judge answered no: the file was never read" }]);
  });

  it("gives error when a step has no evidence from a driver, and asks no judge", async () => {
    const { r, judged } = await run({ calls: [WRITE], accounts: ACCOUNTS, judge: "yes" });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("driver-evidence");
    expect(checks(r)![0]).toMatchObject({ name: "driver-evidence", ok: false, detail: expect.stringContaining("greeted") });
    expect(judged()).toEqual([]);
  });

  it("fails at the step the agent stopped on, with its account as what was seen, and asks no judge", async () => {
    const { r, judged } = await run({ verdict: "fail", calls: [WRITE, { ...READ, call: { path: "hello.txt", contains: "Grace" } }], accounts: { greet: "I wrote it.", greeted: "The file names Ada, not Grace." } });
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("greeted");
    expect(r.steps[1]).toMatchObject({ role: "expectation", status: "failed", seen: "The file names Ada, not Grace." });
    expect(checks(r)![1]).toEqual({ name: "second-judge", ok: true, detail: "the agent answered fail, so no second judge was asked" });
    expect(judged()).toEqual([]);
  });

  it("leaves the steps after a failed one skipped", async () => {
    const { r } = await run({ verdict: "fail", calls: [WRITE], accounts: { greet: "The write was refused." } });
    expect(r.failedStep).toBe("greet");
    expect(r.steps.map((s) => s.status)).toEqual(["failed", "skipped"]);
  });

  it("refuses a call for a step the case does not have or a driver it does not list, and keeps a driver's refusal", async () => {
    const { r, read } = await run({
      calls: [{ ...WRITE, step: "nope" }, { tool: "command_act", step: "greet", call: { argv: ["true"] } }, { tool: "file_act", step: "greet", call: { write: "../outside.txt", text: "x" } }, WRITE, READ],
      accounts: ACCOUNTS,
    });
    const answers = read("answers.json").answers as { text: string; isError: boolean }[];
    expect(answers.map((a) => a.isError)).toEqual([true, true, true, false, false]);
    expect(answers[0]!.text).toContain("the steps are greet, greeted");
    expect(answers[1]!.text).toContain("no tool command_act");
    expect(answers[2]!.text).toContain("only inside the target's root");
    expect(r.verdict, r.summary).toBe("pass");
  });

  it("offers every core driver when the first step lists none", () => {
    expect(caseDrivers(kase({ steps: [{ id: "a", do: { say: "do it" } }] }))).toEqual(["command", "http", "browser", "file", "log"]);
    expect(caseDrivers(kase())).toEqual(["file"]);
    expect(caseDrivers({ runner: "timeline", steps: [{ id: "a", do: { command: { argv: ["true"] } } }, { id: "b", expect: { inbox: {} }, within: "1s" }] })).toEqual(["command", "inbox"]);
  });

  it("gives error when the agent command fails, answers no JSON, or was never given", async () => {
    const failed = await run({ exit: 3 });
    expect(failed.r.verdict).toBe("error");
    expect(failed.r.summary).toMatch(/exited with 3: the fake agent was told to fail/);
    const garbage = await run({ garbage: true });
    expect(garbage.r.verdict).toBe("error");
    expect(garbage.r.summary).toContain("not one JSON object");
    const none = await run({}, kase(), { command: null });
    expect(none.r.verdict).toBe("error");
    expect(none.r.summary).toContain("verification.agent_command");
    const silent = await run({ calls: [WRITE, READ], accounts: { greet: "done" } });
    expect(silent.r.verdict).toBe("error");
    expect(silent.r.summary).toContain("no account of step greeted");
  });

  it("gives error for a driver the run does not hold", async () => {
    const { r } = await run({}, kase({ steps: [{ id: "a", do: { say: "send it" }, drivers: ["inbox"] }] }));
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("no inbox driver");
  });
});

describe("an agent case's steps", () => {
  it("are do or expect with one sentence under say, with the drivers on the first step", () => {
    expect(STEPS!.flatMap((s, i) => agentStepProblems(s, i))).toEqual([]);
    expect(agentStepProblems({ id: "a", do: { command: { argv: ["true"] } } }, 0)).toEqual([{ field: "steps[0].do", what: "one key, say, with a plain sentence under it" }]);
    expect(agentStepProblems({ id: "a", never: { say: "x" }, during: "1s" }, 0).map((p) => p.field)).toEqual(["steps[0].never", "steps[0]"]);
    expect(agentStepProblems({ id: "b", expect: { say: "it holds" }, drivers: ["file"] }, 1)).toEqual([{ field: "steps[1].drivers", what: "the drivers the agent may use go on the first step" }]);
    expect(agentStepProblems({ do: { say: "x" }, drivers: [] }, 0).map((p) => p.field)).toEqual(["steps[0].id", "steps[0].drivers"]);
  });
});

describe("the account check and the bridge", () => {
  it("fails a file that is no account", () => {
    const dir = scratch();
    writeFileSync(join(dir, "account.json"), "[]");
    const got = accountChecks({ dir, entry: { kind: "account", path: "account.json", publish: true, origin: "written" }, steps: [], startedMs: 0, finishedMs: 0 });
    expect(got.map((c) => c.ok)).toEqual([false, false]);
  });

  it("says a run that offers no drivers has none to connect to", async () => {
    await expect(bridgeClient(scratch())).rejects.toThrow(/holds no drivers-bridge.json/);
  });
});
