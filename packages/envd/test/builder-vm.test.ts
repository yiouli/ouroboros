/**
 * The builder VMs (design §5.7 The builder VM, Capacity; GH-983): one fresh VM per build, with only a root disk,
 * tagged with its build, found again by that tag, terminated when the build ends, and launched as another type of
 * its family or in another zone on a capacity error. EC2 is a fake; ssh-keygen is real.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExecResult } from "../src/protocol/types.js";
import type { SecretFiles, StepContext } from "../src/runtime/types.js";
import { BUILDER_DEFAULTS, type BuilderParams } from "../src/runtime/ec2/builder-params.js";
import { BuilderPool, BuilderVm, builderDataTags } from "../src/runtime/ec2/builder.js";
import { SdkEc2Api, type Ec2BuilderApi, type InstanceInfo, type InstanceTypeInfo, type LaunchRequest, type VolumeInfo } from "../src/runtime/ec2/ec2-api.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";
import type { SweeperGuard } from "../src/runtime/ec2/sweeper-state.js";

const capacity = (what: string) => Object.assign(new Error(`no capacity for ${what}`), { name: "InsufficientInstanceCapacity" });

class FakeBuilderApi implements Ec2BuilderApi {
  instances = new Map<string, InstanceInfo & { subnet: string }>();
  volumes = new Map<string, VolumeInfo>();
  launches: LaunchRequest[] = [];
  /** `type@az` pairs with no capacity; `type` alone means none in any zone. */
  noCapacity = new Set<string>();
  /** As AWS does: a terminated instance shuts down for this many describes, its data volume still attached. */
  shutdownDescribes = 0;
  deletedVolumes: string[] = [];
  private shuttingDown = new Map<string, number>();
  zones: Record<string, string> = { "subnet-a": "us-east-2a", "subnet-b": "us-east-2b" };
  family: InstanceTypeInfo[] = [
    { type: "m7i.2xlarge", vcpus: 8, memoryGb: 32 }, { type: "m7i.4xlarge", vcpus: 16, memoryGb: 64 }, { type: "m7i.8xlarge", vcpus: 32, memoryGb: 128 },
  ];
  private n = 0;
  private full(type: string, az: string) {
    return this.noCapacity.has(type) || this.noCapacity.has(`${type}@${az}`);
  }
  /** RunInstances' idempotency: a token sent again returns its instance, or is refused when the arguments differ. */
  tokens = new Map<string, { request: LaunchRequest; id: string }>();
  async launch(r: LaunchRequest) {
    this.launches.push(r);
    if (this.full(r.instanceType, this.zones[r.subnetId]!)) throw capacity(r.instanceType);
    const seen = this.tokens.get(r.clientToken);
    if (seen) {
      const { clientToken: _a, ...was } = seen.request, { clientToken: _b, ...now } = r;
      if (JSON.stringify(was) !== JSON.stringify(now)) {
        throw Object.assign(new Error("Arguments on this idempotent request are inconsistent with arguments used in previous request(s)."), { name: "IdempotentParameterMismatch" });
      }
      return seen.id;
    }
    const id = `i-${++this.n}`;
    this.tokens.set(r.clientToken, { request: r, id });
    this.instances.set(id, { id, state: "running", tags: r.tags, launchedAt: this.n, instanceType: r.instanceType, subnet: r.subnetId });
    // The root volume carries the instance's tags, as RunInstances' tag specification gives it; listed first, as AWS may.
    const root: VolumeInfo = { id: `vol-root-${id}`, state: "in-use", az: this.zones[r.subnetId]!, sizeGb: r.rootGb, tags: r.tags, attachedTo: id };
    this.volumes = new Map([[root.id, root], ...this.volumes]);
    return id;
  }
  async describe(ids: string[]) {
    for (const id of ids) {
      const left = this.shuttingDown.get(id);
      if (left === undefined) continue;
      if (left > 0) this.shuttingDown.set(id, left - 1);
      else { this.shuttingDown.delete(id); this.finishTerminate(id); }
    }
    return ids.flatMap((id) => (this.instances.has(id) ? [this.instances.get(id)!] : []));
  }
  async findByTags(tags: Record<string, string>) {
    return [...this.instances.values()].filter((i) => i.state !== "terminated" && Object.entries(tags).every(([k, v]) => i.tags[k] === v));
  }
  async start(id: string) {
    const i = this.instances.get(id)!;
    if (this.full(i.instanceType!, this.zones[i.subnet]!)) throw capacity(i.instanceType!);
    i.state = "running";
  }
  async stop(id: string) {
    this.instances.get(id)!.state = "stopped";
  }
  async terminate(id: string) {
    const i = this.instances.get(id)!;
    if (i.state === "terminated" || i.state === "shutting-down") return;
    if (this.shutdownDescribes > 0) {
      i.state = "shutting-down";
      this.shuttingDown.set(id, this.shutdownDescribes);
      return;
    }
    this.finishTerminate(id);
  }
  private finishTerminate(id: string) {
    this.instances.get(id)!.state = "terminated";
    this.volumes.delete(`vol-root-${id}`);
    for (const v of this.volumes.values()) if (v.attachedTo === id) Object.assign(v, { state: "available", attachedTo: undefined });
  }
  async latestImage() {
    return "ami-ubuntu";
  }
  async inboundRules() {
    return 0;
  }
  async tag(ids: string[], tags: Record<string, string>) {
    for (const id of ids) Object.assign((this.instances.get(id) ?? this.volumes.get(id))!.tags, tags);
  }
  serverTime() {
    return Date.now();
  }
  async describeVolumes(ids: string[]) {
    return ids.flatMap((id) => (this.volumes.has(id) ? [this.volumes.get(id)!] : []));
  }
  async findVolumes(tags: Record<string, string>) {
    return [...this.volumes.values()].filter((v) => Object.entries(tags).every(([k, val]) => v.tags[k] === val));
  }
  async deleteVolume(id: string) {
    const v = this.volumes.get(id);
    if (!v) throw Object.assign(new Error(`The volume '${id}' does not exist.`), { name: "InvalidVolume.NotFound" });
    if (v.attachedTo) throw Object.assign(new Error(`Volume ${id} is currently attached to ${v.attachedTo}`), { name: "VolumeInUse" });
    this.volumes.delete(id);
    this.deletedVolumes.push(id);
  }
  async subnetZones(ids: string[]) {
    return Object.fromEntries(ids.map((s) => [s, this.zones[s]!]));
  }
  async familyTypes() {
    return this.family;
  }

}

/**
 * Real ssh-keygen and mkdir; the builder answers every ssh command as bootstrapped, except `docker info`
 * without sudo, as on a connection opened before user-data added ubuntu to the docker group.
 */
class FakeLocal {
  runs: string[][] = [];
  /** The VM never bootstraps. */
  neverReady = false;
  private real = new LocalTransport();
  async run(argv: string[]): Promise<ExecResult> {
    if (argv[0] === "ssh-keygen" || argv[0] === "mkdir") return this.real.run(argv);
    this.runs.push(argv);
    if (this.neverReady && argv.some((a) => a.includes("bootstrapped"))) return { code: 1, stdout: "", stderr: "", truncated: false };
    if (argv.some((a) => a.includes("docker info") && !a.includes("sudo -n docker info"))) return { code: 1, stdout: "", stderr: "permission denied", truncated: false };
    return { code: 0, stdout: "", stderr: "", truncated: false };
  }
}

const ctx: StepContext = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() };
const params: BuilderParams = {
  region: "us-east-2", instance_type: BUILDER_DEFAULTS.instance_type, root_gb: BUILDER_DEFAULTS.root_gb, abandon_days: 14,
  subnets: ["subnet-a", "subnet-b"], security_group: "sg-b", instance_profile: BUILDER_DEFAULTS.instance_profile, ami: "ami-ubuntu", max_parallel_builds: 2, pool_size: 0,
};
const build = (id: string, deadlineSeconds = 3600) => ({ id, deadlineSeconds });
const live = (api: FakeBuilderApi) => [...api.instances.values()].filter((i) => i.state !== "terminated").map((i) => i.id);

/** Secrets Manager as the account executor keeps key files in it: each secret holds a directory's named files. */
class FakeSecretFiles implements SecretFiles {
  private readonly root = mkdtempSync(join(tmpdir(), "secrets-"));
  private at(name: string) {
    return join(this.root, name.replaceAll("/", "__"));
  }
  has(name: string) {
    return existsSync(this.at(name));
  }
  async restore(name: string, dir: string) {
    if (!this.has(name)) return false;
    mkdirSync(dir, { recursive: true });
    cpSync(this.at(name), dir, { recursive: true, force: false });
    return true;
  }
  async save(name: string, dir: string, files: string[]) {
    mkdirSync(this.at(name), { recursive: true });
    for (const f of files) cpSync(join(dir, f), join(this.at(name), f));
  }
  async remove(name: string) {
    rmSync(this.at(name), { recursive: true, force: true });
  }
}

function setup(api = new FakeBuilderApi(), sweeper?: SweeperGuard, o: { buildersDir?: string; keyFiles?: SecretFiles } = {}) {
  const local = new FakeLocal();
  const vm = new BuilderVm({
    ...(sweeper ? { sweeper } : {}),
    ...(o.keyFiles ? { keyFiles: o.keyFiles } : {}),
    buildersDir: o.buildersDir ?? mkdtempSync(join(tmpdir(), "builders-")), machineId: "m1", api: () => api, local, registry: "123456789012.dkr.ecr.us-east-2.amazonaws.com",
    pollMs: 1, sleep: () => new Promise((r) => setTimeout(r, 1)), bootstrapTimeoutMs: 2_000, controlDir: mkdtempSync(join(tmpdir(), "cm-")),
  });
  return { api, local, vm };
}

describe("a builder VM per build (GH-983)", () => {
  it("is launched fresh for one build: its root disk alone, shut down into termination, tagged with the build and held to its deadline", async () => {
    const { api, vm } = setup();
    const h = await vm.launch(params, build("bld_1"), ctx);
    expect(api.launches).toHaveLength(1);
    const l = api.launches[0]!;
    expect(l).toMatchObject({ instanceType: "m7i.4xlarge", rootGb: 60, subnetId: "subnet-a", securityGroupId: "sg-b", instanceProfile: "pixie-envd-builder", shutdownBehavior: "terminate" });
    expect(l.tags).toMatchObject({ "pixie:managed": "true", "pixie:machine": "m1", "pixie:role": "builder", "pixie:build": "bld_1" });
    // An hour's deadline: the VM shuts itself down 30 minutes after it, and the sweeper's hold ends 30 minutes later still.
    expect(l.userData).toContain('shutdown -h +90 "pixie: the build\'s deadline passed"');
    expect(l.tags["pixie:hold"]).toBe(String(120 * 60));
    expect(Date.parse(l.tags["pixie:expires"]!)).toBeGreaterThan(Date.now() + 119 * 60_000);
    // No data volume is made or attached.
    expect([...api.volumes.keys()].filter((id) => !id.startsWith("vol-root-"))).toEqual([]);
    expect(h).toMatchObject({ region: "us-east-2", az: "us-east-2a", instanceType: "m7i.4xlarge" });
    expect(readFileSync(join(h.sshDir, "config"), "utf8")).toContain(`HostName ${h.instanceId}`);
  });

  it("is one per build: builds at once get VMs of their own, each with SSH files of its own", async () => {
    const { api, vm } = setup();
    const [a, b] = await Promise.all([vm.launch(params, build("bld_a"), ctx), vm.launch(params, build("bld_b"), ctx)]);
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(a.sshDir).not.toBe(b.sshDir);
    expect(readFileSync(join(a.sshDir, "config"), "utf8")).toContain(`HostName ${a.instanceId}`);
    expect(readFileSync(join(b.sshDir, "config"), "utf8")).toContain(`HostName ${b.instanceId}`);
    expect(api.launches.map((l) => l.tags["pixie:build"]).sort()).toEqual(["bld_a", "bld_b"]);
  });

  it("is found again by its build's tag, by a new envd after a restart, and no other build's VM is", async () => {
    const buildersDir = mkdtempSync(join(tmpdir(), "builders-"));
    const api = new FakeBuilderApi();
    const h = await setup(api, undefined, { buildersDir }).vm.launch(params, build("bld_1"), ctx);
    const again = setup(api, undefined, { buildersDir }).vm;
    expect((await again.find(params, "bld_1"))?.instanceId).toBe(h.instanceId);
    expect(await again.find(params, "bld_2")).toBeNull();
    expect(api.launches).toHaveLength(1);
  });

  it("is terminated when its build ends, and its SSH files go with it; a VM already gone is no error", async () => {
    const { api, vm } = setup();
    const h = await vm.launch(params, build("bld_1"), ctx);
    await vm.terminate(h);
    expect(api.instances.get(h.instanceId)!.state).toBe("terminated");
    expect(existsSync(h.sshDir)).toBe(false);
    expect(await vm.find(params, "bld_1")).toBeNull();
    await vm.terminate(h);
  });

  it("is terminated at once when it never becomes ready, instead of waiting for its deadline", async () => {
    const { api, local, vm } = setup();
    local.neverReady = true;
    await expect(vm.launch(params, build("bld_1"), ctx)).rejects.toThrow();
    expect(api.launches).toHaveLength(1);
    expect(live(api)).toEqual([]);
  });

  it("lists the running builders, and terminates them all at once (admin.builderStop)", async () => {
    const { api, vm } = setup();
    await vm.launch(params, build("bld_a"), ctx);
    await vm.launch(params, build("bld_b"), ctx);
    expect((await vm.list(params)).map((i) => i.tags["pixie:build"]).sort()).toEqual(["bld_a", "bld_b"]);
    expect(await vm.terminateAll(params)).toBe(2);
    expect(live(api)).toEqual([]);
    expect(await vm.terminateAll(params)).toBe(0);
  });
});

describe("a builder per organization (docs/hosted-envd-service, the shared cluster)", () => {
  // The executor's key secret, which a new executor process restores each organization's builder keys from.
  const keyFiles = new FakeSecretFiles();
  const forTenant = (api: FakeBuilderApi, tenant: string, registryLogin?: "token") => new BuilderVm({
    keyFiles, buildersDir: mkdtempSync(join(tmpdir(), "builders-")), machineId: "m1", api: () => api, local: new FakeLocal(), registry: "123456789012.dkr.ecr.us-east-2.amazonaws.com",
    pollMs: 1, sleep: () => new Promise((r) => setTimeout(r, 1)), bootstrapTimeoutMs: 2_000, controlDir: mkdtempSync(join(tmpdir(), "cm-")), tenant, ...(registryLogin ? { registryLogin } : {}),
  });
  /** A data volume a kept builder of the model before GH-983 left behind. */
  const oldDisk = (api: FakeBuilderApi, id: string, tenant: string) =>
    api.volumes.set(id, { id, state: "available", az: "us-east-2a", sizeGb: 500, tags: { ...builderDataTags("m1", "us-east-2"), "pixie:tenant": tenant } });

  it("is tagged with its organization, and another organization's builder never finds or lists it", async () => {
    const api = new FakeBuilderApi();
    const a = await forTenant(api, "org_a").launch(params, build("bld_1"), ctx);
    expect(api.launches[0]!.tags["pixie:tenant"]).toBe("org_a");
    expect((await forTenant(api, "org_a").find(params, "bld_1"))?.instanceId).toBe(a.instanceId);
    expect(await forTenant(api, "org_b").find(params, "bld_1")).toBeNull();
    expect(await forTenant(api, "org_b").list(params)).toEqual([]);
  });

  it("is removed when its organization leaves, every VM and any disk a kept builder left, another's kept (#625)", async () => {
    const api = new FakeBuilderApi();
    const a = await forTenant(api, "org_a").launch(params, build("bld_a"), ctx);
    const b = await forTenant(api, "org_b").launch(params, build("bld_b"), ctx);
    oldDisk(api, "vol-old-a", "org_a");
    oldDisk(api, "vol-old-b", "org_b");
    api.shutdownDescribes = 3;
    const beats: number[] = [];
    expect(await forTenant(api, "org_a").remove(params, { ...ctx, heartbeat: async () => { beats.push(1); } })).toEqual({ vms: 1, disks: 1 });
    expect(api.instances.get(a.instanceId)!.state).toBe("terminated");
    expect(api.deletedVolumes).toEqual(["vol-old-a"]);
    expect(beats.length).toBeGreaterThan(0);
    expect(api.instances.get(b.instanceId)!.state).toBe("running");
    expect(api.volumes.has("vol-old-b")).toBe(true);
    // Removing again, as a retried purge does, finds nothing and is no error.
    expect(await forTenant(api, "org_a").remove(params, ctx)).toEqual({ vms: 0, disks: 0 });
  });

  it("sets up no credential helper for its own role when the executor hands it registry tokens", async () => {
    const withRole = new FakeBuilderApi(), withTokens = new FakeBuilderApi();
    await forTenant(withRole, "org_a").launch(params, build("bld_1"), ctx);
    await forTenant(withTokens, "org_a", "token").launch(params, build("bld_1"), ctx);
    expect(withRole.launches[0]!.userData).toContain("ecr-login");
    expect(withTokens.launches[0]!.userData).not.toContain("ecr-login");
  });
});

describe("the pool of stopped builder VMs (GH-983)", () => {
  const keyFiles = new FakeSecretFiles();
  const opts = (api: FakeBuilderApi, local: FakeLocal) => ({
    keyFiles, machineId: "m1", api: () => api, local, registry: "123456789012.dkr.ecr.us-east-2.amazonaws.com",
    pollMs: 1, sleep: () => new Promise<void>((r) => setTimeout(r, 1)), bootstrapTimeoutMs: 2_000, controlDir: mkdtempSync(join(tmpdir(), "cm-")),
  });
  /** One executor: its pool, and a builder per organization drawing on it. */
  function executor(api = new FakeBuilderApi()) {
    const local = new FakeLocal();
    const pool = new BuilderPool(new BuilderVm({ ...opts(api, local), buildersDir: mkdtempSync(join(tmpdir(), "pool-")), keysAs: "pool" }));
    const org = (tenant: string) => new BuilderVm({ ...opts(api, local), buildersDir: mkdtempSync(join(tmpdir(), "builders-")), tenant, pool });
    return { api, local, pool, org };
  }
  const pooled = { ...params, pool_size: 2 };
  const ready = (api: FakeBuilderApi) => [...api.instances.values()].filter((i) => i.tags["pixie:pool"] === "ready" && i.state === "stopped");

  it("fills with VMs that bootstrapped and stopped before any build, held for abandon_days, with no organization or build", async () => {
    const { api, pool } = executor();
    expect(await pool.fill(pooled, ctx)).toBe(2);
    expect(ready(api)).toHaveLength(2);
    for (const i of ready(api)) {
      expect(i.tags["pixie:tenant"]).toBeUndefined();
      expect(i.tags["pixie:build"]).toBeUndefined();
      expect(i.tags).toMatchObject({ "pixie:role": "builder", "pixie:machine": "m1", "pixie:hold": String(14 * 86400) });
    }
    expect(api.launches.every((l) => l.shutdownBehavior === "terminate")).toBe(true);
    // Full already: nothing more is launched.
    expect(await pool.fill(pooled, ctx)).toBe(0);
  });

  it("gives a build a stopped VM of its type: re-tagged for the organization and the build, started, its deadline armed, then refilled", async () => {
    const { api, local, pool, org } = executor();
    await pool.fill(pooled, ctx);
    const was = ready(api).map((i) => i.id);
    const h = await org("org_a").launch(pooled, build("bld_1"), ctx);
    expect(was).toContain(h.instanceId);
    const i = api.instances.get(h.instanceId)!;
    expect(i.state).toBe("running");
    expect(i.tags).toMatchObject({ "pixie:tenant": "org_a", "pixie:build": "bld_1", "pixie:pool": "taken", "pixie:hold": String(120 * 60) });
    expect(Date.parse(i.tags["pixie:expires"]!)).toBeGreaterThan(Date.now() + 119 * 60_000);
    expect(local.runs.some((r) => r.some((a) => a.includes(`shutdown -h +90`)))).toBe(true);
    await pool.settled();
    expect(ready(api)).toHaveLength(2);
    expect(api.launches).toHaveLength(3);
  });

  it("launches a fresh VM when the pool is empty, and fills the pool behind it", async () => {
    const { api, pool, org } = executor();
    const h = await org("org_a").launch(pooled, build("bld_1"), ctx);
    expect(api.instances.get(h.instanceId)!.tags["pixie:pool"]).toBeUndefined();
    await pool.settled();
    expect(ready(api)).toHaveLength(2);
  });

  it("never gives two builds the same VM", async () => {
    const { pool, org } = executor();
    await pool.fill(pooled, ctx);
    const [a, b] = await Promise.all([org("org_a").launch(pooled, build("bld_a"), ctx), org("org_b").launch(pooled, build("bld_b"), ctx)]);
    expect(a.instanceId).not.toBe(b.instanceId);
    await pool.settled();
  });

  it("never gives two builds the same VM while EC2 still reads the first claim's tags as ready", async () => {
    // EC2's tag reads are eventually consistent: the first claim's tags show only after the second build looked.
    const api = new FakeBuilderApi();
    const { pool, org } = executor(api);
    await pool.fill(pooled, ctx);
    const late: [string[], Record<string, string>][] = [];
    const tag = api.tag.bind(api);
    api.tag = async (ids, tags) => void late.push([ids, tags]);
    // And a start takes a moment to show.
    const start = api.start.bind(api);
    api.start = async (id) => {
      await new Promise((r) => setTimeout(r, 20));
      return start(id);
    };
    // Both builds ask at once: the second claim looks before the first VM has started.
    const [a, b] = await Promise.all([org("org_a").launch(pooled, build("bld_a"), ctx), org("org_b").launch(pooled, build("bld_b"), ctx)]);
    for (const [ids, tags] of late) await tag(ids, tags);
    expect(a.instanceId).not.toBe(b.instanceId);
    await pool.settled();
  });

  it("serves a VM of the build's own type only", async () => {
    const { api, pool, org } = executor();
    await pool.fill(pooled, ctx);
    const h = await org("org_a").launch({ ...pooled, instance_type: "m7i.2xlarge" }, build("bld_1"), ctx);
    expect(api.instances.get(h.instanceId)!.tags["pixie:pool"]).toBeUndefined();
    await pool.settled();
  });

  it("is found again after a restart, and terminated through the pool's keys", async () => {
    const { api, pool, org } = executor();
    await pool.fill(pooled, ctx);
    const vm = org("org_a");
    const h = await vm.launch(pooled, build("bld_1"), ctx);
    await pool.settled();
    const again = await vm.find(pooled, "bld_1");
    expect(again).toMatchObject({ instanceId: h.instanceId, sshDir: h.sshDir });
    await vm.terminate(again!);
    expect(api.instances.get(h.instanceId)!.state).toBe("terminated");
  });

  it("is left alone when an organization leaves, and isn't listed as one of its builders", async () => {
    const { api, pool, org } = executor();
    await pool.fill(pooled, ctx);
    expect(await org("org_a").list(pooled)).toEqual([]);
    expect(await org("org_a").remove(pooled, ctx)).toEqual({ vms: 0, disks: 0 });
    expect(ready(api)).toHaveLength(2);
  });

  it("keeps nothing with pool_size 0: each build launches fresh and no VM waits", async () => {
    const { api, pool, org } = executor();
    expect(await pool.fill(params, ctx)).toBe(0);
    await org("org_a").launch(params, build("bld_1"), ctx);
    await pool.settled();
    expect(api.launches).toHaveLength(1);
    expect(ready(api)).toEqual([]);
  });
});

describe("capacity (BLD-2)", () => {
  it("tries another type of the same family when the zone has no capacity for the configured one", async () => {
    const api = new FakeBuilderApi();
    api.noCapacity.add("m7i.4xlarge@us-east-2a");
    const h = await setup(api).vm.launch(params, build("bld_1"), ctx);
    expect(api.launches.map((l) => `${l.instanceType}@${l.subnetId}`)).toEqual(["m7i.4xlarge@subnet-a", "m7i.2xlarge@subnet-a"]);
    expect(h).toMatchObject({ instanceType: "m7i.2xlarge", az: "us-east-2a" });
  });

  it("then launches in another zone when nothing of the family fits", async () => {
    const api = new FakeBuilderApi();
    for (const t of ["m7i.2xlarge", "m7i.4xlarge", "m7i.8xlarge"]) api.noCapacity.add(`${t}@us-east-2a`);
    const h = await setup(api).vm.launch(params, build("bld_1"), ctx);
    expect(api.launches.map((l) => l.subnetId)).toEqual(["subnet-a", "subnet-a", "subnet-a", "subnet-b"]);
    expect(h).toMatchObject({ az: "us-east-2b", instanceType: "m7i.4xlarge" });
  });

  it("fails as a retryable capacity error when no zone has room", async () => {
    const api = new FakeBuilderApi();
    for (const t of ["m7i.2xlarge", "m7i.4xlarge", "m7i.8xlarge"]) api.noCapacity.add(t);
    await expect(setup(api).vm.launch(params, build("bld_1"), ctx)).rejects.toMatchObject({ error: { code: "capacity", retryable: true } });
  });
});

describe("the SDK's launch (GH-983)", () => {
  it("asks for an instance-initiated shutdown to terminate a builder, and to stop anything else", async () => {
    const sdk = new SdkEc2Api({ region: "us-east-2" });
    const inputs: Record<string, any>[] = [];
    (sdk as unknown as { client: { send: (c: { input: unknown }) => Promise<unknown> } }).client.send = async (c) => {
      inputs.push(c.input as Record<string, any>);
      return { Instances: [{ InstanceId: "i-1" }] };
    };
    const req: LaunchRequest = { clientToken: "t", imageId: "ami", instanceType: "t3.large", subnetId: "s", securityGroupId: "sg", instanceProfile: "p", rootGb: 60, userData: "", tags: {} };
    await sdk.launch({ ...req, shutdownBehavior: "terminate" });
    await sdk.launch(req);
    expect(inputs.map((i) => i.InstanceInitiatedShutdownBehavior)).toEqual(["terminate", "stop"]);
  });
});

describe("deleting a volume (#625)", () => {
  it("sends DeleteVolume, and takes a volume that is already gone as deleted", async () => {
    const sdk = new SdkEc2Api({ region: "us-east-2" });
    const inputs: Record<string, any>[] = [];
    (sdk as unknown as { client: { send: (c: { input: unknown }) => Promise<unknown> } }).client.send = async (c) => {
      inputs.push(c.input as Record<string, any>);
      if ((c.input as { VolumeId?: string }).VolumeId === "vol-gone") throw Object.assign(new Error("gone"), { name: "InvalidVolume.NotFound" });
      return {};
    };
    await sdk.deleteVolume("vol-1");
    await sdk.deleteVolume("vol-gone");
    expect(inputs).toEqual([{ VolumeId: "vol-1" }, { VolumeId: "vol-gone" }]);
  });
});

describe("no builder in a region without the account sweeper (SWP-11)", () => {
  const guard = (found: boolean, skipRegions: string[] = []): SweeperGuard => ({ skipRegions, probe: { lastRun: async () => ({ found, lastRunAt: null }) } });

  it("refuses to launch a builder as policy, and launches one once the region has a sweeper or is opted out", async () => {
    const refused = setup(new FakeBuilderApi(), guard(false));
    const err = await refused.vm.launch(params, build("bld_1"), ctx).catch((e) => e);
    expect(err.error).toMatchObject({ code: "policy", message: expect.stringMatching(/refusing launching a builder in us-east-2/) });
    expect(refused.api.launches).toEqual([]);
    expect((await setup(new FakeBuilderApi(), guard(true)).vm.launch(params, build("bld_1"), ctx)).instanceId).toBeTruthy();
    expect((await setup(new FakeBuilderApi(), guard(false, ["us-east-2"])).vm.launch(params, build("bld_1"), ctx)).instanceId).toBeTruthy();
  });
});
