/**
 * Rules of the environment lifecycle that the pipeline tests in lifecycle.test.ts don't pin down:
 * coalescing, stale results, leases, readiness, deadlines, the self-stop timer, release, metering,
 * the reaper's schedule, plugin hooks and wake on request (design §8, §12).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NeedsHuman, type EnvPlugin } from "../src/plugins/api.js";
import { jobError } from "../src/protocol/jobs.js";
import { defaultServices, FakeRuntime, harness, jobKinds, SPEC, WT } from "./fakes.js";

const HOUR = 3_600_000;

async function upAndDrain(h: ReturnType<typeof harness>, principal = "user:alice", name?: string) {
  const st = await h.local.up(principal, { worktree: WT, ...(name ? { name } : {}) });
  await h.executor.drain();
  return await h.controller.status(st.id);
}

describe("generations (design §8.2)", () => {
  it("concurrent env_up calls for one new tree bump the generation once", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.git.write(WT, "api/index.ts", "v2");
    const ups = await Promise.all([1, 2, 3].map(() => h.local.up("user:alice", { worktree: WT })));
    expect(ups.map((u) => u.generation)).toEqual([2, 2, 2]);
    await h.executor.drain();
    expect(await h.controller.status(st.id)).toMatchObject({ phase: "ready", generation: 2, servedGeneration: 2 });
  });

  it("records a stale generation's result on its job, without advancing the phase", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    const sync = await h.controller.claim("agent-2", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    h.git.write(WT, "api/index.ts", "v3");
    await h.local.up("user:alice", { worktree: WT });
    await h.controller.report({ jobId: sync!.id, agentId: "agent-2", status: "succeeded", result: { synced: "gen2" } });
    expect(h.store.getJob(sync!.id)).toMatchObject({ state: "succeeded", result: { synced: "gen2" } });
    expect((await h.controller.status(st.id)).phase).toBe("syncing");
  });
});

describe("leases (design §8.5)", () => {
  it("a progress report extends the lease, and an unrenewed lease returns the job to the queue", async () => {
    const h = harness();
    await h.local.up("user:alice", { worktree: WT });
    const job = await h.controller.claim("agent-2", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    const first = h.store.getJob(job!.id)!.lease_expires_at!;
    h.clock.advance(15_000);
    await h.controller.report({ jobId: job!.id, agentId: "agent-2", status: "progress" });
    const renewed = h.store.getJob(job!.id)!.lease_expires_at!;
    expect(renewed - first).toBe(15_000);
    h.clock.advance(renewed - h.clock.now() + 1);
    await h.controller.tick();
    expect(h.store.getJob(job!.id)!.state).toBe("queued");
  });
});

describe("readiness (design §8.4)", () => {
  it("waits for a ready.healthy service that is still starting, and fails naming one that stays unhealthy", async () => {
    const h = harness();
    let polls = 0;
    h.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "api" ? { ...s, health: polls++ < 3 ? "starting" as const : "healthy" as const } : s);
    expect((await upAndDrain(h)).phase).toBe("ready");
    expect(polls).toBeGreaterThan(3);

    const sick = harness();
    sick.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "web" ? { ...s, health: "unhealthy" as const } : s);
    const st = await upAndDrain(sick);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "seed", "timeout"]);
    expect(st.lastError!.message).toMatch(/web is unhealthy/);
  });

  it("counts a ready.healthy service with no health check once it is running", async () => {
    const h = harness();
    h.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "api" ? { name: s.name, state: "running" as const, startedAt: boot, image: s.image } : s);
    expect((await upAndDrain(h)).phase).toBe("ready");

    const down = harness();
    down.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "api" ? { name: s.name, state: "restarting" as const, startedAt: boot, image: s.image } : s);
    expect((await upAndDrain(down)).lastError?.message).toMatch(/api is restarting/);
  });
});

describe("deadlines and activity (design §12.1)", () => {
  it("a tool call on the env pushes its idle deadline out", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    const before = (await h.controller.status(st.id)).deadlines.idle!;
    h.clock.advance(HOUR);
    await h.api.handle(h.admin, "env.status", { env: st.id });
    expect((await h.controller.status(st.id)).deadlines.idle).toBe(before + HOUR);
  });

  it("a read the hook makes for an edit (env.status by worktree) counts as activity", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    const before = (await h.controller.status(st.id)).deadlines.idle!;
    h.clock.advance(2 * HOUR);
    await h.api.handle(h.admin, "env.status", { worktree: WT });
    expect((await h.controller.status(st.id)).deadlines.idle).toBe(before + 2 * HOUR);
  });
});

describe("the self-stop timer (design §12.2)", () => {
  it("wake re-arms it for idle_ttl plus 30 minutes", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    const armed = h.runtime.calls.filter((c) => c.method === "armExpiry").length;
    await h.local.up("user:alice", { worktree: WT });
    const wokeAt = h.clock.now();
    await h.executor.drain();
    const arms = h.runtime.calls.filter((c) => c.method === "armExpiry");
    expect(arms.length).toBeGreaterThan(armed);
    expect(arms[armed]!.args[0]).toBeGreaterThanOrEqual(wokeAt + 45 * 60_000);
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("start refuses with a policy error when the host's timer is no longer armed", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    for (const k of ["provision", "sync", "build"]) expect((await h.executor.runOnce())!.kind).toBe(k);
    for (const host of h.runtime.hosts.values()) host.expiry = null;
    h.runtime.armsExpiry = false;
    await h.executor.drain();
    const s = await h.controller.status(st.id);
    expect([s.phase, s.failedStep, s.lastError?.code]).toEqual(["failed", "start", "policy"]);
  });
});

describe("release (design Part 1.4, §11.4)", () => {
  it("puts every environment of the principal to sleep, and only those", async () => {
    const h = harness({ limits: { maxLocalEnvs: 4 } });
    const a = await upAndDrain(h, "relay:s1", "thread-a");
    const b = await upAndDrain(h, "relay:s1", "thread-b");
    const other = await upAndDrain(h, "user:bob", "bobs");
    expect((await h.controller.release("relay:s1")).sort()).toEqual([a.id, b.id].sort());
    await h.executor.drain();
    expect((await Promise.all([a, b, other].map((e) => h.controller.status(e.id)))).map((s) => s.phase)).toEqual(["sleeping", "sleeping", "ready"]);
  });
});

describe("metering (design §12.4)", () => {
  it("records one usage row per phase interval with the instance type, and reports env-hours per project", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    h.clock.advance(2 * HOUR);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    const rows = h.store.usageSince(0).filter((r) => r.env_id === st.id);
    const phases = rows.map((r) => r.phase);
    expect(phases.slice(0, 2)).toEqual(["requested", "provisioning"]);
    expect(phases).toContain("ready");
    expect(phases.at(-1)).toBe("sleeping");
    const ready = rows.find((r) => r.phase === "ready")!;
    expect(ready.ended_at! - ready.started_at).toBe(2 * HOUR);
    expect(JSON.stringify(ready.unit)).toContain("m7i.2xlarge");
    const report = await h.api.handle(h.admin, "admin.usage", { sinceMs: 7 * 86_400_000 }) as { byProject: Record<string, { hoursByPhase: Record<string, number> }> };
    expect(report.byProject.shop!.hoursByPhase.ready).toBe(2);
  });
});

describe("the reaper's schedule (design §12.3)", () => {
  it("queues a reap scan every 30 minutes", async () => {
    const h = harness({ remote: true });
    await upAndDrain(h);
    const scans = () => (h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'reap_scan'").get() as { n: number }).n;
    await h.controller.tick();
    const first = scans();
    expect(first).toBeGreaterThanOrEqual(1);
    await h.executor.drain();
    h.clock.advance(29 * 60_000);
    await h.controller.tick();
    expect(scans()).toBe(first);
    h.clock.advance(60_000);
    await h.controller.tick();
    expect(scans()).toBe(first + 1);
  });
});

describe("plugin hooks (design §5.10)", () => {
  it("calls beforeSync in the local API with the worktree before it fingerprints it, and afterReady with the env at the end of seed (PLG-2, SEAM-1)", async () => {
    const calls: string[] = [];
    const plugin: EnvPlugin = {
      name: "rec",
      beforeSync: async (ctx) => void calls.push(`beforeSync:${ctx.project}:${ctx.worktree}:${h.store.listEnvs().length}`),
      afterReady: async (ctx) => void calls.push(`afterReady:${ctx.env.slug}:${ctx.env.urls.api}`),
    };
    const h = harness({ plugin });
    const st = await upAndDrain(h);
    // Called before up reaches the control plane: no env record exists yet.
    expect(calls).toEqual([`beforeSync:shop:${WT}:0`, `afterReady:${st.slug}:${st.urls.api}`]);
    expect(jobKinds(h.store, st.id).at(-1)).toBe("seed");
  });

  it("refuses env_up when beforeSync throws NeedsHuman, before any record or job, with its message for a person (PLG-2)", async () => {
    const plugin: EnvPlugin = { name: "env-files", beforeSync: async () => { throw new NeedsHuman("create apps/api/.env from apps/api/.env.example"); } };
    const h = harness({ plugin });
    await expect(h.local.up("user:alice", { worktree: WT })).rejects.toMatchObject({ code: "invalid", needsHuman: "create apps/api/.env from apps/api/.env.example" });
    expect(h.store.listEnvs()).toEqual([]);
  });

  it("orders each hook against the work it guards in one log: beforeSync before the fingerprint, afterReady once the ready probes pass (PLG-2)", async () => {
    const log: string[] = [];
    let probes = 0;
    const plugin: EnvPlugin = {
      name: "order",
      beforeSync: async () => void log.push("hook:beforeSync"),
      afterReady: async () => void log.push("hook:afterReady"),
    };
    // The first two probes of each boot fail, so readiness has to be waited for.
    const h = harness({ remote: true, plugin, maxParallel: 1, probe: () => { const ok = ++probes % 3 === 0; log.push(`probe:${ok ? 200 : 503}`); return ok ? 200 : 503; } });
    // One ordered log of hook calls, runtime and reaper calls, worktree fingerprints, and which job each step's calls belong to.
    const rt = h.runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const k of Object.getOwnPropertyNames(FakeRuntime.prototype)) {
      if (["constructor", "hit", "count", "layout"].includes(k) || typeof rt[k] !== "function") continue;
      const f = rt[k]!.bind(h.runtime);
      rt[k] = (...a: unknown[]) => (log.push(`rt:${k}`), f(...a));
    }
    const reaper = h.runtime.reaper as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const [k, f] of Object.entries(reaper)) reaper[k] = (...a: unknown[]) => (log.push(`rt:reaper.${k}`), f(...a));
    const fingerprint = h.git.fingerprint.bind(h.git);
    h.git.fingerprint = (...a) => (log.push("fingerprint"), fingerprint(...a));
    const claim = h.controller.claim.bind(h.controller);
    h.controller.claim = async (...a) => {
      const job = await claim(...a);
      if (job) log.push(`job:${job.kind}`);
      return job;
    };
    const up = async () => (log.push("env_up"), await h.local.up("user:alice", { worktree: WT }));

    const st = await up();
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    await up();
    await h.executor.drain();
    await h.controller.scheduleReap();
    await h.executor.drain();
    await h.controller.down(st.id);
    await h.executor.drain();
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start", "seed", "sleep", "wake", "start", "seed", "destroy"]);

    // The log cut at each env_up and each claimed job.
    const segments: { head: string; calls: string[] }[] = [];
    for (const e of log) {
      if (e === "env_up" || e.startsWith("job:")) segments.push({ head: e, calls: [] });
      else segments.at(-1)!.calls.push(e);
    }
    const of = (head: string) => segments.filter((x) => x.head === head).map((x) => x.calls);
    // beforeSync, then the fingerprint, before the up reaches the control plane.
    expect(of("env_up")).toEqual([["hook:beforeSync", "fingerprint"], ["hook:beforeSync", "fingerprint"]]);
    // afterReady ends each seed, after its failing probes and the one that passed.
    expect(of("job:seed")).toHaveLength(2);
    for (const calls of of("job:seed")) {
      expect(calls.at(-1)).toBe("hook:afterReady");
      expect(calls.at(-2)).toBe("probe:200");
      expect(calls.filter((c) => c === "probe:503")).toHaveLength(2);
      expect(calls.filter((c) => c === "hook:afterReady")).toHaveLength(1);
    }
    expect(log.filter((c) => c === "hook:afterReady")).toHaveLength(2);
  });

  it("runs a project with no plugin the same (PLG-2)", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    expect(st.phase).toBe("ready");
  });
});

describe("wake on request (design §9.1)", () => {
  it("tells the gateway a sleeping env may wake when its spec allows it, and waking brings it back", async () => {
    const h = harness();
    h.git.write(WT, "compose.env.yaml", (await h.git.specFs.readFile(`${WT}/compose.env.yaml`))!.replace("  ready:\n", "  lifecycle: { wake_on_request: true }\n  ready:\n"));
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect(h.exposer.wakeOnRequest.get(st.id)).toBe(true);
    await h.controller.wake(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("doesn't let the gateway wake an env whose spec doesn't allow it", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect(h.exposer.wakeOnRequest.get(st.id)).toBe(false);
  });
});

describe("what the host is given (design §12.3, §14.1)", () => {
  it("tags a provisioned VM with this machine, the env and its owner", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    const provision = h.store.db.prepare("SELECT payload_json FROM jobs WHERE env_id = ? AND kind = 'provision'").get(st.id) as { payload_json: string };
    expect(JSON.parse(provision.payload_json).host.tags).toEqual({ "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": st.id, Owner: "alice", "pixie:hold": "7200" });
  });

  it("runs the spec's after_up hook inside its service's container, never on the host", async () => {
    const h = harness();
    await upAndDrain(h);
    expect(h.runtime.execs.filter((e) => e.argv.join(" ").includes("./bin/warm"))).toEqual([expect.objectContaining({ service: "api", argv: ["sh", "-c", "./bin/warm"] })]);
    expect(h.runtime.transportRuns.filter((a) => a.join(" ").includes("./bin/warm"))).toEqual([]);
  });
});

describe("generations: the newest tree wins (design §8.2)", () => {
  it("serves the newest tree when the worktree changes again while an update is under way", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // generation 2's sync
    h.git.write(WT, "api/index.ts", "v3");
    await Promise.all([h.local.up("user:alice", { worktree: WT }), h.local.up("user:alice", { worktree: WT })]);
    await h.executor.drain();
    const s = await h.liveStatus(st.id);
    expect([s.phase, s.generation, s.servedGeneration, s.behind]).toEqual(["ready", 3, 3, false]);
    expect(s.servedTreeId).toBe(s.worktreeTreeId);
  });
});

describe("heartbeats (design §8.5)", () => {
  it("the executor heartbeats a running job every 15 seconds by default", async () => {
    const { Executor } = await import("../src/agent/executor.js");
    const h = harness();
    const intervals: number[] = [];
    const real = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms: number) => (intervals.push(ms), real(fn, ms))) as typeof setInterval;
    try {
      const ex = new Executor({ ...(h.executor as unknown as { deps: ConstructorParameters<typeof Executor>[0] }).deps, heartbeatMs: undefined });
      await h.local.up("user:alice", { worktree: WT });
      await ex.runOnce();
    } finally {
      globalThis.setInterval = real;
    }
    expect(intervals).toContain(15_000);
  });

  it("a restarted executor picks up the job a dead one held once its lease expires", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    const lost = await h.controller.claim("agent-before-restart", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    expect(await h.executor.runOnce()).toBeNull(); // the lease still holds it
    h.clock.advance(h.store.getJob(lost!.id)!.lease_expires_at! - h.clock.now() + 1);
    await h.controller.tick();
    expect(h.store.getJob(lost!.id)!.state).toBe("queued");
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });
});

describe("readiness, every check (design §8.4)", () => {
  it("fails start when this boot's marker holds a non-zero exit", async () => {
    const h = harness();
    h.runtime.bootExit = 3;
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "start", "boot_failed"]);
  });

  it("fails seed when a ready.completed one-shot exited non-zero", async () => {
    const h = harness();
    h.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "migrate" ? { ...s, exitCode: 2 } : s);
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "seed", "boot_failed"]);
    expect(st.lastError!.message).toMatch(/migrate exited 2/);
  });

  it("doesn't count a one-shot that ran before this boot", async () => {
    const h = harness();
    h.runtime.serviceState = (c, boot) => defaultServices(c, boot).map((s) => s.name === "migrate" ? { ...s, startedAt: boot - 1 } : s);
    expect((await upAndDrain(h)).lastError?.message).toMatch(/migrate has not run in this boot/);
  });

  it("isn't ready when a generation's after_up hook fails, so its marker is never written", async () => {
    const h = harness();
    h.runtime.execResult = (req) => ({ code: req.argv.join(" ").includes("./bin/warm") ? 1 : 0, stdout: "", stderr: "warm failed", truncated: false });
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep]).toEqual(["failed", "seed"]);
    expect(st.lastError!.message).toBe("after_up hook 1 on api exited 1; read its output with env_logs");
  });

  it("isn't ready while a probe through the edge fails", async () => {
    const h = harness({ probe: (url) => (url.includes("/healthz") ? 503 : 200) });
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "seed", "timeout"]);
    expect(st.lastError!.message).toMatch(/healthz answered 503/);
  });
});

describe("deadlines, every clause (design §12.1)", () => {
  it("sleeps after 15 minutes with no activity by default", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.clock.advance(15 * 60_000 - 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    h.clock.advance(2 * 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
  });

  it("counts a gateway hit as activity", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.clock.advance(10 * 60_000);
    h.exposer.hit(st.id);
    h.clock.advance(10 * 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("destroys an env 3 days after creation by default, and keeps one the operator marked keep", async () => {
    const h = harness({ limits: { maxLocalEnvs: 4 } });
    const plain = await upAndDrain(h, "user:alice", "plain");
    const kept = await upAndDrain(h, "user:alice", "kept");
    expect(await h.api.handle(h.admin, "admin.keep", { env: kept.id, keep: true })).toMatchObject({ id: kept.id, keep: true });
    for (let i = 0; i < 3; i++) {
      h.clock.advance(23 * HOUR);
      for (const e of [plain, kept]) await h.controller.touch(e.id);
      await h.controller.tick();
      await h.executor.drain();
    }
    expect((await h.controller.status(plain.id)).phase).toBe("ready");
    h.clock.advance(4 * HOUR);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(plain.id)).phase).toBe("destroyed");
    expect((await h.controller.status(kept.id)).phase).not.toBe("destroyed");
  });
});

describe("the self-stop timer, every clause (design §12.2)", () => {
  it("provision arms it for exactly idle_ttl plus 30 minutes", async () => {
    const h = harness({ remote: true });
    const t0 = h.clock.now();
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // provision
    const arm = h.runtime.calls.find((c) => c.method === "armExpiry")!;
    expect(arm.args[0]).toBe(t0 + 15 * 60_000 + 30 * 60_000);
  });

  it("re-arms through an extend job only once activity has moved the deadline more than 15 minutes", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    const extends_ = () => (h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE env_id = ? AND kind = 'extend'").get(st.id) as { n: number }).n;
    h.clock.advance(10 * 60_000);
    await h.controller.touch(st.id);
    await h.controller.tick();
    await h.executor.drain();
    expect(extends_()).toBe(0);
    h.clock.advance(6 * 60_000);
    await h.controller.touch(st.id);
    await h.controller.tick();
    await h.executor.drain();
    expect(extends_()).toBe(1);
    const last = h.runtime.calls.filter((c) => c.method === "armExpiry").at(-1)!;
    expect(last.args[0]).toBe(h.clock.now() + 15 * 60_000 + 30 * 60_000);
  });

  it("ACC-11: a spec's shorter idle_ttl leaves the VM's timer at the default, within the re-arm margin", async () => {
    // The VM is provisioned before any sync, so its timer starts at the project's default 15 minutes; the spec says 10
    // minutes. That is less than the 15-minute margin earlier, so no extend re-arms it: without the control plane
    // (check 11) the VM still stops itself 45 minutes after its last activity.
    const h = harness({ remote: true });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:\n", "  lifecycle: { idle_ttl: 10m }\n  ready:\n"));
    const t0 = h.clock.now();
    const st = await upAndDrain(h);
    expect(st.phase).toBe("ready");
    expect(st.deadlines.idle).toBe(t0 + 10 * 60_000);
    await h.controller.tick();
    await h.executor.drain();
    const arms = h.runtime.calls.filter((c) => c.method === "armExpiry").map((c) => c.args[0]);
    expect(arms[0]).toBe(t0 + 15 * 60_000 + 30 * 60_000);
    expect(arms.at(-1)).toBe(t0 + 15 * 60_000 + 30 * 60_000);
  });

  it("wake arms it for exactly idle_ttl plus 30 minutes from the wake", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    const before = h.runtime.calls.filter((c) => c.method === "armExpiry").length;
    h.clock.advance(HOUR);
    await h.local.up("user:alice", { worktree: WT });
    const wokeAt = h.clock.now();
    await h.executor.drain();
    expect(h.runtime.calls.filter((c) => c.method === "armExpiry")[before]!.args[0]).toBe(wokeAt + 15 * 60_000 + 30 * 60_000);
  });
});

describe("GH-603: sleeping an env whose VM already stopped itself", () => {
  it("succeeds and leaves it stopped, never arming the timer of a VM that isn't running", async () => {
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    // The VM's own timer stopped it while the control plane wasn't told (it was down, say).
    h.runtime.hosts.get(`host-${st.id}`)!.state = "stopped";
    // As on EC2: the timer is armed over SSH, which a stopped VM doesn't answer.
    h.runtime.fail.armExpiry = () => jobError("host_lost", "arming the self-stop timer failed: Connection closed by UNKNOWN port 65535");
    const arms = h.runtime.count("armExpiry");
    // Activity moves the idle deadline past the margin, so the control plane re-arms the timer before the sleep.
    h.clock.advance(20 * 60_000);
    await h.api.handle(h.admin, "env.status", { env: st.id });
    await h.controller.tick();
    await h.executor.drain();
    const slept = (await h.api.handle(h.admin, "env.sleep", { env: st.id })) as { lastError?: unknown };
    await h.executor.drain();
    const after = await h.controller.status(st.id);
    expect(after.phase).toBe("sleeping");
    expect(after.lastError).toBeUndefined();
    expect(slept.lastError).toBeUndefined();
    expect(h.runtime.count("armExpiry")).toBe(arms);
    expect(h.runtime.hosts.get(`host-${st.id}`)!.state).toBe("stopped");
  });
});

describe("a sleep the control plane starts sticks (design §8.3)", () => {
  it("records desired.sleep, so the next ticks leave the env asleep", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.clock.advance(4 * HOUR + 60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    expect(h.store.getEnv(st.id)!.desired.sleep).toBe(true);
    for (let i = 0; i < 3; i++) {
      h.clock.advance(60_000);
      await h.controller.tick();
      expect(await h.executor.drain()).toEqual([]);
    }
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
  });
});

describe("readiness: this boot's marker and the data markers (design §8.4)", () => {
  it("never takes another boot's marker for this one", async () => {
    const { ComposeOnHostRuntime } = await import("../src/runtime/compose-stack.js");
    const { LocalHost } = await import("../src/runtime/local/local-host.js");
    const markers = new Map<string, string>();
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", truncated: false });
    const t = {
      run: async (argv: string[]) => (argv[0] === "cat" ? (markers.has(argv[1]!) ? ok(markers.get(argv[1]!)) : { ...ok(), code: 1 }) : ok()),
      async *stream() {}, sync: async () => ({ bytes: 0 }), detach: async () => {}, writeFile: async () => {}, removeDir: async () => {},
      forward: async (p: number) => ({ host: "127.0.0.1" as const, port: p }), close: async () => {},
    };
    const rt = new ComposeOnHostRuntime(new LocalHost({ envsDir: "/state/envs", transport: t as never }), { pollMs: 1 });
    const ctx = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: (await import("../src/plugins/api.js")).noPlugins, now: () => Date.now() };
    markers.set("/c/boot/g1-old.done", "0\n");
    await expect(rt.awaitBoot({ kind: "local-compose", id: "env_1" }, { bootId: "g2-new", generation: 2, startedAt: 0, marker: "/c/boot/g2-new.done" }, 20, ctx))
      .rejects.toMatchObject({ error: { code: "timeout" } });
    markers.set("/c/boot/g2-new.done", "0\n");
    expect(await rt.awaitBoot({ kind: "local-compose", id: "env_1" }, { bootId: "g2-new", generation: 2, startedAt: 0, marker: "/c/boot/g2-new.done" }, 20, ctx))
      .toMatchObject({ bootId: "g2-new", exitCode: 0 });
  });

  it("isn't ready when the data provider can't put the data in its state, so no data marker is written", async () => {
    const h = harness({ migrate: { kind: "migrate", provision: async () => { throw new Error("migrate exited 1"); }, reset: async () => { throw new Error("x"); }, release: async () => {} } });
    const st = await upAndDrain(h);
    expect([st.phase, st.failedStep]).toEqual(["failed", "seed"]);
    expect(h.store.getEnv(st.id)!.observed.seededGeneration).toBeUndefined();
  });
});

describe("heartbeats move the lease (design §8.5)", () => {
  it("a running step's heartbeats extend its job's lease as time passes", async () => {
    const h = harness();
    h.runtime.hold.up = new Promise(() => {});
    const st = await h.local.up("user:alice", { worktree: WT });
    for (let i = 0; i < 3; i++) await h.executor.runOnce(); // provision, sync, build
    const start = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    const job = h.store.activeJob(st.id)!;
    expect(job.kind).toBe("start");
    const before = h.store.getJob(job.id)!.lease_expires_at!;
    h.clock.advance(10_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(h.store.getJob(job.id)!.lease_expires_at!).toBe(before + 10_000);
    await h.controller.down(st.id);
    await start;
  });
});

describe("the host's stop timer (design §12.2)", () => {
  it("arm schedules shutdown -h for the minutes until the deadline, replacing any earlier one", async () => {
    const { HOST_SCRIPT, STATE_DIR } = await import("../src/runtime/ec2/bootstrap.js");
    const dir = mkdtempSync(join(tmpdir(), "pixie-arm-"));
    writeFileSync(join(dir, "host.sh"), HOST_SCRIPT.replace(`state=${STATE_DIR}`, `state=${dir}`));
    writeFileSync(join(dir, "shutdown"), `#!/bin/sh\necho "$@" >> ${dir}/calls\n`);
    chmodSync(join(dir, "shutdown"), 0o755);
    const until = Math.floor(Date.now() / 1000) + 4.5 * 3600;
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
    execFileSync("sh", [join(dir, "host.sh"), "arm", String(until)], { env, cwd: dir });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    expect(calls[0]).toBe("-c");
    expect(calls[1]).toBe(`-h +${4.5 * 60} pixie: idle expiry`);
    expect(readFileSync(join(dir, "expiry"), "utf8").trim()).toBe(String(until));
  });
});

describe("metering through the CLI (design §12.4)", () => {
  it("pixie-env usage --since 7d prints env-hours per phase and project with the cost from pricing", async () => {
    const { Api } = await import("../src/local/api.js");
    const { InProcessControl } = await import("../src/control/control-api.js");
    const { listen } = await import("../src/server.js");
    const { silentLogger } = await import("../src/log.js");
    const { statePaths } = await import("../src/daemon.js");
    const { runCli } = await import("../src/cli.js");
    const h = harness({ remote: true });
    const st = await upAndDrain(h);
    h.clock.advance(2 * HOUR);
    await h.controller.sleep(st.id);
    await h.executor.drain();
    const control = new InProcessControl({ controller: h.controller, store: h.controlStore, clock: h.clock, pricing: { shop: { "m7i.2xlarge": 0.4 } } });
    const api = new Api({ control, tokens: h.store, rpc: h.executor, clock: h.clock, local: h.local });
    const state = mkdtempSync(join(tmpdir(), "pixie-usage-"));
    const server = await listen(api, statePaths(state).socket, silentLogger);
    writeFileSync(statePaths(state).cliToken, api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token);
    const prev = process.env.PIXIE_ENV_HOME;
    process.env.PIXIE_ENV_HOME = state;
    const out: string[] = [];
    try {
      expect(await runCli(["usage", "--since", "7d"], { out: (s) => out.push(s), err: (s) => out.push(s) })).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.PIXIE_ENV_HOME;
      else process.env.PIXIE_ENV_HOME = prev;
      server.close();
    }
    const report = JSON.parse(out.join("\n"));
    expect(report.byProject.shop.hoursByPhase.ready).toBe(2);
    expect(report.byProject.shop.costUsd).toBeCloseTo(report.byProject.shop.billedHours * 0.4, 6);
    expect(report.byProject.shop.costUsd).toBeGreaterThan(0.8 - 1e-9);
    expect(report.since).toBe(h.clock.now() - 7 * 86_400_000);
    // It loads the CLI module in the test: 1 s alone, 3 s and more while the whole suite runs.
  }, 30_000);
});

describe("readiness across generations (design §8.4)", () => {
  it("a new generation's hook needs its own marker: generation 1's doesn't count", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    h.runtime.execResult = (req) => ({ code: req.argv.join(" ").includes("./bin/warm") ? 1 : 0, stdout: "", stderr: "warm failed", truncated: false });
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const s = await h.controller.status(st.id);
    expect([s.phase, s.failedStep, s.servedGeneration, s.generation]).toEqual(["failed", "seed", 1, 2]);
  });

  it("probes the route's own URL, the address the gateway and the edge serve", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    expect(h.probeLog).toEqual([`${st.urls.api}/healthz`]);
    expect(st.urls.api).toBe(`http://api.${st.slug}.localhost:7480`);
  });
});

describe("readiness: the data marker is per generation (design §8.4)", () => {
  it("a new generation isn't ready on the data generation 1 seeded: generation 2's provider has to succeed", async () => {
    let failFrom = Infinity;
    const h = harness({ migrate: {
      kind: "migrate",
      provision: async (ctx) => {
        if (ctx.generation >= failFrom) throw new Error("seed failed");
        return { provider: "migrate", templateVersion: `g${ctx.generation}`, seededAt: 0, outputs: {} };
      },
      reset: async () => ({ provider: "migrate", templateVersion: "r", seededAt: 0, outputs: {} }), release: async () => {},
    } });
    const st = await upAndDrain(h);
    expect(h.store.getEnv(st.id)!.observed.seededGeneration).toBe(1);
    failFrom = 2;
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const s = await h.controller.status(st.id);
    expect([s.phase, s.failedStep, s.servedGeneration]).toEqual(["failed", "seed", 1]);
    expect(h.store.getEnv(st.id)!.observed.seededGeneration).toBe(1);
  });
});

describe("keep (design §12.1)", () => {
  it("only an operator's admin token can set or clear it", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    const agent = h.api.authenticate(h.api.mint({ principal: "user:alice", envs: "own", verbs: "agent" }).token);
    await expect(h.api.handle(agent, "admin.keep", { env: st.id, keep: true })).rejects.toMatchObject({ code: "forbidden" });
    expect((await h.controller.status(st.id)).keep).toBe(false);
    expect(await h.api.handle(h.admin, "admin.keep", { env: st.id, keep: true })).toMatchObject({ keep: true });
    expect(await h.api.handle(h.admin, "admin.keep", { env: st.id, keep: false })).toMatchObject({ keep: false });
  });

  it("a kept env outlives max_ttl, and clearing keep lets max_ttl destroy it", async () => {
    const h = harness();
    const st = await upAndDrain(h);
    await h.api.handle(h.admin, "admin.keep", { env: st.id, keep: true });
    h.clock.advance(73 * HOUR);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).not.toBe("destroyed");
    await h.api.handle(h.admin, "admin.keep", { env: st.id, keep: false });
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
  });
});

describe("metering after a retry (design §12.4)", () => {
  it("records the instance type on the interval a retry or a new env_up on a failed env opens", async () => {
    const h = harness({ remote: true });
    h.runtime.bootExit = 1;
    const st = await upAndDrain(h);
    expect(st.phase).toBe("failed");
    h.runtime.bootExit = 0;
    await h.controller.retry(st.id);
    await h.executor.drain();
    h.runtime.bootExit = 1;
    await h.controller.rebuild(st.id, ["api"]);
    await h.executor.drain();
    h.runtime.bootExit = 0;
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const rows = h.store.usageSince(0).filter((r) => r.env_id === st.id);
    const untyped = rows.filter((r) => !JSON.stringify(r.unit ?? null).includes("m7i.2xlarge"));
    expect(untyped.map((r) => r.phase)).toEqual([]);
  });
});
