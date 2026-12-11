// The timeline runner on a fake clock: an expectation polled until it holds or its `within` is up,
// a `never` watched for its `during`, an action whose result a later step reads, and the timeline
// check that holds the run's timeline file to what its steps declared.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coreRegistry, runCase, timelineChecks, TimelineCaseRunner, type CaseDef, type Clock, type Driver, type Observation, type Registry, type RunTarget } from "../src/index.js";

/** A clock whose sleep moves time on at once, so a 60-second wait takes no real time. */
function fakeClock(start = Date.parse("2026-11-25T10:00:00Z")): Clock & { t: number } {
  const c = { t: start, now: () => c.t, sleep: async (ms: number) => { c.t += ms; } };
  return c;
}

/**
 * A driver that reads a counter: its `seen` is the count, and it is ok once the clock is `after`
 * milliseconds past its first look in the step. `bump` as an action adds one and returns the count.
 */
function counter(clock: Clock): Driver & { looks: number } {
  let count = 0;
  let first: number | undefined;
  let step = "";
  const d = {
    name: "counter", looks: 0,
    async act(call: unknown): Promise<Observation> {
      count += Number((call as { bump?: number }).bump ?? 1);
      return { ok: true, seen: `count ${count}`, at: new Date(clock.now()).toISOString(), value: { count } };
    },
    async observe(call: unknown, _t: RunTarget, _o: unknown, ctx: { step?: { id: string } }): Promise<Observation> {
      d.looks++;
      if (ctx.step?.id !== step) { step = ctx.step?.id ?? ""; first = clock.now(); }
      const after = Number((call as { after?: number }).after ?? Infinity);
      return { ok: clock.now() - first! >= after, seen: `count ${count} at ${Math.round((clock.now() - first!) / 1000)} s`, at: new Date(clock.now()).toISOString() };
    },
  };
  return d;
}

const target = (root: string): RunTarget => ({ name: "worktree", kind: "worktree", root, urls: {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }), logs: async () => ({}), stop: async () => {} });
const kase = (steps: CaseDef["steps"], over: Partial<CaseDef> = {}): CaseDef => ({ schema: "ouroboros/case@1", id: "c", title: "t", component: "x", tier: "system", runner: "timeline", steps, ...over });
const scratch = () => mkdtempSync(join(tmpdir(), "timeline-"));

function setUp() {
  const clock = fakeClock();
  const drv = counter(clock);
  const reg: Registry = { runners: new Map([["timeline", new TimelineCaseRunner()]]), drivers: new Map([["counter", drv]]) };
  const root = scratch();
  return { clock, drv, reg, root, run: (c: CaseDef) => runCase(c, target(root), reg, { outDir: join(root, "out"), clock }) };
}

describe("the timeline runner on a fake clock", () => {
  it("passes an expectation seen at 25 s of its 60 s, and records when it held", async () => {
    const { run, root } = setUp();
    const r = await run(kase([{ id: "shows", expect: { counter: { after: 25_000 } }, within: "60s" }]));
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.steps).toEqual([expect.objectContaining({ id: "shows", role: "expectation", status: "ok", tookMs: 25_000, allowedMs: 60_000, seen: "count 0 at 25 s" })]);
    const timeline = r.evidence.find((e) => e.kind === "timeline")!;
    expect(timeline.checks).toEqual([{ name: "observed", ok: true }, { name: "watched", ok: true }, { name: "settings", ok: true }]);
    const file = JSON.parse(readFileSync(join(root, "out", timeline.path), "utf8"));
    expect(file.steps[0].observations.at(-1)).toMatchObject({ ok: true, at: "2026-11-25T10:00:25.000Z" });
  });

  it("fails an expectation never seen at its step, with seen holding the last observation", async () => {
    const { run } = setUp();
    const r = await run(kase([
      { id: "start", do: { counter: { bump: 2 } } },
      { id: "shows", expect: { counter: {} }, within: "60s" },
      { id: "after", expect: { counter: { after: 0 } }, within: "5s" },
    ]));
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("shows");
    expect(r.steps.find((s) => s.id === "shows")).toMatchObject({ role: "expectation", status: "failed", seen: "count 2 at 60 s", allowedMs: 60_000 });
    expect(r.steps.find((s) => s.id === "after")).toMatchObject({ status: "skipped" });
    expect(r.summary).toContain("shows");
  });

  it("fails a never that is seen, at the observation that saw it", async () => {
    const { run } = setUp();
    const r = await run(kase([{ id: "quiet", never: { counter: { after: 10_000 } }, during: "30s" }]));
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("quiet");
    expect(r.steps[0]).toMatchObject({ role: "never", status: "failed", seen: "count 0 at 10 s", tookMs: 10_000 });
  });

  it("passes a never not seen in its whole window, watched to the end", async () => {
    const { run, drv } = setUp();
    const r = await run(kase([{ id: "quiet", never: { counter: {} }, during: "30s" }]));
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.steps[0]).toMatchObject({ role: "never", status: "ok", tookMs: 30_000, allowedMs: 30_000 });
    expect(drv.looks).toBe(31);
  });

  it("saves a value of an action's result, which a later step's call reads", async () => {
    const { clock, reg, root } = setUp();
    const seen: unknown[] = [];
    reg.drivers.set("echo", { name: "echo", act: async () => { throw new Error("no action"); }, observe: async (call) => { seen.push(call); return { ok: true, seen: "ok", at: new Date(clock.now()).toISOString() }; } });
    const r = await runCase(kase([
      { id: "start", do: { counter: { bump: 3 } }, save: { n: "$.count" } },
      { id: "reads", expect: { echo: { path: "/items/{n}" } }, within: "1s" },
    ]), target(root), reg, { outDir: join(root, "out"), clock });
    expect(r.verdict, r.summary).toBe("pass");
    expect(seen).toEqual([{ path: "/items/3" }]);
  });

  it("gives error for a step that names no driver the registry holds, and for a step with two kinds", async () => {
    const { run } = setUp();
    const none = await run(kase([{ id: "x", expect: { sms: { to: "1" } }, within: "1s" }]));
    expect(none.verdict).toBe("error");
    expect(none.summary).toContain("no sms driver");
    const two = await run(kase([{ id: "x", do: { counter: {} }, expect: { counter: {} }, within: "1s" }]));
    expect(two.verdict).toBe("error");
    expect(two.summary).toContain("exactly one of do, expect and never");
  });

  it("is in the core registry with the core drivers", () => {
    const reg = coreRegistry();
    expect(reg.runners.has("timeline")).toBe(true);
    expect([...reg.drivers.keys()].sort()).toEqual(["browser", "command", "file", "http", "log"]);
  });
});

describe("the timeline check", () => {
  const steps = [
    { id: "shows", role: "expectation" as const, status: "ok" as const },
    { id: "quiet", role: "never" as const, status: "ok" as const },
  ];
  const at = (s: number) => new Date(Date.parse("2026-11-25T10:00:00Z") + s * 1000).toISOString();
  const check = (doc: unknown, settings: Record<string, string | number | boolean> = {}) => {
    const dir = scratch();
    writeFileSync(join(dir, "timeline.json"), JSON.stringify(doc));
    return timelineChecks({ dir, entry: { kind: "timeline", path: "timeline.json", publish: true, origin: "written" }, steps, startedMs: 0, finishedMs: 0, settings });
  };
  const good = {
    settings: { REGION: "CA" },
    steps: [
      { id: "shows", role: "expectation", startedAt: at(0), allowedMs: 60_000, observations: [{ ok: false, at: at(0) }, { ok: true, at: at(25) }] },
      { id: "quiet", role: "never", startedAt: at(25), allowedMs: 30_000, observations: [{ ok: false, at: at(25) }, { ok: false, at: at(55) }] },
    ],
  };

  it("passes a file whose expectation held inside its within and whose never was watched to its end", () => {
    expect(check(good, { REGION: "CA" })).toEqual([{ name: "observed", ok: true }, { name: "watched", ok: true }, { name: "settings", ok: true }]);
  });
  it("fails observed when the expectation's only passing observation falls outside its within", () => {
    const doc = structuredClone(good);
    doc.steps[0]!.observations = [{ ok: true, at: at(61) }];
    expect(check(doc, { REGION: "CA" })[0]).toMatchObject({ name: "observed", ok: false, detail: expect.stringContaining("shows") });
  });
  it("fails watched when the never's window ended early", () => {
    const doc = structuredClone(good);
    doc.steps[1]!.observations = [{ ok: false, at: at(25) }, { ok: false, at: at(40) }];
    expect(check(doc, { REGION: "CA" })[1]).toMatchObject({ name: "watched", ok: false, detail: expect.stringContaining("quiet") });
  });
  it("fails settings when a setting the case changed is missing from the file", () => {
    expect(check(good, { REGION: "CA", TAX: "on" })[2]).toMatchObject({ name: "settings", ok: false, detail: expect.stringContaining("TAX") });
  });
});
