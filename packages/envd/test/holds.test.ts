import { describe, expect, it } from "vitest";
import type { JobPayloads } from "../src/protocol/jobs.js";
import { harness, jobError, WT } from "./fakes.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const alice = { principal: "user:alice", envs: "own" as const, verbs: "agent" as const };

/** The payload of the newest job of a kind, by env. */
function lastPayload<K extends keyof JobPayloads>(h: ReturnType<typeof harness>, envId: string, kind: K): JobPayloads[K] {
  const row = h.store.db.prepare("SELECT payload_json FROM jobs WHERE env_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1").get(envId, kind) as { payload_json: string };
  return JSON.parse(row.payload_json) as JobPayloads[K];
}

function scans(h: ReturnType<typeof harness>): JobPayloads["reap_scan"][] {
  return (h.store.db.prepare("SELECT payload_json FROM jobs WHERE kind = 'reap_scan' ORDER BY rowid").all() as { payload_json: string }[]).map((r) => JSON.parse(r.payload_json));
}

describe("an environment's hold (design §12.5)", () => {
  it("launches a new env held 2 hours past now, with pixie:hold naming the hold in seconds (HOLD-1)", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    const host = lastPayload(h, st.id, "provision").host;
    expect(host.holdMs).toBe(2 * HOUR);
    expect(host.tags["pixie:hold"]).toBe("7200");
    expect(st.hold).toEqual({ ms: 2 * HOUR, until: h.clock.now() + 2 * HOUR, renewing: true });
    // No hold is kept as null, as in a store migrated from before holds, and null means the 2-hour default.
    expect(h.store.getEnv(st.id)!.hold_ms).toBeNull();
    await h.executor.drain();
    h.clock.advance(HOUR);
    await h.controller.scheduleReap();
    expect(scans(h).at(-1)!.holds!.envs).toEqual([{ envId: st.id, remainingMs: 2 * HOUR, holdMs: 2 * HOUR }]);
    await h.executor.drain();
    expect(h.runtime.cloud.get(`host-${st.id}`)!.tags).toMatchObject({ "pixie:hold": "7200", "pixie:expires": new Date(h.clock.now() + 2 * HOUR).toISOString() });
    expect((await h.controller.status(st.id)).hold).toEqual({ ms: 2 * HOUR, until: h.clock.now() + 2 * HOUR, renewing: true });
  });

  it("holds a new env no longer than projects.<p>.lifecycle.max_hold, as a plan's hold_hours sets it (#555 6.1)", async () => {
    // A Free plan holds an environment one hour: the 2-hour default is cut to it, at launch and in every reap scan.
    const h = harness({ remote: true, project: { lifecycle: { maxIdleTtlMs: 4 * HOUR, maxTtlMs: 72 * HOUR, allowOnMaxSleep: false, maxHoldMs: HOUR } } });
    const st = await h.local.up("user:alice", { worktree: WT });
    const host = lastPayload(h, st.id, "provision").host;
    expect(host.holdMs).toBe(HOUR);
    expect(host.tags["pixie:hold"]).toBe("3600");
    expect(st.hold).toEqual({ ms: HOUR, until: h.clock.now() + HOUR, renewing: true });
    await h.executor.drain();
    await h.controller.scheduleReap();
    expect(scans(h).at(-1)!.holds!.envs).toEqual([{ envId: st.id, remainingMs: HOUR, holdMs: HOUR }]);
  });

  it("holds a provision that waited behind max_active_envs from its launch, not from when it was queued (HOLD-1)", async () => {
    const h = harness({ remote: true, limits: { maxActiveEnvs: 1 } });
    const first = await h.local.up("user:alice", { worktree: WT, name: "first" });
    await h.executor.drain();
    const second = await h.local.up("user:alice", { worktree: WT, name: "second" });
    await h.executor.drain();
    expect(h.store.activeJob(second.id)).toMatchObject({ kind: "provision", state: "queued" });
    h.clock.advance(10 * 60_000);
    await h.controller.down(first.id);
    await h.executor.drain();
    const job = h.store.activeJob(second.id)!;
    h.clock.advance(Math.max(0, job.not_before! - h.clock.now()));
    // Renewals fail from here, so what env_status reports is the hold the launch started, not a renewal's.
    h.runtime.fail.renew = () => new Error("UnauthorizedOperation: ec2:CreateTags");
    await h.controller.tick();
    await h.executor.drain();
    const launchedAt = h.clock.now();
    expect(await h.controller.status(second.id)).toMatchObject({ phase: "ready", hold: { ms: 2 * HOUR, until: launchedAt + 2 * HOUR } });
    // What the host writes as pixie:expires is its own launch time plus this, never a time fixed at enqueue.
    expect(lastPayload(h, second.id, "provision").host).toMatchObject({ holdMs: 2 * HOUR });
    expect(lastPayload(h, second.id, "provision").host).not.toHaveProperty("holdUntil");
  });

  it("takes env_up's hold, keeps it in envs.hold_ms, and a later env_up that names one changes it (HOLD-2)", async () => {
    const h = harness({ remote: true });
    const st = (await h.api.handle(alice, "env.up", { worktree: WT, hold: "3d" })) as { id: string };
    expect(lastPayload(h, st.id, "provision").host.holdMs).toBe(3 * DAY);
    expect(lastPayload(h, st.id, "provision").host.tags["pixie:hold"]).toBe(String(3 * 86_400));
    expect(h.store.getEnv(st.id)!.hold_ms).toBe(3 * DAY);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    // Unchanged code returns at once, and still takes the new hold.
    const again = (await h.api.handle(alice, "env.up", { worktree: WT, hold: "1d" })) as { hold: { ms: number } };
    expect(again.hold.ms).toBe(DAY);
    expect(h.store.getEnv(st.id)!.hold_ms).toBe(DAY);
    // Naming none keeps the one it has.
    await h.api.handle(alice, "env.up", { worktree: WT });
    expect(h.store.getEnv(st.id)!.hold_ms).toBe(DAY);
    // The next reap scan writes the new hold's length as pixie:hold, and its expiry from it.
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get(`host-${st.id}`)!.tags).toMatchObject({ "pixie:hold": String(86_400), "pixie:expires": new Date(h.clock.now() + DAY).toISOString() });
  });

  it("refuses a hold above projects.<p>.lifecycle.max_hold as policy, and one that isn't a duration (HOLD-3)", async () => {
    const h = harness({ remote: true, project: { lifecycle: { maxIdleTtlMs: 4 * HOUR, maxTtlMs: 72 * HOUR, allowOnMaxSleep: false, maxHoldMs: 7 * DAY } } });
    await expect(h.api.handle(alice, "env.up", { worktree: WT, hold: "8d" })).rejects.toMatchObject({
      code: "invalid", message: "policy: a hold of 8d is longer than projects.shop.lifecycle.max_hold (7d)",
    });
    await expect(h.api.handle(alice, "env.up", { worktree: WT, hold: "soon" })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/hold must be a duration/) });
    expect(h.store.listEnvs()).toEqual([]);
    expect(((await h.api.handle(alice, "env.up", { worktree: WT, hold: "7d" })) as { hold: { ms: number } }).hold.ms).toBe(7 * DAY);
  });

  it("renews in every reap scan: the scan's time plus each env's hold, and the builder's abandon_days (HOLD-4, HOLD-5)", async () => {
    const h = harness({ remote: true, builders: { "us-west-2": { holdMs: 14 * DAY } } });
    const st = (await h.api.handle(alice, "env.up", { worktree: WT, hold: "6h" })) as { id: string };
    await h.executor.drain();
    h.clock.advance(5 * HOUR);
    // AWS's clock runs 10 minutes ahead of this machine's; the hold is written from AWS's.
    h.runtime.awsNow = h.clock.now() + 10 * 60_000;
    await h.controller.scheduleReap();
    expect(scans(h).at(-1)!.holds).toEqual({ envs: [{ envId: st.id, remainingMs: 6 * HOUR, holdMs: 6 * HOUR }], builderRemainingMs: 14 * DAY, builderHoldMs: 14 * DAY });
    await h.executor.drain();
    const until = h.runtime.awsNow + 6 * HOUR;
    expect(h.runtime.cloud.get(`host-${st.id}`)!.tags["pixie:expires"]).toBe(new Date(until).toISOString());
    expect((await h.controller.status(st.id)).hold).toEqual({ ms: 6 * HOUR, until, renewing: true });
  });

  it("hosted, renews each hold from its owner machine's last check-in, and the builder's from the account executor's (HOLD-10)", async () => {
    const seen = { machine: null as number | null, executor: null as number | null };
    const h = harness({ remote: true, builders: { "us-west-2": { holdMs: 14 * DAY } },
      hosted: { checkIns: { env: async () => seen.machine, builder: async () => seen.executor } } });
    const st = (await h.api.handle(alice, "env.up", { worktree: WT, hold: "6h" })) as { id: string };
    await h.executor.drain();
    seen.machine = h.clock.now();
    seen.executor = h.clock.now() - DAY;
    h.clock.advance(4 * HOUR);
    await h.controller.scheduleReap();
    expect(scans(h).at(-1)!.holds).toMatchObject({ envs: [{ envId: st.id, remainingMs: 2 * HOUR, holdMs: 6 * HOUR }], builderRemainingMs: 14 * DAY - DAY - 4 * HOUR });
    await h.executor.drain();
    // A machine that never checked in holds nothing past now; a hold that ran out stays at none, never negative.
    seen.machine = null;
    seen.executor = h.clock.now() - 15 * DAY;
    h.clock.advance(HOUR);
    await h.controller.scheduleReap();
    expect(scans(h).at(-1)!.holds).toMatchObject({ envs: [{ envId: st.id, remainingMs: 0 }], builderRemainingMs: 0 });
  });

  it("leaves the old expiry when renewing fails, and says when the hold runs out (HOLD-6)", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.controller.scheduleReap();
    await h.executor.drain();
    const renewed = (await h.controller.status(st.id)).hold.until;
    h.clock.advance(30 * 60_000);
    h.runtime.fail.renew = () => new Error("UnauthorizedOperation: ec2:CreateTags");
    await h.controller.scheduleReap();
    await h.executor.drain();
    const s = await h.controller.status(st.id);
    expect(s.hold).toEqual({ ms: 2 * HOUR, until: renewed, renewing: false });
    expect(s.needsHuman).toMatch(new RegExp(`renewing this environment's hold is failing; it runs out at ${new Date(renewed).toISOString()}`));
    // The next renewal that works clears it.
    delete h.runtime.fail.renew;
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).hold.renewing).toBe(true);
    expect((await h.controller.status(st.id)).needsHuman).toBeUndefined();
  });

  it("counts a reap scan that fails outright, such as on expired credentials, as a renewal that failed (HOLD-6)", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    h.runtime.fail.managed = () => jobError("credentials", "the SSO session has expired", { retryable: false });
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).hold.renewing).toBe(false);
  });

  it("reports the hold in env_status, and holds a local env for as long as envd runs (HOLD-7)", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    h.clock.advance(5 * HOUR);
    expect((await h.controller.status(st.id)).hold).toEqual({ ms: 2 * HOUR, until: h.clock.now() + 2 * HOUR, renewing: true });
  });
});
