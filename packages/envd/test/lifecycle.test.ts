import { DEFAULT_LIFECYCLE_LIMITS } from "../src/protocol/lifecycle.js";
import { describe, expect, it } from "vitest";
import { jobError } from "../src/protocol/jobs.js";
import { harness, jobKinds, WT } from "./fakes.js";

const PIPELINE = ["provision", "sync", "build", "start", "seed"];

/** The image builds an env asked for, by service, from the build requests the local builder got. */
function imageBuilds(h: ReturnType<typeof harness>): string[] {
  return h.imageBuilder.builds.map((b) => ("load" in b.request.output ? b.request.output.load.ref : "").replace(/^pixie\/shop-(.*):.*$/, "$1")).sort();
}

async function upAndDrain(h: ReturnType<typeof harness>) {
  const st = await h.local.up("user:alice", { worktree: WT });
  await h.executor.drain();
  return await h.controller.status(st.id);
}

describe("env_up reaches ready (design §3.3)", () => {
  it("runs provision → sync → build → start → seed and serves the worktree's tree at stable URLs", async () => {
    const h = harness();
    const first = await h.local.up("user:alice", { worktree: WT });
    expect(first.phase).toBe("provisioning");
    expect(first.slug).toMatch(/^feat-login-[0-9a-f]{4}$/);
    await h.executor.drain();
    const st = await h.controller.status(first.id);
    expect(st.phase).toBe("ready");
    expect(jobKinds(h.store, st.id)).toEqual(PIPELINE);
    expect(st.urls).toEqual({ web: `http://web.${st.slug}.localhost:7480`, api: `http://api.${st.slug}.localhost:7480` });
    expect(st.behind).toBe(false);
    expect(st.servedGeneration).toBe(1);
    expect(h.exposer.routes.get(st.id)!.map((r) => r.hostname)).toEqual([`web.${st.slug}.localhost`, `api.${st.slug}.localhost`]);
  });

  it("builds every image once, runs the after_up hook once, provisions data, and probes through the gateway", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    // One image build per service, through the image API; nothing builds on the env's host.
    expect(imageBuilds(h)).toEqual(["api", "migrate", "web"]);
    expect(h.runtime.transportRuns.some((a) => a.includes("build"))).toBe(false);
    expect(h.runtime.count("exec")).toBe(1);
    expect(h.data.provisioned).toBe(1);
    expect(h.probeLog).toEqual([`http://api.${st.slug}.localhost:7480/healthz`]);
  });

  it("a second env_up with the same code is a no-op", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    const again = await h.local.up("user:alice", { worktree: WT });
    expect(again.phase).toBe("ready");
    expect(again.generation).toBe(1);
    expect(await h.executor.drain()).toEqual([]);
    expect(jobKinds(h.store, st.id)).toEqual(PIPELINE);
  });
});

describe("updates (design §3.5, §7.2)", () => {
  it("a dirty-tree edit bumps the generation, skips provisioning and rebuilds only the changed service", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.git.write(WT, "web/page.tsx", "v2");
    expect((await h.liveStatus(st.id)).behind).toBe(true);
    const up = await h.local.up("user:alice", { worktree: WT });
    expect([up.phase, up.generation, up.behind]).toEqual(["syncing", 2, true]);
    h.imageBuilder.builds.length = 0;
    await h.executor.drain();
    const after = await h.liveStatus(st.id);
    expect([after.phase, after.servedGeneration, after.behind]).toEqual(["ready", 2, false]);
    expect(jobKinds(h.store, st.id).slice(5)).toEqual(["sync", "build", "start", "seed"]);
    expect(imageBuilds(h)).toEqual(["web"]);
    expect(after.build!.services.web!.reason).toBe("digest_changed");
    expect(after.build!.services.api!.reason).toBe("present");
    expect(after.urls).toEqual(st.urls);
  });

  it("coalesces concurrent updates: a step for an old generation finishes but never marks the env ready", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    const sync = await h.controller.claim("agent-2", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    expect([sync!.kind, sync!.generation]).toEqual(["sync", 2]);

    h.git.write(WT, "api/index.ts", "v3");
    await h.local.up("user:alice", { worktree: WT });
    h.git.write(WT, "api/index.ts", "v4");
    const latest = await h.local.up("user:alice", { worktree: WT });
    expect(latest.generation).toBe(4);

    await h.controller.report({ jobId: sync!.id, agentId: "agent-2", status: "succeeded", observed: { syncedTreeId: "old" } });
    const mid = await h.controller.status(st.id);
    expect(mid.phase).toBe("syncing");
    expect(h.store.activeJob(st.id)!.generation).toBe(4);
    await h.executor.drain();
    const done = await h.liveStatus(st.id);
    expect([done.phase, done.servedGeneration, done.behind]).toEqual(["ready", 4, false]);
    expect(h.runtime.calls.filter((c) => c.method === "up").map((c) => c.args[0])).toEqual([1, 4]);
  });

  it("env_rebuild force-builds only the named service", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.imageBuilder.builds.length = 0;
    await h.controller.rebuild(st.id, ["api"]);
    await h.executor.drain();
    expect(imageBuilds(h)).toEqual(["api"]);
    expect(h.imageBuilder.builds[0]!.request.force).toBe(true);
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });
});

describe("failures (design §3.3, §7.3)", () => {
  it("records the failed step, and the next env_up retries from it", async () => {
    const h = harness();
    h.runtime.bootExit = 1;
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "start", "boot_failed"]);
    // The boot's output stays on the host: env_logs reads it (SEC-3).
    expect(st.lastError!.message).toBe("compose up exited 1; its output stays on the env's host: read it with env_logs");
    h.runtime.bootExit = 0;
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start:failed", "start", "seed"]);
  });

  it("a retry after the code changed restarts from sync", async () => {
    const h = harness();
    h.runtime.bootExit = 1;
    const st = await upAndDrain(h);
    h.runtime.bootExit = 0;
    h.git.write(WT, "api/index.ts", "fixed");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(jobKinds(h.store, st.id).slice(4)).toEqual(["sync", "build", "start", "seed"]);
  });

  it("retries a retryable error with backoff, then succeeds", async () => {
    const h = harness();
    h.runtime.fail.ensureHost = (n) => (n === 1 ? jobError("capacity", "InsufficientInstanceCapacity") : undefined);
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("provisioning");
    expect((await h.controller.status(st.id)).lastError?.code).toBe("capacity");
    h.clock.advance(1_000);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(h.runtime.count("ensureHost")).toBe(2);
  });

  it("passes a person-only fix through verbatim as needsHuman", async () => {
    const h = harness({ remote: true, plugin: { name: "p", afterReady: async () => {
      const { NeedsHuman } = await import("../src/plugins/api.js");
      throw new NeedsHuman("run: stripe login");
    } } });
    const st = await upAndDrain(h);
    expect([st.phase, st.needsHuman]).toEqual(["failed", "run: stripe login"]);
  });

  it("fails sync with the config fix when a required secret has no value", async () => {
    const h = harness({ project: { secrets: {} } });
    h.git.write(WT, "compose.env.yaml", (await h.git.specFs.readFile(`${WT}/compose.env.yaml`))!.replace("required: false", "required: true"));
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "sync", "policy"]);
    expect(st.needsHuman).toBe("set projects.shop.secrets.STRIPE_KEY in ~/.pixie-env/config.yaml");
  });

  it("never reports ready while a probe fails, and times out with the failing URL", async () => {
    const h = harness({ probe: () => 502 });
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "seed", "timeout"]);
    expect(st.lastError!.message).toMatch(/healthz answered 502, want 200/);
  });

  it("does not count a one-shot that ran before this boot", async () => {
    const h = harness();
    h.runtime.serviceState = (c, boot) => c.ready.completed.map((name) => ({ name, state: "exited" as const, exitCode: 0, startedAt: boot - 1, image: name }));
    const st = await upAndDrain(h);
    expect(st.lastError?.message).toMatch(/migrate has not run in this boot/);
  });

  it("requeues a job whose executor died when its lease expires", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    const lost = await h.controller.claim("dead-agent", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    expect(lost!.kind).toBe("provision");
    h.clock.advance(61_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(await h.controller.report({ jobId: lost!.id, agentId: "dead-agent", status: "succeeded" })).toEqual({ cancel: true });
  });
});

describe("sleep, wake and destroy (design §3.6)", () => {
  it("sleeps on request and wakes on env_up without rebuilding", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    expect(h.exposer.sleeping.get(st.id)).toBe(true);
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(jobKinds(h.store, st.id).slice(5)).toEqual(["sleep", "wake", "start", "seed"]);
    expect(h.exposer.sleeping.get(st.id)).toBe(false);
  });

  it("wakes into sync when the code changed while asleep", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(jobKinds(h.store, st.id).slice(6)).toEqual(["wake", "sync", "build", "start", "seed"]);
  });

  it("env_down during a start cancels it, then destroys the env and keeps the record", async () => {
    const h = harness();
    h.runtime.hold.up = new Promise(() => {}); // start blocks in runtime.up until the step is aborted
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // provision
    await h.executor.runOnce(); // sync
    await h.executor.runOnce(); // build, with the image builds it waits on beside it
    const start = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 10));
    await h.controller.down(st.id);
    expect(h.store.activeJob(st.id)!.cancel_requested).toBe(true);
    await start; // the next heartbeat returns cancel, the step aborts
    await h.executor.drain();
    const done = await h.controller.status(st.id);
    expect(done.phase).toBe("destroyed");
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start:cancelled", "destroy"]);
    expect(h.runtime.count("destroyHost")).toBe(1);
    expect(h.exposer.routes.has(st.id)).toBe(false);
    expect(h.store.getEnv(st.id)).toBeDefined();
  });

  it("env_down during a build cancels the build, then destroys the env", async () => {
    const h = harness();
    h.imageBuilder.holdAll = true; // the image builds run until they are cancelled
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // provision
    await h.executor.runOnce(); // sync
    const build = h.executor.runOnce(); // its image builds run beside it
    await new Promise((r) => setTimeout(r, 120));
    expect(h.store.activeJob(st.id)!.kind).toBe("build");
    expect(h.store.listBuilds().map((b) => b.state)).toEqual(["running", "running", "running"]);
    await h.controller.down(st.id);
    await build;
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build:cancelled", "destroy"]);
    // No other env waited on them, so the destroy step's release cancelled every build.
    expect(h.store.listBuilds().map((b) => [b.state, b.outcome, b.reason])).toEqual(Array(3).fill(["done", "cancelled", "env_down"]));
  });

  it("a destroyed env comes back on the next env_up with the same slug", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.controller.down(st.id);
    await h.executor.drain();
    const again = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const now = await h.controller.status(again.id);
    expect([now.id, now.slug, now.phase, now.generation]).toEqual([st.id, st.slug, "ready", 2]);
  });

  it("env_up during a destroy brings the env back once the destroy is done, instead of leaving it destroyed (GH-612)", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    const down = await h.controller.down(st.id);
    expect(down.phase).toBe("destroying");
    // The up reaches envd before the destroy ran: the destroy still runs, then the env comes back on a new host.
    const again = await h.local.up("user:alice", { worktree: WT });
    expect(again.id).toBe(st.id);
    await h.executor.drain();
    const now = await h.controller.status(st.id);
    expect([now.id, now.slug, now.phase, now.servedGeneration]).toEqual([st.id, st.slug, "ready", now.generation]);
    expect(jobKinds(h.store, st.id)).toEqual([...PIPELINE, "destroy", ...PIPELINE]);
    expect(h.exposer.routes.get(st.id)!.map((r) => r.hostname)).toEqual([`web.${st.slug}.localhost`, `api.${st.slug}.localhost`]);
  });

  it("a destroy nobody took back still ends destroyed", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.controller.down(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
  });
});

describe("TTL and limits (design §8.1, §7.5)", () => {
  it("puts an idle env to sleep after idle_ttl, and activity pushes the deadline", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.clock.advance(10 * 60_000);
    h.exposer.hit(st.id);
    h.clock.advance(10 * 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    h.clock.advance(6 * 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
  });

  it("keeps an env within the controller's lifecycle limits, whatever the executor's sync reports (#555 6.1)", async () => {
    // A shared executor caps a tenant's lifecycle by its own limits (4 h idle here); the plan allows 15 minutes.
    const plan = { maxIdleTtlMs: 15 * 60_000, maxTtlMs: 24 * 3_600_000, allowOnMaxSleep: false, maxHoldMs: 3_600_000 };
    const h = harness({ remote: true, project: { lifecycle: plan }, executorProject: { lifecycle: { ...DEFAULT_LIFECYCLE_LIMITS, maxIdleTtlMs: 4 * 3_600_000 } } });
    const st = await upAndDrain(h);
    const env = h.store.getEnv(st.id)!;
    expect(env.idle_deadline! - env.last_activity_at).toBe(15 * 60_000);
    expect(env.hard_deadline! - env.created_at).toBe(24 * 3_600_000);
    // The VM's self-stop is armed from that deadline: 15 minutes of idle and the grace, not 4 hours.
    expect([...h.runtime.hosts.values()][0]!.expiry).toBe(env.idle_deadline! + 30 * 60_000);
  });

  it("destroys an env past max_ttl unless it is kept", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.store.updateEnv(st.id, { keep: true }, h.clock.now());
    h.clock.advance(73 * 3_600_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    h.store.updateEnv(st.id, { keep: false }, h.clock.now());
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
  });

  it("refuses to build on a remote host whose self-stop timer isn't armed (T5)", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // provision arms the timer
    await h.executor.runOnce(); // sync
    for (const host of h.runtime.hosts.values()) host.expiry = null; // e.g. the VM rebooted and lost it
    await h.executor.drain();
    const now = await h.controller.status(st.id);
    expect([now.phase, now.failedStep, now.lastError?.code]).toEqual(["failed", "build", "policy"]);
    expect(h.runtime.transportRuns.some((a) => a.includes("build"))).toBe(false);
  });

  it("fails provisioning when the timer never arms, after its retries", async () => {
    const h = harness({ remote: true });
    h.runtime.armsExpiry = false;
    const st = await h.local.up("user:alice", { worktree: WT });
    for (let i = 0; i < 3; i++) {
      await h.executor.drain();
      h.clock.advance(10_000);
    }
    const now = await h.controller.status(st.id);
    expect([now.phase, now.failedStep, now.lastError?.code]).toEqual(["failed", "provision", "policy"]);
    expect(h.runtime.count("ensureHost")).toBe(3);
  });

  it("re-arms a remote host's timer as activity moves the idle deadline", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    h.clock.advance(20 * 60_000);
    await h.controller.touch(st.id);
    await h.controller.tick();
    await h.executor.drain();
    expect(jobKinds(h.store, st.id)).toContain("extend");
    const host = [...h.runtime.hosts.values()][0]!;
    expect(host.expiry).toBe(h.store.getEnv(st.id)!.idle_deadline! + 30 * 60_000);
  });

  it("holds a new env's provision in the queue while max_active_envs are running", async () => {
    const h = harness({ limits: { maxActiveEnvs: 1 } });
    await upAndDrain(h);
    const other = await h.local.up("user:alice", { worktree: WT, name: "nightly-e2e" });
    await h.executor.drain();
    expect(h.store.activeJob(other.id)).toMatchObject({ kind: "provision", state: "queued" });
    expect((await h.controller.status(other.id)).waiting).toMatch(/capacity/);
  });

  it("reads limits that change while it runs: a provision held at one limit starts when the limit rises, and none starts at zero", async () => {
    let max = 1;
    const h = harness({ liveLimits: () => ({ maxActiveEnvs: max }) });
    await upAndDrain(h);
    const other = await h.local.up("user:alice", { worktree: WT, name: "nightly-e2e" });
    await h.executor.drain();
    expect(h.store.activeJob(other.id)).toMatchObject({ kind: "provision", state: "queued" });
    // The limit rises, as a plan change would raise it: the same controller admits the job that waited.
    max = 2;
    h.clock.advance(60_000);
    await h.executor.drain();
    expect((await h.controller.status(other.id)).phase).not.toBe("requested");
    expect(h.store.activeJob(other.id)?.kind).not.toBe("provision");
    // At zero, as when a budget is spent, a third never starts.
    max = 0;
    const third = await h.local.up("user:alice", { worktree: WT, name: "third" });
    await h.executor.drain();
    expect(h.store.activeJob(third.id)).toMatchObject({ kind: "provision", state: "queued" });
    expect((await h.controller.status(third.id)).waiting).toMatch(/capacity: 0 active envs/);
  });
});
