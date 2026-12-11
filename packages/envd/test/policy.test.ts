/**
 * The operator's limits (design §8.5, §12.1, §14.3): risky Compose features are refused on every
 * runtime unless `projects.<p>.allow` names them; a spec's lifecycle only shortens the operator's;
 * env_extend stops at the idle TTL; and jobs over a limit wait, in the control plane and the executor.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalHost } from "../src/runtime/local/local-host.js";
import { ADMIT_RETRY_MS } from "../src/control/reconcile.js";
import { COMPOSE, harness, SPEC, WT } from "./fakes.js";

const PRIVILEGED = COMPOSE.replace("postgres: { image: postgres:16 }", "postgres: { image: postgres:16, privileged: true }");

describe("policy lint in env_up (design §14.3)", () => {
  it.each([[true, "ec2"], [false, "local-compose"]] as const)("remote %s (%s): env_up refuses privileged: true with an error naming projects.shop.allow", async (remote, _runtime) => {
    const h = harness({ remote });
    h.git.write(WT, "compose.yaml", PRIVILEGED);
    await expect(h.local.up("user:alice", { worktree: WT })).rejects.toMatchObject({
      code: "invalid", message: expect.stringMatching(/services\.postgres\.privileged: .*projects\.shop\.allow: \[privileged\]/),
    });
    expect(h.store.listEnvs()).toEqual([]);
  });

  const FEATURES = [
    ["privileged: true", "privileged", "privileged"],
    ["network_mode: host", "network_mode", "host_namespaces"],
    ["pid: host", "pid", "host_namespaces"],
    ["ipc: host", "ipc", "host_namespaces"],
    ["volumes: [/var/run/docker.sock:/var/run/docker.sock]", "volumes\\[0\\]", "docker_sock"],
    ["devices: [/dev/kvm]", "devices", "devices"],
    ["cap_add: [SYS_ADMIN]", "cap_add", "cap_add"],
    ["volumes: [/etc:/host-etc]", "volumes\\[0\\]", "outside_mounts"],
    ["env_file: [/etc/app.env]", "env_file", "outside_mounts"],
    ["build: { context: ../elsewhere }", "build\\.context", "outside_mounts"],
  ] as const;
  it.each(FEATURES.flatMap(([svc, path, feature]) => [true, false].map((remote) => [svc, path, feature, remote] as const)))(
    "%s (remote %s): refused by env_up naming allow: [%s], and accepted once the project allows it", async (svc, path, feature, remote) => {
      const compose = COMPOSE.replace("postgres: { image: postgres:16 }", `postgres:\n    image: postgres:16\n    ${svc}`);
      const refused = harness({ remote });
      refused.git.write(WT, "compose.yaml", compose);
      await expect(refused.local.up("user:alice", { worktree: WT })).rejects.toMatchObject({
        message: expect.stringMatching(new RegExp(`services\\.postgres\\.${path}: .*projects\\.shop\\.allow: \\[${feature}\\]`)),
      });
      const allowed = harness({ remote, project: { allow: [feature] } });
      allowed.git.write(WT, "compose.yaml", compose);
      await expect(allowed.local.up("user:alice", { worktree: WT })).resolves.toMatchObject({ phase: expect.any(String) });
    });

  it.each([[true], [false]])("a build secret's file outside the worktree (remote %s) is refused until outside_mounts is allowed", async (remote) => {
    const compose = `${COMPOSE}secrets:\n  npmrc: { file: /home/alice/.npmrc }\n`;
    const refused = harness({ remote });
    refused.git.write(WT, "compose.yaml", compose);
    await expect(refused.local.up("user:alice", { worktree: WT })).rejects.toMatchObject({ message: expect.stringMatching(/secrets\.npmrc\.file .*projects\.shop\.allow: \[outside_mounts\]/) });
    const allowed = harness({ remote, project: { allow: ["outside_mounts"] } });
    allowed.git.write(WT, "compose.yaml", compose);
    await expect(allowed.local.up("user:alice", { worktree: WT })).resolves.toMatchObject({ phase: expect.any(String) });
  });

  it.each([[true], [false]])("with allow: [privileged] (remote %s), the same spec comes up", async (remote) => {
    const h = harness({ remote, project: { allow: ["privileged"] } });
    h.git.write(WT, "compose.yaml", PRIVILEGED);
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const withLifecycle = (lc: string) => SPEC.replace("  project: shop\n", `  project: shop\n  lifecycle: ${lc}\n`);
/** An operator limit and a spec that give an environment 4 hours idle, longer than the 15-minute default. */
const FOUR_HOURS_IDLE = { project: { lifecycle: { maxIdleTtlMs: 4 * HOUR, maxTtlMs: 3 * DAY, allowOnMaxSleep: false, maxHoldMs: 7 * DAY } } };

async function upWith(h: ReturnType<typeof harness>, spec: string) {
  h.git.write(WT, "compose.env.yaml", spec);
  const st = await h.local.up("user:alice", { worktree: WT });
  await h.executor.drain();
  return st.id;
}

describe("the spec's lifecycle can only shorten the operator's (design §12.1)", () => {
  it("caps a longer idle_ttl and max_ttl at the project's lifecycle defaults, 15 minutes and 3 days", async () => {
    const h = harness();
    const t0 = h.clock.now();
    const id = await upWith(h, withLifecycle("{ idle_ttl: 12h, max_ttl: 10d }"));
    expect((await h.controller.status(id)).deadlines).toMatchObject({ idle: t0 + 15 * 60_000, hard: t0 + 3 * DAY });
  });

  it("applies a shorter idle_ttl and max_ttl as written", async () => {
    const h = harness();
    const t0 = h.clock.now();
    const id = await upWith(h, withLifecycle("{ idle_ttl: 10m, max_ttl: 1d }"));
    expect((await h.controller.status(id)).deadlines).toMatchObject({ idle: t0 + 10 * 60_000, hard: t0 + DAY });
  });

  it.each([
    ["5m", "keeps it", 5 * 60_000],
    ["1h", "caps it at 15 minutes", 15 * 60_000],
  ] as const)("under the 15-minute default, a spec's idle_ttl: %s %s", async (idleTtl, _, ms) => {
    const h = harness();
    const t0 = h.clock.now();
    const id = await upWith(h, withLifecycle(`{ idle_ttl: ${idleTtl} }`));
    expect((await h.controller.status(id)).deadlines.idle).toBe(t0 + ms);
  });

  it("applies the longer values when projects.<p>.lifecycle allows them", async () => {
    const h = harness({ project: { lifecycle: { maxIdleTtlMs: 12 * HOUR, maxTtlMs: 10 * DAY, allowOnMaxSleep: false, maxHoldMs: 7 * DAY } } });
    const t0 = h.clock.now();
    const id = await upWith(h, withLifecycle("{ idle_ttl: 12h, max_ttl: 10d }"));
    expect((await h.controller.status(id)).deadlines).toMatchObject({ idle: t0 + 12 * HOUR, hard: t0 + 10 * DAY });
  });

  it.each([
    [false, "destroyed"],
    [true, "sleeping"],
  ] as const)("on_max: sleep with allow_on_max_sleep %s: past max_ttl the env is %s", async (allowOnMaxSleep, phase) => {
    const h = harness({ project: { lifecycle: { maxIdleTtlMs: 4 * HOUR, maxTtlMs: 3 * DAY, allowOnMaxSleep, maxHoldMs: 7 * DAY } } });
    const id = await upWith(h, withLifecycle("{ max_ttl: 1d, on_max: sleep }"));
    for (const step of [3, 6, 9, 12, 15, 18, 21, 24]) {
      h.clock.advance(3 * HOUR);
      if (step < 24) await h.controller.touch(id);
      await h.controller.tick();
      await h.executor.drain();
      if (step < 24) expect((await h.controller.status(id)).phase).toBe("ready");
    }
    h.clock.advance(60_000);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(id)).phase).toBe(phase);
  });
});

describe("env_extend (design §12.1)", () => {
  it("pushes the idle deadline to the hours asked for from now, when that is within the idle TTL", async () => {
    const h = harness(FOUR_HOURS_IDLE);
    const id = await upWith(h, withLifecycle("{ idle_ttl: 4h }"));
    const extend = async (hours: number) => (await h.api.handle(h.admin, "env.extend", { env: id, hours }) as { deadlines: { idle: number } }).deadlines.idle;
    h.clock.advance(3 * HOUR);
    expect(await extend(2)).toBe(h.clock.now() + 2 * HOUR);
    expect(await extend(3)).toBe(h.clock.now() + 3 * HOUR);
    // Right after other activity, whose idle deadline is a full idle TTL out, the hours asked for still win.
    await h.api.handle(h.admin, "env.status", { env: id });
    expect((await h.controller.status(id)).deadlines.idle).toBe(h.clock.now() + 4 * HOUR);
    expect(await extend(1)).toBe(h.clock.now() + HOUR);
  });

  it("pushes the idle deadline to 4 hours from now by default", async () => {
    const h = harness(FOUR_HOURS_IDLE);
    const id = await upWith(h, withLifecycle("{ idle_ttl: 4h }"));
    h.clock.advance(HOUR);
    const st = await h.api.handle(h.admin, "env.extend", { env: id }) as { deadlines: { idle: number } };
    expect(st.deadlines.idle).toBe(h.clock.now() + 4 * HOUR);
  });

  it("gets 15 minutes from now by default under the default idle TTL", async () => {
    const h = harness();
    const id = await upWith(h, SPEC);
    h.clock.advance(10 * 60_000);
    const st = await h.api.handle(h.admin, "env.extend", { env: id }) as { deadlines: { idle: number } };
    expect(st.deadlines.idle).toBe(h.clock.now() + 15 * 60_000);
  });

  it("asks for more hours than the idle TTL, and gets the idle TTL from now", async () => {
    const h = harness(FOUR_HOURS_IDLE);
    const id = await upWith(h, withLifecycle("{ idle_ttl: 1h }"));
    h.clock.advance(30 * 60_000);
    const st = await h.api.handle(h.admin, "env.extend", { env: id, hours: 10 }) as { deadlines: { idle: number } };
    expect(st.deadlines.idle).toBe(h.clock.now() + HOUR);
    expect((await h.controller.status(id)).deadlines.idle).toBe(h.clock.now() + HOUR);
  });

  it("never passes the hard deadline, unless the operator set keep", async () => {
    const h = harness(FOUR_HOURS_IDLE);
    const t0 = h.clock.now();
    const id = await upWith(h, withLifecycle("{ idle_ttl: 4h, max_ttl: 2h }"));
    h.clock.advance(HOUR);
    expect((await h.api.handle(h.admin, "env.extend", { env: id }) as { deadlines: { idle: number } }).deadlines.idle).toBe(t0 + 2 * HOUR);
    await h.api.handle(h.admin, "admin.keep", { env: id, keep: true });
    expect((await h.api.handle(h.admin, "env.extend", { env: id }) as { deadlines: { idle: number } }).deadlines.idle).toBe(h.clock.now() + 4 * HOUR);
  });
});

describe("limits in the control plane (design §8.5)", () => {
  it("a provision over max_active_envs waits queued with not_before, env_status says why, and it runs once a slot frees", async () => {
    const h = harness({ limits: { maxActiveEnvs: 1, maxLocalEnvs: 4 } });
    const first = await h.local.up("user:alice", { worktree: WT, name: "first" });
    await h.executor.drain();
    expect((await h.controller.status(first.id)).phase).toBe("ready");
    const second = await h.local.up("user:alice", { worktree: WT, name: "second" });
    await h.executor.drain();
    const job = h.store.activeJob(second.id)!;
    expect([job.kind, job.state]).toEqual(["provision", "queued"]);
    expect(job.not_before).toBeGreaterThan(h.clock.now());
    expect(await h.controller.status(second.id)).toMatchObject({ phase: "provisioning", waiting: "waiting for capacity: 1 active envs (limits.max_active_envs)" });
    await h.controller.down(first.id);
    await h.executor.drain();
    h.clock.advance(job.not_before! - h.clock.now());
    await h.controller.tick();
    await h.executor.drain();
    expect(await h.controller.status(second.id)).toMatchObject({ phase: "ready" });
    expect((await h.controller.status(second.id)).waiting ?? "").not.toMatch(/capacity/);
  });

  it("a build over max_parallel_builds waits queued with not_before, and env_status says why", async () => {
    const h = harness({ images: { maxParallelBuilds: 1 } });
    h.imageBuilder.holdAll = true; // the first build runs until released
    const st = await h.local.up("user:alice", { worktree: WT });
    h.executor.start();
    try {
      const jobs = () => h.store.db.prepare("SELECT state, not_before FROM jobs WHERE kind = 'image_build'").all() as { state: string; not_before: number | null }[];
      const end = Date.now() + 5_000;
      while (!(jobs().length === 3 && jobs().filter((j) => j.state === "queued" && j.not_before !== null && j.not_before > h.clock.now()).length === 2) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // The env's build step holds no slot itself: it waits on its image builds, and says why the next one waits.
      expect(jobs().map((j) => j.state).sort()).toEqual(["queued", "queued", "running"]);
      expect(await h.controller.status(st.id)).toMatchObject({ phase: "building", waiting: "waiting for a build slot (1 running, max_parallel_builds 1)" });
    } finally {
      h.imageBuilder.holdAll = false;
      for (const b of h.imageBuilder.builds) h.imageBuilder.release(b.buildId);
      // Past each held build's not_before in turn, so the step can finish.
      const end = Date.now() + 5_000;
      while ((await h.controller.status(st.id)).phase !== "ready" && Date.now() < end) {
        h.clock.advance(11_000);
        await new Promise((r) => setTimeout(r, 50));
      }
      await h.executor.stop();
    }
  });
});

describe("the free-memory guard (design §8.5)", () => {
  const docker = { run: async () => ({ code: 0, stdout: "29.1.3", stderr: "", truncated: false }) };
  const hostWith = (freeGb: number) => new LocalHost({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), minFreeMemGb: 8, freeMem: () => freeGb * 1024 ** 3, transport: docker as never });
  const spec = { envId: "env_1", slug: "s", project: "shop" } as never;

  it("refuses a local env with a retryable capacity error naming limits.local.min_free_mem_gb while less memory is free", async () => {
    await expect(hostWith(7.9).ensureHost(spec)).rejects.toMatchObject({
      error: { code: "capacity", retryable: true, message: expect.stringMatching(/7\.9 GB .*need 8 GB \(limits\.local\.min_free_mem_gb\)/) },
    });
  });

  it("lets it through once that much is free", async () => {
    await expect(hostWith(8).ensureHost(spec)).resolves.toMatchObject({ id: "env_1" });
  });

  const GB = 1024 ** 3;
  const WAITING = "waiting for memory: 2.0 GB free; local envs need 8 GB (limits.local.min_free_mem_gb)";

  it("holds a local env's provision queued, with env_status saying why, for as long as memory is short, and brings it up once memory frees", async () => {
    let free = 2;
    const h = harness({ limits: { minFreeMemGb: 8 }, freeMem: () => free * GB });
    const st = await h.local.up("user:alice", { worktree: WT });
    // Well past every retry a failing provision would get: the job is held, never attempted, never failed.
    for (let i = 0; i < 30; i++) {
      await h.executor.drain();
      h.clock.advance(ADMIT_RETRY_MS);
      await h.controller.tick();
    }
    const job = h.store.activeJob(st.id)!;
    expect([job.kind, job.state, job.attempts]).toEqual(["provision", "queued", 0]);
    expect(await h.controller.status(st.id)).toMatchObject({ phase: "provisioning", waiting: WAITING });
    free = 9;
    h.clock.advance(ADMIT_RETRY_MS);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("holds a sleeping local env's wake the same way", async () => {
    let free = 16;
    const h = harness({ limits: { minFreeMemGb: 8 }, freeMem: () => free * GB });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    free = 2;
    await h.controller.wake(st.id);
    await h.executor.drain();
    const job = h.store.activeJob(st.id)!;
    expect([job.kind, job.state, job.attempts]).toEqual(["wake", "queued", 0]);
    expect((await h.controller.status(st.id)).waiting).toBe(WAITING);
    free = 9;
    h.clock.advance(ADMIT_RETRY_MS);
    await h.controller.tick();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("never holds a remote env for this machine's memory", async () => {
    const h = harness({ remote: true, limits: { minFreeMemGb: 8 }, freeMem: () => 1 * GB });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });
});

describe("limits in the executor (design §8.5)", () => {
  it("fails a provision past the operator profile's max_active_envs with a policy error, whatever the control plane asked", async () => {
    const h = harness({ limits: { maxActiveEnvs: 12, maxLocalEnvs: 12 }, executorLimits: { maxActiveEnvs: 1, maxLocalEnvs: 12 } });
    const first = await h.local.up("user:alice", { worktree: WT, name: "first" });
    await h.executor.drain();
    expect((await h.controller.status(first.id)).phase).toBe("ready");
    const second = await h.local.up("user:alice", { worktree: WT, name: "second" });
    await h.executor.drain();
    expect(await h.controller.status(second.id)).toMatchObject({
      phase: "failed", lastError: { code: "policy", message: expect.stringMatching(/1 active envs \(limits\.max_active_envs\)/) },
    });
    expect(h.runtime.calls.filter((c) => c.method === "ensureHost").map((c) => (c.args[0] as { envId: string }).envId)).toEqual([first.id]);
  });

  it("holds local envs to limits.local.max_envs as well", async () => {
    const h = harness({ limits: { maxActiveEnvs: 12, maxLocalEnvs: 12 }, executorLimits: { maxActiveEnvs: 12, maxLocalEnvs: 1 } });
    await h.local.up("user:alice", { worktree: WT, name: "first" });
    await h.executor.drain();
    const second = await h.local.up("user:alice", { worktree: WT, name: "second" });
    await h.executor.drain();
    expect((await h.controller.status(second.id)).lastError).toMatchObject({ code: "policy", message: expect.stringMatching(/limits\.local\.max_envs/) });
  });

  it("counts a local env by its running containers' pixie.env label", async () => {
    const runs: string[][] = [];
    const t = { run: async (argv: string[]) => (runs.push(argv), { code: 0, stdout: "env_a\nenv_b\nenv_a\n", stderr: "", truncated: false }) };
    const host = new LocalHost({ envsDir: "/tmp/x", transport: t as never });
    expect(await host.liveHosts()).toEqual(["env_a", "env_b"]);
    expect(runs).toEqual([["docker", "ps", "--filter", "label=pixie.env", "--format", '{{.Label "pixie.env"}}']]);
  });
});
