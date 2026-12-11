/**
 * An env the account sweeper removed (design §12.5, Restore): the next reap scan finds its VM gone and its
 * snapshot there and records it sleeping on it, env_status says until when it is restorable, and env_up wakes
 * it as a new VM made from the snapshot, then as a warm wake; with no snapshot it is destroyed.
 */
import { describe, expect, it } from "vitest";
import type { JobPayloads } from "../src/protocol/jobs.js";
import type { HostSpec } from "../src/protocol/types.js";
import { harness, jobKinds, WT } from "./fakes.js";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

async function swept(snapshots: { id: string; state: string; tags: Record<string, string> }[] | null) {
  const h = harness({ remote: true });
  const st = await h.local.up("user:alice", { worktree: WT });
  await h.executor.drain();
  const vm = h.store.getEnv(st.id)!.handle!.id;
  // The sweeper stopped the VM, snapshotted its disk and terminated it.
  h.runtime.cloud.get(vm)!.state = "terminated";
  h.runtime.snapshotList = snapshots?.map((s) => ({ ...s, tags: { "pixie:managed": "true", "pixie:env": st.id, ...s.tags } })) ?? null;
  await h.controller.scheduleReap();
  await h.executor.drain();
  return { h, st, vm };
}

describe("an env the sweeper removed (RST-1, RST-3)", () => {
  it("sleeps on its completed snapshot, with restorableUntil the snapshot's hold, and doesn't wake by itself", async () => {
    const until = Date.UTC(2026, 10, 2, 12);
    const { h, st } = await swept([{ id: "snap-1", state: "completed", tags: { "pixie:expires": iso(until) } }]);
    const s = await h.controller.status(st.id);
    expect(s.phase).toBe("sleeping");
    expect(s.restorableUntil).toBe(until);
    expect(h.store.getEnv(st.id)!.handle).toMatchObject({ snapshotId: "snap-1", restorableUntil: until });
    expect(h.store.db.prepare("SELECT action FROM audit WHERE env_id = ? AND action = 'swept'").all(st.id)).toHaveLength(1);
    h.clock.advance(60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
  });

  it("is destroyed when neither its VM nor a snapshot of it is left", async () => {
    const { h, st } = await swept([]);
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
  });

  it("is left as it is while its snapshot is pending, or when the scan couldn't list snapshots", async () => {
    const pending = await swept([{ id: "snap-1", state: "pending", tags: {} }]);
    expect((await pending.h.controller.status(pending.st.id)).phase).toBe("ready");
    const none = await swept(null);
    expect((await none.h.controller.status(none.st.id)).phase).toBe("ready");
  });
});

describe("waking it (RST-2)", () => {
  it("makes a new VM from the snapshot with the env's hold, drops the snapshot from the handle, and carries on as a warm wake", async () => {
    const { h, st } = await swept([{ id: "snap-1", state: "completed", tags: { "pixie:expires": iso(Date.now() + 3 * DAY) } }]);
    const before = jobKinds(h.store, st.id).length;
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const wake = (h.store.db.prepare("SELECT payload_json FROM jobs WHERE env_id = ? AND kind = 'wake' ORDER BY rowid DESC LIMIT 1").get(st.id) as { payload_json: string });
    const p = JSON.parse(wake.payload_json) as JobPayloads["wake"];
    expect(p.restore).toMatchObject({ envId: st.id, restoreFrom: "snap-1", holdMs: 2 * 3_600_000, tags: { "pixie:env": st.id, "pixie:managed": "true" } });
    const ensured = h.runtime.calls.filter((c) => c.method === "ensureHost").map((c) => c.args[0] as HostSpec);
    expect(ensured.at(-1)!.restoreFrom).toBe("snap-1");
    // Then as any warm wake: start and seed, with no provision, sync or build.
    expect(jobKinds(h.store, st.id).slice(before)).toEqual(["wake", "start", "seed"]);
    const start = h.store.db.prepare("SELECT payload_json FROM jobs WHERE env_id = ? AND kind = 'start' ORDER BY rowid DESC LIMIT 1").get(st.id) as { payload_json: string };
    expect((JSON.parse(start.payload_json) as JobPayloads["start"]).warm).toBe(true);
    const s = await h.controller.status(st.id);
    expect(s.phase).toBe("ready");
    expect(s.restorableUntil).toBeUndefined();
    expect(h.store.getEnv(st.id)!.handle!.snapshotId).toBeUndefined();
  });
});
