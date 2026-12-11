/**
 * The account sweeper as envd sees it (design §12.5): /pixie/sweeper/last-run read in every reap scan, a
 * sweeper that hasn't succeeded within an hour reported by env_status (SWP-10), and the
 * refusal in a region without one (SWP-11; the EC2 host's and the builder's in ec2.test.ts and builder-vm.test.ts).
 */
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseLastRun, requireSweeper, SsmSweeperProbe } from "../src/runtime/ec2/sweeper-state.js";
import { harness, WT } from "./fakes.js";

const HOUR = 3_600_000;
const fail = (name: string) => Object.assign(new Error(name), { name });

describe("reading /pixie/sweeper/last-run (SWP-10)", () => {
  it("is missing with no sweeper, installed with no run yet, and a run's time after it", async () => {
    const asked: unknown[] = [];
    const answers: (() => unknown)[] = [
      () => { throw fail("ParameterNotFound"); },
      () => ({ Parameter: { Value: '{"installed":true}' } }),
      () => ({ Parameter: { Value: '{"at":"2026-10-29T11:45:00.000Z","mode":"report"}' } }),
    ];
    const probe = new SsmSweeperProbe((region) => ({ send: async (c: any) => { asked.push([region, c.constructor.name, c.input.Name]); return answers.shift()!(); } }));
    expect(await probe.lastRun("us-east-2")).toEqual({ found: false, lastRunAt: null });
    expect(await probe.lastRun("us-east-2")).toEqual({ found: true, lastRunAt: null });
    expect(await probe.lastRun("us-east-2")).toEqual({ found: true, lastRunAt: Date.UTC(2026, 9, 29, 11, 45) });
    expect(asked[0]).toEqual(["us-east-2", "GetParameterCommand", "/pixie/sweeper/last-run"]);
    expect(parseLastRun("not json")).toEqual({ found: true, lastRunAt: null });
  });

  it("ACX-18: the account executor reads its own stack's sweeper parameter, and refuses a region where it's missing", async () => {
    const asked: string[] = [];
    const probe = new SsmSweeperProbe(() => ({ send: async (c: any) => { asked.push(c.input.Name); throw fail("ParameterNotFound"); } }), "/pixie/sweeper/ex-1a2b3c4d/last-run");
    await expect(requireSweeper({ probe, skipRegions: [] }, "us-west-2", "provision")).rejects.toMatchObject({ error: { code: "policy" } });
    expect(asked).toEqual(["/pixie/sweeper/ex-1a2b3c4d/last-run"]);
  });

  it("refuses as policy when the executor's role may not read the parameter, rather than treating the sweeper as there", async () => {
    const g = { skipRegions: [], probe: { lastRun: async () => { throw fail("AccessDeniedException"); } } };
    await expect(requireSweeper(g, "us-east-2", "provision")).rejects.toMatchObject({ error: { code: "policy", needsHuman: expect.stringMatching(/service's support/) } });
  });
});

describe("sweeper.skip_regions", () => {
  it("parses a list of regions, empty by default", () => {
    expect(parseConfig("sweeper: { skip_regions: [ap-south-1] }\n").sweeper.skipRegions).toEqual(["ap-south-1"]);
    expect(parseConfig("").sweeper.skipRegions).toEqual([]);
    expect(() => parseConfig("sweeper: { skip_regions: us-east-2 }\n")).toThrow(/sweeper\.skip_regions/);
  });
});

describe("env_status reports the region's sweeper (SWP-10)", () => {
  it("reads the sweeper in every reap scan, and names a sweeper missing or not run within the hour in needsHuman until one succeeds", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    // Before any scan has read it, env_status says nothing about it.
    expect((await h.controller.status(st.id)).sweeper).toBeUndefined();

    h.runtime.sweeperState = { found: false, lastRunAt: null };
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.calls.filter((c) => c.method === "sweeper").map((c) => c.args[0])).toEqual([expect.objectContaining({ region: "us-west-2" })]);
    let s = await h.controller.status(st.id);
    expect(s.sweeper).toEqual({ region: "us-west-2", lastRunAt: null, ok: false });
    expect(s.needsHuman).toMatch(/the account has no sweeper in us-west-2.*service's support/);

    const ran = h.clock.now() - 2 * HOUR;
    h.runtime.sweeperState = { found: true, lastRunAt: ran };
    await h.controller.scheduleReap();
    await h.executor.drain();
    s = await h.controller.status(st.id);
    expect(s.sweeper).toEqual({ region: "us-west-2", lastRunAt: ran, ok: false });
    expect(s.needsHuman).toMatch(new RegExp(`the account sweeper in us-west-2 hasn't succeeded since ${new Date(ran).toISOString()}`));

    h.runtime.sweeperState = { found: true, lastRunAt: h.clock.now() - 5 * 60_000 };
    await h.controller.scheduleReap();
    await h.executor.drain();
    s = await h.controller.status(st.id);
    expect(s.sweeper).toMatchObject({ ok: true });
    expect(s.needsHuman).toBeUndefined();
  });
});
