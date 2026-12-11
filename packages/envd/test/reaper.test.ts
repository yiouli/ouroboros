import { describe, expect, it } from "vitest";
import { globMatch, orphanBuilderVolumes, planReap, sweptEnvs, type ManagedInstance, type ReapEnv } from "../src/control/reaper.js";
import { DEFAULT_LIFECYCLE_LIMITS } from "../src/control/ttl.js";
import { COMPOSE, harness, jobKinds, SPEC, WT } from "./fakes.js";

const NOW = Date.UTC(2026, 9, 8);
const DAY = 86_400_000;
const policy = { protect: ["nightly-*"], keepTag: "Keep", stoppedOlderThanDays: 7, orphanGraceMs: 3_600_000 };
const inst = (id: string, o: Partial<ManagedInstance> = {}): ManagedInstance => ({ id, state: "running", tags: { "pixie:managed": "true" }, launchedAt: NOW - DAY, ...o });
const env = (id: string, o: Partial<ReapEnv> = {}): ReapEnv => ({ id, name: null, slug: `feat-${id}`, phase: "ready", instanceId: `i-${id}`, keep: false, ...o });

describe("reaper decisions (design §8.3)", () => {
  it.each<[string, ManagedInstance[], ReapEnv[], Record<string, number>, object]>([
    ["leaves an env's own instance alone", [inst("i-a")], [env("a")], {}, {}],
    ["stops a running orphan", [inst("i-x")], [], {}, { stop: [{ id: "i-x", reason: "orphan: no env record" }], orphans: ["i-x"] }],
    ["stops the instance of a destroyed env", [inst("i-a")], [env("a", { phase: "destroyed" })], {}, { stop: [{ id: "i-a", reason: "orphan: no env record" }], orphans: ["i-a"] }],
    ["waits out the grace period before terminating a stopped orphan", [inst("i-x", { state: "stopped" })], [], { "i-x": NOW - 60_000 }, { orphans: ["i-x"] }],
    ["terminates a stopped orphan past its grace period", [inst("i-x", { state: "stopped" })], [], { "i-x": NOW - 2 * 3_600_000 }, { terminate: [{ id: "i-x", reason: "orphan past its grace period" }], orphans: ["i-x"] }],
    ["skips anything tagged Keep", [inst("i-x", { tags: { Keep: "" } })], [], {}, { skipped: [{ id: "i-x", reason: "tagged Keep" }] }],
    ["skips protected names", [inst("i-x", { tags: { Name: "pixie-nightly-e2e-1a2b" } })], [], {}, { skipped: [{ id: "i-x", reason: "protected name" }] }],
    ["destroys an env asleep longer than stopped_older_than_days", [inst("i-a", { state: "stopped", stoppedAt: NOW - 8 * DAY })], [env("a", { phase: "sleeping" })], {}, { destroyEnvs: [{ envId: "a", reason: "asleep longer than 7 days" }] }],
    ["keeps a recent sleeper", [inst("i-a", { state: "stopped", stoppedAt: NOW - 2 * DAY })], [env("a", { phase: "sleeping" })], {}, {}],
    ["destroys an old sleeper even when the operator marked it keep (design Part 1.4)", [inst("i-a", { state: "stopped", stoppedAt: NOW - 30 * DAY })], [env("a", { phase: "sleeping", keep: true })], {}, { destroyEnvs: [{ envId: "a", reason: "asleep longer than 7 days" }] }],
    ["keeps a kept env that is awake", [inst("i-a", { state: "running" })], [env("a", { phase: "ready", keep: true })], {}, {}],
    ["skips an instance still bootstrapping for its env", [inst("i-new", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "provisioning", instanceId: null })], {}, { skipped: [{ id: "i-new", reason: "provisioning for a" }] }],
    ["stops an instance tagged with a destroyed env", [inst("i-old", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "destroyed", instanceId: null })], {}, { stop: [{ id: "i-old", reason: "orphan: no env record" }], orphans: ["i-old"] }],
    ["stops a stale instance of an env that has another one", [inst("i-1", { tags: { "pixie:managed": "true", "pixie:env": "a" } }), inst("i-2")], [env("a", { instanceId: "i-2", keep: true })], {}, { stop: [{ id: "i-1", reason: "orphan: no env record" }], orphans: ["i-1"] }],
    ["skips the replacement an env is bootstrapping after its recorded instance went away", [inst("i-2", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "provisioning", instanceId: "i-1" })], {}, { skipped: [{ id: "i-2", reason: "provisioning for a" }] }],
    ["skips the VM a wake is restoring from a snapshot while the recorded instance is gone (GH-676)", [inst("i-a", { state: "terminated", tags: { "pixie:managed": "true", "pixie:env": "a" } }), inst("i-new", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "waking", instanceId: "i-a" })], {}, { skipped: [{ id: "i-new", reason: "waking for a" }] }],
    ["stops an extra instance tagged with a waking env whose recorded instance is alive", [inst("i-a", { state: "stopped", tags: { "pixie:managed": "true", "pixie:env": "a" } }), inst("i-x", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "waking", instanceId: "i-a" })], {}, { stop: [{ id: "i-x", reason: "orphan: no env record" }], orphans: ["i-x"] }],
    ["stops the instance of an env that failed before recording it", [inst("i-1", { tags: { "pixie:managed": "true", "pixie:env": "a" } })], [env("a", { phase: "failed", instanceId: null })], {}, { stop: [{ id: "i-1", reason: "orphan: no env record" }], orphans: ["i-1"] }],
    ["keeps a protected old sleeper", [inst("i-a", { state: "stopped", stoppedAt: NOW - 30 * DAY })], [env("a", { phase: "sleeping", name: "nightly-e2e" })], {}, { skipped: [{ id: "i-a", reason: "protected name" }] }],
  ])("%s", (_, instances, envs, firstSeen, want) => {
    expect(planReap(instances, envs, NOW, policy, firstSeen)).toEqual({ destroyEnvs: [], stop: [], terminate: [], skipped: [], orphans: [], orphanVolumes: [], swept: [], ...want });
  });

  it("leaves another project's instances to that project's scan, and reaps those of projects no scan covers", () => {
    const tag = (project: string) => ({ "pixie:managed": "true", "pixie:project": project, "pixie:env": "b" });
    const other = inst("i-b", { tags: tag("billing") });
    const gone = inst("i-g", { tags: tag("retired") });
    const untagged = inst("i-x");
    const plan = planReap([other, gone, untagged], [], NOW, policy, {}, { project: "shop", covered: new Set(["shop", "billing"]) });
    expect(plan.stop.map((x) => x.id)).toEqual(["i-g", "i-x"]);
    expect(plan.orphans).toEqual(["i-g", "i-x"]);
  });

  it("leaves the builder VM, which has no env record (BLD-11)", () => {
    const builder = inst("i-b", { tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:role": "builder" } });
    expect(planReap([builder, inst("i-x")], [], NOW, policy, {})).toMatchObject({ stop: [{ id: "i-x" }], skipped: [{ id: "i-b", reason: "the builder VM" }], orphans: ["i-x"] });
    expect(planReap([{ ...builder, state: "stopped" }], [], NOW, policy, { "i-b": NOW - 30 * DAY })).toMatchObject({ terminate: [], skipped: [{ id: "i-b" }] });
  });

  it("reports builder volumes no builders row names, and never the one that is named (BLD-11)", () => {
    const vols = [{ id: "vol-live", state: "in-use", az: "a", sizeGb: 500 }, { id: "vol-old", state: "available", az: "b", sizeGb: 500 }];
    expect(orphanBuilderVolumes(vols, new Set(["vol-live"]))).toEqual([{ id: "vol-old", az: "b", sizeGb: 500, reason: expect.stringMatching(/no builders row names; kept/) }]);
  });

  it("globs", () => {
    expect(globMatch("nightly-*", "nightly-e2e")).toBe(true);
    expect(globMatch("nightly-*", "xnightly-e2e")).toBe(false);
  });
});

describe("reaper in the control plane", () => {
  it("finds a tagged orphan with no database row, stops it, then terminates it after the grace period (acceptance 7)", async () => {
    const h = harness({ remote: true });
    h.runtime.cloud.set("i-orphan", { id: "i-orphan", state: "running", tags: { "pixie:managed": "true", "pixie:machine": "m1" }, launchedAt: h.clock.now() });
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get("i-orphan")!.state).toBe("stopped");
    h.clock.advance(30 * 60_000);
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get("i-orphan")!.state).toBe("stopped");
    h.clock.advance(31 * 60_000);
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get("i-orphan")!.state).toBe("terminated");
    expect(h.store.audit().filter((a) => a.actor === "reaper").map((a) => a.action)).toEqual(["terminate", "stop"]);
  });

  it("records as orphans only what the plan classed as orphans, so a bootstrapping VM's grace starts when it's orphaned", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    // the env mid-provisioning: its VM is tagged with it, but its instance id isn't recorded yet
    h.runtime.cloud.set("i-boot", { id: "i-boot", state: "running", tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": st.id }, launchedAt: h.clock.now() });
    h.store.updateEnv(st.id, { phase: "provisioning", handle: null }, h.clock.now());
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get("i-boot")!.state).toBe("running");
    expect(h.store.resourceFirstSeen("aws", "ec2-instance", "i-boot")).toBeUndefined();
  });

  it("leaves each configured project's VMs to its own scan, whatever profile it uses, and reaps a removed project's", async () => {
    const BWT = "/work/billing-main";
    const billing = { name: "billing", repo: BWT, runtimes: { default: "ec2", allowed: ["ec2"], params: { ec2: { instance_type: "t3.large", region: "us-west-2" } } }, secrets: {}, allow: [], lifecycle: DEFAULT_LIFECYCLE_LIMITS };
    const h = harness({ remote: true, extraProjects: [billing] });
    h.git.addRepo(BWT, { "compose.env.yaml": SPEC.replace("project: shop", "project: billing"), "compose.yaml": COMPOSE, "api/index.ts": "v1", "api/Dockerfile": "FROM node", "web/page.tsx": "v1", "web/Dockerfile": "FROM node" });
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    // billing's VM: its env is billing's, so billing's own scan finds it live
    const b = await h.local.up("user:alice", { worktree: BWT });
    await h.executor.drain();
    const vms = () => [...h.runtime.cloud.values()].map((i) => [i.tags["pixie:project"], i.state]).sort();
    expect(vms()).toEqual([["billing", "running"], ["shop", "running"]]);
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(vms()).toEqual([["billing", "running"], ["shop", "running"]]);
    // billing leaves the configuration: shop's scan reaps its VM
    h.projects.length = 0;
    h.store.updateEnv(b.id, { phase: "destroyed" }, h.clock.now());
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(vms()).toEqual([["billing", "stopped"], ["shop", "running"]]);
  });

  it("leaves the builder and its data volume, and reports an orphaned builder volume without deleting it (BLD-11)", async () => {
    const h = harness({ remote: true });
    const tags = { "pixie:managed": "true", "pixie:machine": "m1", "pixie:role": "builder" };
    h.runtime.cloud.set("i-builder", { id: "i-builder", state: "running", tags, launchedAt: h.clock.now() });
    h.runtime.volumes.set("vol-live", { id: "vol-live", state: "in-use", az: "us-west-2a", sizeGb: 500, tags });
    h.runtime.volumes.set("vol-old", { id: "vol-old", state: "available", az: "us-west-2b", sizeGb: 500, tags });
    h.store.putBuilder("m1", { region: "us-west-2", instanceId: "i-builder", volumeId: "vol-live", az: "us-west-2a", instanceType: "m7i.4xlarge", sshDir: "/x" }, h.clock.now());
    h.executor.start();
    const r = (await h.api.handle(h.admin, "admin.reap", {})) as { scans: { plan: { skipped: unknown[]; orphanVolumes: unknown[]; stop: unknown[] } }[] };
    await h.executor.stop();
    expect(r.scans[0]!.plan.skipped).toEqual([{ id: "i-builder", reason: "the builder VM" }]);
    expect(r.scans[0]!.plan.stop).toEqual([]);
    expect(r.scans[0]!.plan.orphanVolumes).toEqual([expect.objectContaining({ id: "vol-old" })]);
    h.clock.advance(2 * 3_600_000);
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect(h.runtime.cloud.get("i-builder")!.state).toBe("running");
    expect([...h.runtime.volumes.keys()]).toEqual(["vol-live", "vol-old"]);
  });

  it("still stops orphans and destroys long sleepers when envd's role can't list volumes, as without --builder (REAP-1, REAP-2)", async () => {
    const h = harness({ remote: true });
    const denied = Object.assign(new Error("You are not authorized to perform this operation. User is not authorized to perform: ec2:DescribeVolumes"), { name: "UnauthorizedOperation" });
    h.runtime.fail.builderVolumes = () => denied;
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    h.runtime.cloud.set("i-orphan", { id: "i-orphan", state: "running", tags: { "pixie:managed": "true", "pixie:machine": "m1" }, launchedAt: h.clock.now() });
    h.clock.advance(8 * 86_400_000);
    h.store.updateEnv(st.id, { hard_deadline: null }, h.clock.now()); // isolate the reaper from max_ttl
    h.executor.start();
    const r = (await h.api.handle(h.admin, "admin.reap", {})) as { scans: { state: string; plan: { stop: unknown[]; destroyEnvs: unknown[]; orphanVolumes: unknown[] } | null }[] };
    await h.executor.drain();
    await h.executor.stop();
    expect(h.runtime.count("builderVolumes")).toBeGreaterThan(0);
    expect(r.scans[0]!.state).toBe("succeeded");
    expect(r.scans[0]!.plan!.orphanVolumes).toEqual([]);
    expect(h.runtime.cloud.get("i-orphan")!.state).toBe("stopped");
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
  });

  it("leaves live envs' instances alone and destroys a long sleeper through the normal destroy path", async () => {
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    h.clock.advance(8 * 86_400_000);
    h.store.updateEnv(st.id, { hard_deadline: null }, h.clock.now()); // isolate the reaper from max_ttl
    await h.controller.scheduleReap();
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
    expect(jobKinds(h.store, st.id).at(-1)).toBe("destroy");
  });

  it("runs from the daemon tick every 30 minutes and through admin.reap", async () => {
    const h = harness({ remote: true });
    await h.controller.tick();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(1);
    await h.executor.drain();
    await h.controller.tick();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(0);
    h.clock.advance(29 * 60_000);
    await h.controller.tick();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(0);
    h.clock.advance(60_000);
    await h.controller.tick();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(1);
    await h.executor.drain();
    h.executor.start();
    const r = (await h.api.handle(h.admin, "admin.reap", {})) as { scans: { state: string; plan: unknown }[] };
    await h.executor.stop();
    expect(r.scans).toEqual([{ project: "shop", state: "succeeded", plan: { destroyEnvs: [], stop: [], terminate: [], skipped: [], orphans: [], orphanVolumes: [], swept: [] }, error: null }]);
  });

  it("skips the tick's scans while the control plane says none could find anything, asking again a minute later", async () => {
    let due = false, asked = 0;
    const h = harness({ remote: true, reapDue: async () => { asked++; return due; } });
    await h.controller.tick();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(0);
    expect(asked).toBe(1);
    // Ticks inside the minute don't ask again.
    h.clock.advance(30_000);
    await h.controller.tick();
    expect(asked).toBe(1);
    h.clock.advance(30_000);
    due = true;
    await h.controller.tick();
    expect(asked).toBe(2);
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(1);
  });

  it("admin.reap waits for a scan already in flight, such as the one envd starts with, and reports its plan", async () => {
    const h = harness({ remote: true });
    await h.controller.scheduleReap();
    expect(h.store.jobsFor("reap:shop:ec2", ["queued"])).toHaveLength(1);
    h.executor.start();
    const r = (await h.api.handle(h.admin, "admin.reap", {})) as { scans: { state: string; plan: unknown }[] };
    await h.executor.stop();
    expect(r.scans).toEqual([{ project: "shop", state: "succeeded", plan: expect.objectContaining({ swept: [] }), error: null }]);
    expect(h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'reap_scan'").get()).toEqual({ n: 1 });
  });
});

describe("envs the account sweeper removed (RST-1)", () => {
  const env = (o: Partial<ReapEnv> = {}): ReapEnv => ({ id: "env_1", name: null, slug: "s", phase: "ready", instanceId: "i-gone", keep: false, ...o });
  const snap = (state: string, expires = "2026-11-01T12:00:00Z", envId = "env_1") => ({ id: `snap-${state}`, state, tags: { "pixie:env": envId, "pixie:expires": expires } });

  it("sleeps an env whose VM is gone on its completed snapshot, until the snapshot's own hold runs out", () => {
    expect(sweptEnvs([], [env()], [snap("completed")], NOW)).toEqual([{ envId: "env_1", snapshot: { id: "snap-completed", restorableUntil: Date.parse("2026-11-01T12:00:00Z") } }]);
    // A sleeping env, whose stopped VM the sweeper removed, too.
    expect(sweptEnvs([], [env({ phase: "sleeping" })], [snap("completed")], NOW)).toHaveLength(1);
  });

  it("destroys one whose VM and snapshot are both gone, and one whose snapshot ran out after it slept on it", () => {
    expect(sweptEnvs([], [env()], [snap("completed", undefined, "env_other")], NOW)).toEqual([{ envId: "env_1", snapshot: null }]);
    expect(sweptEnvs([], [env({ phase: "sleeping", snapshotId: "snap-old" })], [], NOW)).toEqual([{ envId: "env_1", snapshot: null }]);
    expect(sweptEnvs([], [env({ phase: "sleeping", snapshotId: "snap-completed" })], [snap("completed")], NOW)).toEqual([]);
  });

  it("decides nothing for an env whose VM is there, a replacement is booting, a job is in flight, or the snapshot is still pending", () => {
    const vm = (id: string, state: string, envId = "env_1"): ManagedInstance => ({ id, state, tags: { "pixie:env": envId }, launchedAt: 0 });
    expect(sweptEnvs([vm("i-gone", "stopped")], [env()], [], NOW)).toEqual([]);
    expect(sweptEnvs([vm("i-new", "pending")], [env()], [], NOW)).toEqual([]);
    expect(sweptEnvs([], [env({ busy: true })], [], NOW)).toEqual([]);
    expect(sweptEnvs([], [env({ phase: "provisioning" }), env({ id: "env_2", instanceId: null })], [], NOW)).toEqual([]);
    expect(sweptEnvs([], [env()], [snap("pending")], NOW)).toEqual([]);
    // A terminated VM is gone.
    expect(sweptEnvs([vm("i-gone", "terminated")], [env()], [snap("completed")], NOW)).toHaveLength(1);
  });
});
