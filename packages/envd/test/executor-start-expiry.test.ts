import { describe, expect, it } from "vitest";
import { requireExpiry } from "../src/agent/steps/common.js";
import type { StepEnv } from "../src/agent/executor.js";
import { harness, jobKinds, WT } from "./fakes.js";

const MIN = 60_000;
const tick = () => new Promise((r) => setTimeout(r, 30));

/** An env whose start step is held in runtime.up, on a host with a self-stop timer (docs/hosted-envd-service/fast-start.md). */
async function starting() {
  const h = harness({ remote: true, rearmMs: 5 });
  let release!: () => void;
  h.runtime.hold.up = new Promise((r) => (release = r));
  const st = await h.local.up("user:alice", { worktree: WT });
  await h.executor.runOnce(); // provision
  await h.executor.runOnce(); // sync
  await h.executor.runOnce(); // build
  const start = h.executor.runOnce();
  await tick();
  const host = h.runtime.hosts.get(`host-${st.id}`)!;
  return { h, st, host, finish: async () => { release(); await start; await h.executor.drain(); } };
}

describe("the executor keeps a starting host's self-stop timer ahead of it", () => {
  it("re-arms the timer 30 minutes ahead when a start outlasts it, and the start and seed still succeed", async () => {
    const { h, st, host, finish } = await starting();
    const armed = host.expiry!;
    h.clock.t = armed - 10 * MIN; // the start has run until 10 minutes before the host would stop itself
    await tick();
    expect(host.expiry).toBe(h.clock.now() + 30 * MIN);
    h.clock.t = host.expiry! - 5 * MIN;
    await tick();
    expect(host.expiry).toBe(h.clock.now() + 30 * MIN);
    await finish();
    expect(jobKinds(h.store, st.id).slice(0, 5)).toEqual(["provision", "sync", "build", "start", "seed"]);
  });

  it("never moves a timer that is further out earlier", async () => {
    const { h, host, finish } = await starting();
    host.expiry = h.clock.now() + 3 * 60 * MIN;
    const far = host.expiry;
    await tick();
    expect(host.expiry).toBe(far);
    await finish();
  });
});

describe("a build or start on a stopped host", () => {
  it("fails saying the host is stopped, not that its timer isn't armed", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const id = `host-${st.id}`;
    h.runtime.hosts.get(id)!.state = "stopped";
    const s = { runtime: h.runtime, observe: () => {} } as unknown as StepEnv;
    const err = await requireExpiry(s, { kind: h.runtime.kind, id, project: "shop" }).catch((e) => e);
    expect(err.error).toMatchObject({ code: "host_lost", message: expect.stringContaining("the host is stopped") });
    expect(err.error.message).not.toContain("no self-stop timer");
  });
});
