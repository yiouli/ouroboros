import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { STEPS } from "../src/agent/steps/index.js";
import { noPlugins } from "../src/plugins/api.js";
import type { ExecResult, HostSpec } from "../src/protocol/types.js";
import { ComposeOnHostRuntime } from "../src/runtime/compose-stack.js";
import { CLOUD_DIR, HOST_SCRIPT, HOST_USER, PEAK_FILE, PEAK_UNIT, SELF_STOP_UNIT, STATE_DIR, userData } from "../src/runtime/ec2/bootstrap.js";
import { StepError } from "../src/protocol/jobs.js";
import { burstable, QUARANTINE_TAG, SdkEc2Api, type Ec2Api, type InstanceInfo, type LaunchRequest } from "../src/runtime/ec2/ec2-api.js";
import { Ec2Host, refuseQuarantined } from "../src/runtime/ec2/ec2-host.js";
import type { SweeperGuard } from "../src/runtime/ec2/sweeper-state.js";
import { controlDir, prepareControlDir, sshConfig, SshSsmTransport } from "../src/runtime/ec2/ssh-ssm.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";
import type { StepContext } from "../src/runtime/types.js";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", truncated: false });

/** EC2 in memory: capacity errors per subnet, ClientToken idempotency, stop and start. */
class FakeEc2Api implements Ec2Api {
  instances = new Map<string, InstanceInfo & { token: string; subnet: string; imageId?: string }>();
  /** Instances start pending and run from the next describe, which calls then records (design §12.5, Restore). */
  startPending = false;
  launches: LaunchRequest[] = [];
  noCapacity = new Set<string>();
  credentialsExpired = false;
  /** DescribeInstances calls that don't see a new instance yet (EC2 is eventually consistent). */
  hiddenFor = 0;
  private n = 0;
  constructor(private now: () => number) {}
  private check() {
    if (this.credentialsExpired) throw Object.assign(new Error("The SSO session associated with this profile has expired"), { name: "TokenRefreshRequired" });
  }
  async launch(r: LaunchRequest) {
    this.check();
    this.launches.push(r);
    const same = [...this.instances.values()].find((i) => i.token === r.clientToken);
    // EC2 refuses a ClientToken reused with other arguments (a request that failed for capacity isn't recorded).
    const args = (l: LaunchRequest) => JSON.stringify([l.imageId, l.userData, l.tags]);
    if (same && this.launches.some((l) => l.clientToken === r.clientToken && l !== r && args(l) !== args(r))) {
      throw Object.assign(new Error("Arguments on this idempotent request are inconsistent with arguments used in previous request(s)."), { name: "IdempotentParameterMismatch" });
    }
    if (same) return same.id;
    if (this.noCapacity.has(r.subnetId)) throw Object.assign(new Error(`no ${r.instanceType} capacity in ${r.subnetId}`), { name: "InsufficientInstanceCapacity" });
    const id = `i-${String(++this.n).padStart(8, "0")}`;
    this.instances.set(id, { id, state: this.startPending ? "pending" : "running", tags: r.tags, launchedAt: this.now(), token: r.clientToken, subnet: r.subnetId, imageId: r.imageId });
    return id;
  }
  async describe(ids: string[]) {
    this.check();
    if (this.hiddenFor > 0) {
      this.hiddenFor--;
      return [];
    }
    const out = ids.flatMap((id) => (this.instances.has(id) ? [{ ...this.instances.get(id)! }] : []));
    for (const i of out) {
      const live = this.instances.get(i.id)!;
      // A pending instance runs from the next DescribeInstances on.
      if (live.state === "pending") live.state = "running";
      else if (i.state === "running" && this.startPending && !this.calls.includes(`observed running ${i.id}`)) this.calls.push(`observed running ${i.id}`);
    }
    return out;
  }
  async findByTags(tags: Record<string, string>) {
    return [...this.instances.values()].filter((i) => i.state !== "terminated" && Object.entries(tags).every(([k, v]) => i.tags[k] === v));
  }
  async start(id: string) {
    this.instances.get(id)!.state = "running";
  }
  async stop(id: string) {
    Object.assign(this.instances.get(id)!, { state: "stopped", stoppedAt: this.now() });
  }
  async terminate(id: string) {
    this.instances.get(id)!.state = "terminated";
  }
  async latestImage() {
    return "ami-ubuntu";
  }
  async inboundRules() {
    return 0;
  }
  /** Volumes by id, for the builder's data volume; instances list theirs in volumeIds. */
  volumes = new Map<string, { id: string; state: "available" | "in-use"; az: string; sizeGb: number; tags: Record<string, string> }>();
  /** AWS's clock, which the Date of each response carries. */
  aws: number | null = null;
  tagFails = false;
  /** Tags written to root volumes, which this fake doesn't model beyond their ids. */
  rootTags = new Map<string, Record<string, string>>();
  async tag(ids: string[], tags: Record<string, string>) {
    if (this.tagFails) throw Object.assign(new Error("You are not authorized to perform ec2:CreateTags"), { name: "UnauthorizedOperation" });
    for (const id of ids) {
      const known = this.instances.get(id) ?? this.volumes.get(id);
      if (known) Object.assign(known.tags, tags);
      else this.rootTags.set(id, { ...this.rootTags.get(id), ...tags });
    }
  }
  serverTime() {
    return this.aws;
  }
  async findVolumes(tags: Record<string, string>) {
    return [...this.volumes.values()].filter((v) => Object.entries(tags).every(([k, val]) => v.tags[k] === val));
  }
  /** Snapshots and private images, for restoring a swept env (design §12.5). */
  snapshots = new Map<string, { id: string; state: string; tags: Record<string, string> }>();
  images = new Map<string, { id: string; name: string; snapshotId: string; architecture: string; tags: Record<string, string> }>();
  calls: string[] = [];
  async findSnapshots(tags: Record<string, string>) {
    return [...this.snapshots.values()].filter((s) => Object.entries(tags).every(([k, v]) => s.tags[k] === v));
  }
  async imageByName(name: string) {
    return [...this.images.values()].find((i) => i.name === name)?.id ?? null;
  }
  async registerImage(r: { name: string; snapshotId: string; architecture: "x86_64" | "arm64"; tags: Record<string, string> }) {
    this.calls.push(`registerImage ${r.snapshotId}`);
    const existing = await this.imageByName(r.name);
    if (existing) return existing;
    const id = `ami-restore-${this.images.size + 1}`;
    this.images.set(id, { id, ...r });
    return id;
  }
  async deregisterImage(id: string) {
    this.calls.push(`deregisterImage ${id}`);
    this.images.delete(id);
  }
  /** What DeleteSnapshot throws, per snapshot id, before it deletes anything. */
  deleteSnapshotFails = new Map<string, Error>();
  async deleteSnapshot(id: string) {
    this.calls.push(`deleteSnapshot ${id}`);
    const err = this.deleteSnapshotFails.get(id);
    if (err) throw err;
    this.snapshots.delete(id);
  }
}

/** Real ssh-keygen and mkdir; ssh, rsync and git are simulated against a fake VM. */
class FakeLocal {
  runs: string[][] = [];
  vm = { bootstrapped: true, expiry: "" as string };
  private real = new LocalTransport();
  async run(argv: string[], opts: { stdin?: string } = {}): Promise<ExecResult> {
    if (argv[0] === "ssh-keygen" || argv[0] === "mkdir") return this.real.run(argv);
    this.runs.push(opts.stdin !== undefined ? [...argv, `<stdin:${opts.stdin.length}>`] : argv);
    const remote = argv[0] === "ssh" ? argv[argv.indexOf("--") + 1] ?? "" : "";
    if (argv[0] === "git") return ok("a.ts\0b/c.ts\0node_modules/x.js\0");
    if (argv[0] === "rsync") return ok("Total transferred file size: 1,234 bytes\n");
    if (remote === "test -f /var/lib/pixie/bootstrapped") return { ...ok(), code: this.vm.bootstrapped ? 0 : 1 };
    if (remote.includes("/opt/pixie/host.sh expiry")) return ok(this.vm.expiry);
    if (remote === "sudo /opt/pixie/host.sh peaks") return ok("4294967296 12884901888 1\n");
    const arm = /^sudo \/opt\/pixie\/host.sh arm (\d+)$/.exec(remote);
    if (arm) {
      this.vm.expiry = arm[1]!;
      return ok(`${arm[1]}\n`);
    }
    return ok();
  }
}

const ctx: StepContext = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: noPlugins, now: () => Date.now() };
const PARAMS = { region: "us-west-2", subnet_ids: ["subnet-a", "subnet-b"], security_group_id: "sg-1", instance_profile: "ssm-only", instance_type: "t3.large", ami: { owner: "099720109477", name: "ubuntu/*" } };
const spec = (o: Partial<HostSpec> = {}): HostSpec => ({
  envId: "env_1", slug: "feat-1234", project: "shop", owner: "alice", resources: {}, generation: 1,
  expiry: { idleUntil: Date.now() + 4.5 * 3_600_000, hardUntil: Date.now() + 72 * 3_600_000 }, holdMs: 2 * 3_600_000,
  tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1", Owner: "alice", "pixie:hold": "7200" }, params: PARAMS as never, ...o,
});

function setup(sweeper?: SweeperGuard) {
  const api = new FakeEc2Api(() => Date.now());
  const local = new FakeLocal();
  const envsDir = mkdtempSync(join(tmpdir(), "envs-"));
  const cdir = mkdtempSync(join(tmpdir(), "cm-"));
  const host = new Ec2Host({ envsDir, api: () => api, local, pollMs: 1, sleep: async () => {}, controlDir: cdir, ...(sweeper ? { sweeper } : {}) });
  return { api, local, host, envsDir, cdir, rt: new ComposeOnHostRuntime(host, { pollMs: 1 }) };
}

describe("holds on EC2 (design §12.5)", () => {
  const scope = { region: "us-west-2", machineId: "m1" };
  const instance = (api: FakeEc2Api, id: string, tags: Record<string, string>, volumeIds: string[]) =>
    api.instances.set(id, { id, state: "stopped", tags: { "pixie:managed": "true", "pixie:machine": "m1", ...tags }, launchedAt: 0, token: id, subnet: "s", volumeIds });

  it("tags a new VM and its volumes with pixie:hold, and pixie:expires as AWS's time at launch plus the hold, in UTC to the second (HOLD-1)", async () => {
    const { api, host } = setup();
    api.aws = Date.UTC(2026, 9, 28, 12, 0, 0, 250);
    await host.ensureHost(spec(), ctx);
    expect(api.launches[0]!.tags).toMatchObject({ "pixie:hold": "7200", "pixie:expires": "2026-10-28T14:00:00Z" });
  });

  it("without a Date from EC2 yet, measures the launch's hold from envd's clock (HOLD-1)", async () => {
    const { api, host } = setup();
    const before = Date.now();
    await host.ensureHost(spec(), ctx);
    const expires = Date.parse(api.launches[0]!.tags["pixie:expires"]!);
    expect(expires).toBeGreaterThanOrEqual(Math.floor((before + 2 * 3_600_000) / 1000) * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000);
  });

  it("renews from AWS's clock: each held env's instance and volumes, and the builder's instance and the data volume its row names, with pixie:hold the hold's length (HOLD-2, HOLD-4)", async () => {
    const { api, host } = setup();
    instance(api, "i-a", { "pixie:env": "env_a", "pixie:hold": "10800" }, ["vol-a-root"]);
    instance(api, "i-b", { "pixie:env": "env_b" }, ["vol-b-root"]);
    instance(api, "i-builder", { "pixie:role": "builder" }, ["vol-builder-root"]);
    // The data volume the builders row names, detached here, and an orphaned one no row names.
    api.volumes.set("vol-data", { id: "vol-data", state: "available", az: "us-west-2a", sizeGb: 500, tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:role": "builder", "pixie:volume": "builder-data" } });
    api.volumes.set("vol-old", { id: "vol-old", state: "available", az: "us-west-2b", sizeGb: 500, tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:role": "builder", "pixie:volume": "builder-data" } });
    api.aws = Date.UTC(2026, 9, 28, 12);
    const out = await host.reaper.renew!(scope, {
      envs: [{ envId: "env_a", remainingMs: 2 * 3_600_000, holdMs: 6 * 3_600_000 }, { envId: "env_gone", remainingMs: 3_600_000 }],
      builderRemainingMs: 14 * 86_400_000, builderHoldMs: 14 * 86_400_000, builderVolumeId: "vol-data",
    });
    expect(out).toEqual({ envs: [{ envId: "env_a", until: Date.UTC(2026, 9, 28, 14) }], builderUntil: Date.UTC(2026, 10, 11, 12) });
    const tags = (id: string) => (api.instances.get(id) ?? api.volumes.get(id))?.tags ?? api.rootTags.get(id) ?? {};
    for (const id of ["i-a", "vol-a-root"]) expect(tags(id)).toMatchObject({ "pixie:hold": String(6 * 3600), "pixie:expires": "2026-10-28T14:00:00Z" });
    expect(tags("i-b")["pixie:expires"]).toBeUndefined();
    expect(tags("vol-b-root")["pixie:expires"]).toBeUndefined();
    for (const id of ["i-builder", "vol-builder-root", "vol-data"]) expect(tags(id)).toMatchObject({ "pixie:hold": String(14 * 86_400), "pixie:expires": "2026-11-11T12:00:00Z" });
    // envd stops renewing an orphaned builder volume, so the sweeper deletes it once its hold runs out (design §12.3).
    expect(tags("vol-old")["pixie:expires"]).toBeUndefined();
    expect(tags("vol-old")["pixie:hold"]).toBeUndefined();
  });

  it("leaves a per-build builder's hold alone: it ends at its build's deadline, never at the builder's (GH-983)", async () => {
    const { api, host } = setup();
    instance(api, "i-build", { "pixie:role": "builder", "pixie:build": "bld_1", "pixie:expires": "2026-10-28T13:00:00Z" }, ["vol-build-root"]);
    api.aws = Date.UTC(2026, 9, 28, 12);
    await host.reaper.renew!(scope, { envs: [], builderRemainingMs: 14 * 86_400_000, builderHoldMs: 14 * 86_400_000 });
    expect(api.instances.get("i-build")!.tags["pixie:expires"]).toBe("2026-10-28T13:00:00Z");
  });

  it("fails a renewal that can't tag, or that has no AWS time to write from, rather than report it done, leaving the old expiry (HOLD-6)", async () => {
    const { api, host } = setup();
    instance(api, "i-a", { "pixie:env": "env_a", "pixie:expires": "2026-10-28T13:00:00Z" }, []);
    await expect(host.reaper.renew!(scope, { envs: [{ envId: "env_a", remainingMs: 1 }] })).rejects.toThrow(/no Date/);
    api.aws = Date.now();
    api.tagFails = true;
    await expect(host.reaper.renew!(scope, { envs: [{ envId: "env_a", remainingMs: 1 }] })).rejects.toThrow(/CreateTags/);
    expect(api.instances.get("i-a")!.tags["pixie:expires"]).toBe("2026-10-28T13:00:00Z");
  });
});

describe("what an executor that serves several organizations asks of EC2 (docs/hosted-envd-service, the abuse guard)", () => {
  it("launches a burstable type with the credit setting its parameters name, and names none otherwise", async () => {
    const { api, host } = setup();
    await host.ensureHost(spec({ params: { ...PARAMS, cpu_credits: "standard" } as never }), ctx);
    expect(api.launches[0]).toMatchObject({ instanceType: "t3.large", cpuCredits: "standard" });
    // A project's own executor names none, and the type's default stands.
    const own = setup();
    await own.host.ensureHost(spec(), ctx);
    expect(own.api.launches[0]).not.toHaveProperty("cpuCredits");
    // Only a type that earns credits takes the setting: EC2 refuses it for any other.
    expect(["t2.micro", "t3.medium", "t3a.large", "t4g.small"].every(burstable)).toBe(true);
    expect(["m7i-flex.xlarge", "c7g.large", "r6i.2xlarge", "trn1.2xlarge"].some(burstable)).toBe(false);
  });

  it("reads what the VM used since it booted, in GB, and whether a process was killed for memory", async () => {
    const { host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    expect(await host.peak(h)).toEqual({ memoryGb: 4, diskGb: 12, oom: true });
  });

  it("never starts a VM the abuse guard stopped, and says why", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    await host.sleepHost(h, ctx);
    // The guard's responder stopped it and tagged it with the finding.
    api.instances.get(h.id)!.tags = { ...api.instances.get(h.id)!.tags, [QUARANTINE_TAG]: "CryptoCurrency:EC2/BitcoinTool.B!DNS" };
    const err = await host.wakeHost(h, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(StepError);
    expect(err.error).toMatchObject({ code: "policy", retryable: false });
    expect(err.error.message).toContain(`${h.id} was stopped by the service's abuse guard (CryptoCurrency:EC2/BitcoinTool.B!DNS) and is not started again`);
    expect(api.instances.get(h.id)!.state).toBe("stopped");
    // Without the tag it starts as ever.
    delete api.instances.get(h.id)!.tags[QUARANTINE_TAG];
    await host.wakeHost(h, ctx);
    expect(api.instances.get(h.id)!.state).toBe("running");
    // A builder is refused the same way, by the same words.
    expect(() => refuseQuarantined({ id: "i-b1", tags: { [QUARANTINE_TAG]: "" } }, "builder")).toThrow(/this builder's VM i-b1 was stopped by the service's abuse guard and is not started again/);
    expect(() => refuseQuarantined({ id: "i-b1", tags: {} }, "builder")).not.toThrow();
  });
});

describe("ec2 host (design §5.6, §9.3, §13)", () => {
  it("liveHosts lists the envs of this machine's running or pending instances, not stopped ones or another machine's", async () => {
    const { api, host } = setup();
    const add = (id: string, state: InstanceInfo["state"], machine: string, env: string) =>
      api.instances.set(id, { id, state, tags: { "pixie:managed": "true", "pixie:machine": machine, "pixie:env": env }, launchedAt: 0, token: id, subnet: "s" });
    add("i-1", "running", "m1", "env_a");
    add("i-2", "pending", "m1", "env_b");
    add("i-3", "stopped", "m1", "env_c");
    add("i-4", "running", "other", "env_d");
    add("i-5", "terminated", "m1", "env_e");
    expect((await host.liveHosts(spec(), "m1")).sort()).toEqual(["env_a", "env_b"]);
  });

  it("waits for a just-launched instance that DescribeInstances doesn't list yet", async () => {
    const { api, host } = setup();
    api.hiddenFor = 3;
    const h = await host.ensureHost(spec(), ctx);
    expect(api.instances.get(h.id)!.state).toBe("running");
    expect(api.hiddenFor).toBe(0);
  });

  it("takes an instance that stays missing past the grace for a lost host", async () => {
    const api = new FakeEc2Api(() => Date.now());
    let t = Date.now();
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local: new FakeLocal(), pollMs: 1, now: () => t, sleep: async () => { t += 30_000; } });
    api.hiddenFor = 1_000;
    await expect(host.ensureHost(spec(), ctx)).rejects.toThrow(/is gone/);
  });

  it("terminates a VM it launched that never finishes bootstrapping", async () => {
    const api = new FakeEc2Api(() => Date.now());
    const local = new FakeLocal();
    local.vm.bootstrapped = false;
    let t = Date.now();
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local, pollMs: 1, now: () => t, sleep: async () => { t += 60_000; }, controlDir: mkdtempSync(join(tmpdir(), "cm-")) });
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "timeout", retryable: false } });
    expect([...api.instances.values()].map((i) => i.state)).toEqual(["terminated"]);
  });

  it("keeps a reused VM, and one whose failure a retry can recover, for the retry", async () => {
    const api = new FakeEc2Api(() => Date.now());
    let t = Date.now();
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local: new FakeLocal(), pollMs: 1, now: () => t, sleep: async () => { t += 60_000; }, controlDir: mkdtempSync(join(tmpdir(), "cm-")) });
    const real = api.describe.bind(api);
    api.describe = async (ids) => (await real(ids)).map((i) => ({ ...i, state: "pending" }));
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "timeout", retryable: true } });
    expect([...api.instances.values()].map((i) => i.state)).toEqual(["running"]);
  });

  it("puts the ControlMaster socket in a short directory, not the env's ssh dir", async () => {
    const { host, envsDir, cdir } = setup();
    await host.ensureHost(spec(), ctx);
    const cfg = readFileSync(join(envsDir, "env_1", "ssh", "config"), "utf8");
    expect(cfg).toContain(`ControlPath ${join(cdir, "cm-%C")}`);
    expect(controlDir({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/pixie-ssh");
    expect(controlDir({})).toMatch(/^\/tmp\/pixie-ssh-/);
  });

  it("creates the ControlMaster directory 0700, under the user's uid in /tmp, and refuses one others can enter", async () => {
    expect(controlDir({})).toBe(`/tmp/pixie-ssh-${process.getuid!()}`);
    const fresh = join(mkdtempSync(join(tmpdir(), "cm-")), "pixie-ssh");
    await prepareControlDir(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    const open = mkdtempSync(join(tmpdir(), "cm-"));
    chmodSync(open, 0o755);
    await expect(prepareControlDir(open)).rejects.toMatchObject({ error: { code: "policy" } });
    const api = new FakeEc2Api(() => Date.now());
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local: new FakeLocal(), pollMs: 1, sleep: async () => {}, controlDir: open });
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "policy" } });
    expect(api.launches).toEqual([]);
  });

  it("refuses a ControlMaster directory another user owns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-"));
    const spy = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 4242);
    try {
      await expect(prepareControlDir(dir)).rejects.toMatchObject({ error: { code: "policy" } });
    } finally {
      spy.mockRestore();
    }
  });

  it("puts the ControlMaster socket under $XDG_RUNTIME_DIR/pixie-ssh by default", async () => {
    const xdg = mkdtempSync(join(tmpdir(), "xdg-"));
    const prev = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = xdg;
    try {
      const api = new FakeEc2Api(() => Date.now());
      const envsDir = mkdtempSync(join(tmpdir(), "envs-"));
      const host = new Ec2Host({ envsDir, api: () => api, local: new FakeLocal(), pollMs: 1, sleep: async () => {} });
      await host.ensureHost(spec(), ctx);
      expect(readFileSync(join(envsDir, "env_1", "ssh", "config"), "utf8")).toContain(`ControlPath ${join(xdg, "pixie-ssh", "cm-%C")}`);
      expect(statSync(join(xdg, "pixie-ssh")).mode & 0o777).toBe(0o700);
    } finally {
      if (prev === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prev;
    }
  });

  it("the controller asks for a VM tagged with this machine, the env, its owner and its hold", async () => {
    const { harness, WT } = await import("./fakes.js");
    const h = harness({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const provision = h.store.db.prepare("SELECT payload_json FROM jobs WHERE env_id = ? AND kind = 'provision'").get(st.id) as { payload_json: string };
    expect(JSON.parse(provision.payload_json).host.tags).toEqual({ "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": st.id, Owner: "alice", "pixie:hold": "7200" });
  });

  it("counts a missing instance as gone only after two minutes", async () => {
    const api = new FakeEc2Api(() => Date.now());
    const start = Date.now();
    let t = start;
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local: new FakeLocal(), pollMs: 1, now: () => t, sleep: async () => { t += 10_000; }, controlDir: mkdtempSync(join(tmpdir(), "cm-")) });
    api.hiddenFor = 1_000;
    await expect(host.ensureHost(spec(), ctx)).rejects.toThrow(/is gone/);
    expect(t - start).toBeGreaterThanOrEqual(120_000);
    expect(t - start).toBeLessThanOrEqual(130_000);
  });

  it("tags the instance with its project and the operator's tags, which can't override pixie:*", async () => {
    const { api, host } = setup();
    await host.ensureHost(spec({ params: { ...PARAMS, tags: { team: "payments", "pixie:machine": "spoofed" } } as never }), ctx);
    expect(api.launches[0]!.tags).toMatchObject({ team: "payments", "pixie:project": "shop", "pixie:machine": "m1", "pixie:env": "env_1" });
  });

  it("lists only this machine's managed instances for the reaper", async () => {
    const { api, host } = setup();
    await host.ensureHost(spec(), ctx);
    await host.ensureHost(spec({ envId: "env_2", tags: { "pixie:managed": "true", "pixie:machine": "other-laptop", "pixie:env": "env_2", Owner: "bob" } }), ctx);
    const managed = await host.reaper.managed({ region: "us-west-2", machineId: "m1" } as never);
    expect(managed.map((i) => i.tags["pixie:env"])).toEqual(["env_1"]);
  });

  it("lists and renews only one organization's instances when the scan names a tenant", async () => {
    const { api, host } = setup();
    const tags = (env: string, tenant: string) => ({ "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": env, "pixie:tenant": tenant, Owner: "x" });
    await host.ensureHost(spec({ envId: "env_a", tags: tags("env_a", "org_a") }), ctx);
    await host.ensureHost(spec({ envId: "env_b", tags: tags("env_b", "org_b") }), ctx);
    const scope = { region: "us-west-2", machineId: "m1" };
    // Without a tenant, the machine's every instance, as an executor of one organization scans.
    expect((await host.reaper.managed(scope as never)).map((i) => i.tags["pixie:env"]).sort()).toEqual(["env_a", "env_b"]);
    expect((await host.reaper.managed({ ...scope, tenant: "org_a" } as never)).map((i) => i.tags["pixie:env"])).toEqual(["env_a"]);
    // A renewal under one organization writes no hold on another's instance, even when the control plane names it.
    const held = (env: string) => [...api.instances.values()].find((i) => i.tags["pixie:env"] === env)!.tags["pixie:expires"];
    const [a0, b0] = [held("env_a"), held("env_b")];
    api.aws = Date.UTC(2026, 9, 28, 12);
    await host.reaper.renew!({ ...scope, tenant: "org_a" }, { envs: [{ envId: "env_a", remainingMs: 3_600_000 }, { envId: "env_b", remainingMs: 3_600_000 }] });
    expect(held("env_a")).toBe("2026-10-28T13:00:00Z");
    expect(held("env_a")).not.toBe(a0);
    expect(held("env_b")).toBe(b0);
  });

  it("refuses a ControlPath that would exceed the socket path limit, before launching", async () => {
    const api = new FakeEc2Api(() => Date.now());
    const deep = join(mkdtempSync(join(tmpdir(), "cm-")), "x".repeat(60));
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local: new FakeLocal(), pollMs: 1, sleep: async () => {}, controlDir: deep });
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "policy" } });
    expect(api.launches).toEqual([]);
  });

  it("launches in the next subnet when the first has no capacity, under the attempt's one ClientToken", async () => {
    const { api, host } = setup();
    api.noCapacity.add("subnet-a");
    const h = await host.ensureHost(spec(), ctx);
    expect(api.launches.map((l) => l.subnetId)).toEqual(["subnet-a", "subnet-b"]);
    expect(api.launches[0]!.clientToken).toMatch(/^env_1-g1-[0-9a-f]{12}$/);
    expect(api.launches[1]!.clientToken).toBe(api.launches[0]!.clientToken);
    expect(api.instances.get(h.id)!.subnet).toBe("subnet-b");
    expect(h).toMatchObject({ kind: "ec2", region: "us-west-2", slug: "feat-1234" });
    expect(api.launches[1]!.tags).toMatchObject({ "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1", Owner: "alice", Name: "pixie-feat-1234" });
  });

  it("fails with a retryable capacity error when no subnet has capacity", async () => {
    const { api, host } = setup();
    api.noCapacity.add("subnet-a").add("subnet-b");
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "capacity", retryable: true } });
  });

  it("stops at the first subnet on a configuration error, without retrying", async () => {
    const { api, host } = setup();
    api.launch = async (r) => {
      api.launches.push(r);
      throw Object.assign(new Error("The security group 'sg-1' does not exist"), { name: "InvalidGroup.NotFound" });
    };
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "internal", retryable: false } });
    expect(api.launches.map((l) => l.subnetId)).toEqual(["subnet-a"]);
  });

  it("is idempotent: a retried provision reuses the env's instance instead of launching another", async () => {
    const { api, host } = setup();
    const a = await host.ensureHost(spec(), ctx);
    const b = await host.ensureHost(spec(), ctx);
    expect(b.id).toBe(a.id);
    expect(api.launches).toHaveLength(1);
    expect(await api.launch({ ...api.launches[0]! })).toBe(a.id);
  });

  it("pins a per-env host key and reaches the VM only through SSM", async () => {
    const { host, envsDir } = setup();
    const h = await host.ensureHost(spec(), ctx);
    const dir = join(envsDir, "env_1/ssh");
    const cfg = readFileSync(join(dir, "config"), "utf8");
    expect(cfg).toContain(`HostKeyAlias ${h.id}`);
    expect(cfg).toContain("StrictHostKeyChecking yes");
    expect(cfg).toContain(`ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region us-west-2`);
    const pub = readFileSync(join(dir, "host_ed25519.pub"), "utf8").split(" ").slice(0, 2).join(" ");
    expect(readFileSync(join(dir, "known_hosts"), "utf8")).toBe(`${h.id} ${pub}\n`);
  });

  it("puts the host key in user-data, arms the self-stop timer before installing anything, and drops cloud-init's copy", async () => {
    const { api, host, envsDir } = setup();
    await host.ensureHost(spec(), ctx);
    const ud = api.launches[0]!.userData;
    expect(ud).toContain(readFileSync(join(envsDir, "env_1/ssh/host_ed25519"), "utf8").trim());
    expect(ud).toContain(readFileSync(join(envsDir, "env_1/ssh/id_ed25519.pub"), "utf8").trim());
    const armAt = ud.indexOf("/opt/pixie/host.sh arm ");
    expect(armAt).toBeGreaterThan(0);
    expect(armAt).toBeLessThan(ud.indexOf("get.docker.com"));
    // Dropped after the install, before the bootstrapped marker, and by cloud-init's per-boot script after every wake.
    const scrubAt = ud.indexOf("\n/opt/pixie/host.sh scrub\n");
    expect(scrubAt).toBeGreaterThan(ud.indexOf("get.docker.com"));
    expect(scrubAt).toBeLessThan(ud.indexOf("cat /var/lib/cloud/data/instance-id > /var/lib/pixie/bootstrapped"));
    expect(ud).toContain("printf '#!/bin/sh\\nexec /opt/pixie/host.sh scrub --boot\\n' > /var/lib/cloud/scripts/per-boot/pixie-scrub");
    // A marker another instance left, on a disk restored from its snapshot, goes before anything else.
    expect(ud.indexOf("rm -f /var/lib/pixie/bootstrapped")).toBeLessThan(armAt);
  });

  it("scrub deletes every cloud-init cache file that holds a private key, and nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "cloud-"));
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n";
    const files: Record<string, string> = {
      "instances/i-1/user-data.txt": `#!/bin/bash\n${key}`,
      "instances/i-1/user-data.txt.i": `MIME\n${key}`,
      "instances/i-1/scripts/part-001": `#!/bin/bash\n${key}`,
      "instances/i-1/obj.pkl": `pickle\0${key}`,
      "instances/i-1/sem/config_scripts_user": "done",
      "instances/i-1/vendor-data.txt": "#cloud-config\n",
      "scripts/per-boot/pixie-scrub": "#!/bin/sh\n",
    };
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    symlinkSync(join(dir, "instances/i-1"), join(dir, "instance"));
    writeFileSync(join(dir, "host.sh"), HOST_SCRIPT.replace(`cloud=${CLOUD_DIR}`, `cloud=${dir}`));
    execFileSync("sh", [join(dir, "host.sh"), "scrub"]);
    const left = Object.keys(files).filter((f) => existsSync(join(dir, f)));
    expect(left).toEqual(["instances/i-1/sem/config_scripts_user", "instances/i-1/vendor-data.txt", "scripts/per-boot/pixie-scrub"]);
  });

  it("at boot, scrubs only once this instance's own user-data has run, so a VM restored from another's disk still runs its own (RST-2)", () => {
    const run = (marker: string | null, instanceId: string) => {
      const dir = mkdtempSync(join(tmpdir(), "cloud-"));
      const state = join(dir, "state");
      mkdirSync(join(dir, "instances", instanceId, "scripts"), { recursive: true });
      mkdirSync(join(dir, "data"), { recursive: true });
      mkdirSync(state);
      writeFileSync(join(dir, "data/instance-id"), `${instanceId}\n`);
      if (marker !== null) writeFileSync(join(state, "bootstrapped"), `${marker}\n`);
      writeFileSync(join(dir, "instances", instanceId, "scripts/part-001"), "#!/bin/bash\n-----BEGIN OPENSSH PRIVATE KEY-----\n");
      symlinkSync(join(dir, "instances", instanceId), join(dir, "instance"));
      writeFileSync(join(dir, "host.sh"), HOST_SCRIPT.replace(`cloud=${CLOUD_DIR}`, `cloud=${dir}`).replace(`state=${STATE_DIR}`, `state=${state}`));
      execFileSync("sh", [join(dir, "host.sh"), "scrub", "--boot"]);
      return existsSync(join(dir, "instances", instanceId, "scripts/part-001"));
    };
    // Restored: the marker names the lost VM, so this one's user-data stays to run.
    expect(run("i-old", "i-new")).toBe(true);
    expect(run(null, "i-new")).toBe(true);
    // The same VM woken again: its user-data ran, so cloud-init's fresh copy goes.
    expect(run("i-new", "i-new")).toBe(false);
  });

  it("host.sh keeps the most memory in use and disk used since boot, and prints them with the OOM kill count", () => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-peak-"));
    const peak = join(dir, "peak");
    writeFileSync(join(dir, "host.sh"), HOST_SCRIPT.replaceAll(PEAK_FILE, peak));
    const sample = () => execFileSync("sh", [join(dir, "host.sh"), "sample"]);
    sample();
    const [mem, disk] = readFileSync(peak, "utf8").trim().split(" ").map(Number);
    expect(mem).toBeGreaterThan(0);
    expect(disk).toBeGreaterThan(0);
    // A higher reading from earlier stays; this sample is lower.
    writeFileSync(peak, "999999999999999 999999999999999\n");
    sample();
    expect(readFileSync(peak, "utf8").trim()).toBe("999999999999999 999999999999999");
    expect(execFileSync("sh", [join(dir, "host.sh"), "peaks"]).toString().trim()).toMatch(/^999999999999999 999999999999999 \d+$/);
  });

  it("installs the peak timer on environment VMs", () => {
    expect(userData({ hostKey: "k", hostKeyPub: "p", clientKeyPub: "c", expiryUntil: 1 })).toContain(PEAK_UNIT);
  });

  it("generates scripts that parse as shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "sh-"));
    writeFileSync(join(dir, "ud.sh"), userData({ hostKey: "-----BEGIN KEY-----\nx\n-----END KEY-----", hostKeyPub: "ssh-ed25519 AAA host", clientKeyPub: "ssh-ed25519 BBB c", expiryUntil: 1 }));
    writeFileSync(join(dir, "host.sh"), HOST_SCRIPT);
    execFileSync("bash", ["-n", join(dir, "ud.sh")]);
    execFileSync("sh", ["-n", join(dir, "host.sh")]);
  });

  it("launches with zero inbound access, IMDSv2 hop limit 1, encrypted EBS and stop-on-shutdown", async () => {
    const sdk = new SdkEc2Api({ region: "us-west-2" });
    let input: Record<string, any> = {};
    (sdk as unknown as { client: { send: (c: { input: unknown }) => Promise<unknown> } }).client.send = async (c) => {
      input = c.input as Record<string, any>;
      return { Instances: [{ InstanceId: "i-1" }] };
    };
    await sdk.launch({ clientToken: "env_1-g1", imageId: "ami-1", instanceType: "t3.large", subnetId: "subnet-a", securityGroupId: "sg-1", instanceProfile: "ssm-only", rootGb: 150, userData: "#!/bin/bash", tags: { a: "b" } });
    expect(input.ClientToken).toBe("env_1-g1");
    expect(input.MetadataOptions).toEqual({ HttpTokens: "required", HttpPutResponseHopLimit: 1, HttpEndpoint: "enabled" });
    expect(input.BlockDeviceMappings[0].Ebs).toMatchObject({ Encrypted: true, VolumeSize: 150 });
    expect(input.InstanceInitiatedShutdownBehavior).toBe("stop");
    expect(input.NetworkInterfaces[0].Groups).toEqual(["sg-1"]);
    // ACC-13: no public address asked for; the subnet decides (the account stack's private subnets map none).
    expect(input.NetworkInterfaces).toEqual([{ DeviceIndex: 0, SubnetId: "subnet-a", Groups: ["sg-1"] }]);
    expect(JSON.stringify(input)).not.toContain("AssociatePublicIpAddress");
    expect(input.IamInstanceProfile).toEqual({ Name: "ssm-only" });
    expect(input.TagSpecifications).toEqual(expect.arrayContaining([{ ResourceType: "instance", Tags: [{ Key: "a", Value: "b" }] }]));
  });

  it("gives the VM's root volume the instance's tags, its hold among them, as RunInstances creates it (HOLD-1)", async () => {
    const sdk = new SdkEc2Api({ region: "us-west-2" });
    let input: Record<string, any> = {};
    (sdk as unknown as { client: { send: (c: { input: unknown }) => Promise<unknown> } }).client.send = async (c) => {
      input = c.input as Record<string, any>;
      return { Instances: [{ InstanceId: "i-1" }] };
    };
    const tags = { "pixie:managed": "true", "pixie:hold": "7200", "pixie:expires": "2026-10-28T14:00:00Z" };
    await sdk.launch({ clientToken: "t", imageId: "ami-1", instanceType: "t3.large", subnetId: "s", securityGroupId: "sg", instanceProfile: "p", rootGb: 150, userData: "", tags });
    const want = Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
    expect(input.TagSpecifications).toEqual([{ ResourceType: "instance", Tags: want }, { ResourceType: "volume", Tags: want }]);
  });

  it("reads AWS's time from each EC2 response's Date, and an instance's volumes from its block devices (HOLD-4)", async () => {
    const sdk = new SdkEc2Api({ region: "us-west-2" });
    const client = (sdk as unknown as { client: { config: Record<string, unknown> } }).client;
    client.config.credentials = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "example" });
    const xml = `<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId><reservationSet><item><reservationId>r-1</reservationId><instancesSet><item><instanceId>i-1</instanceId><instanceState><code>80</code><name>stopped</name></instanceState><launchTime>2026-10-28T10:00:00.000Z</launchTime><blockDeviceMapping><item><deviceName>/dev/sda1</deviceName><ebs><volumeId>vol-root</volumeId></ebs></item><item><deviceName>/dev/sdf</deviceName><ebs><volumeId>vol-data</volumeId></ebs></item></blockDeviceMapping><tagSet><item><key>pixie:env</key><value>env_1</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`;
    client.config.requestHandler = {
      handle: async () => ({ response: { statusCode: 200, headers: { date: "Wed, 28 Oct 2026 12:00:00 GMT", "content-type": "text/xml" }, body: Readable.from([Buffer.from(xml)]) } }),
    };
    expect(sdk.serverTime()).toBeNull();
    const [i] = await sdk.findByTags({ "pixie:env": "env_1" });
    expect(i).toMatchObject({ id: "i-1", state: "stopped", volumeIds: ["vol-root", "vol-data"] });
    expect(sdk.serverTime()).toBe(Date.UTC(2026, 9, 28, 12));
  });

  it("reports the armed expiry, and none when the timer isn't set", async () => {
    const { host, local } = setup();
    const h = await host.ensureHost(spec(), ctx);
    local.vm.expiry = "";
    expect((await host.inspectHost(h)).expiryArmedUntil).toBeNull();
    const until = Date.now() + 3_600_000;
    expect(await host.armExpiry(h, until)).toBe(Math.ceil(until / 1000) * 1000);
    expect((await host.inspectHost(h)).expiryArmedUntil).toBe(Math.ceil(until / 1000) * 1000);
  });

  it("refuses to build when the VM's timer isn't armed (T5)", async () => {
    const { host, local, rt } = setup();
    const h = await host.ensureHost(spec(), ctx);
    local.vm.expiry = "";
    const job = { id: "j", kind: "build" as const, subject: { kind: "env" as const, id: "env_1" }, envId: "env_1", generation: 1, attempt: 1, leaseExpiresAt: 0, idempotencyKey: "k",
      payload: { runtime: "ec2", handle: h, compiled: { builds: [], images: {}, composeArgs: [] } as never, force: [] } };
    await expect(STEPS.build({ job: job as never, runtime: rt, ctx, deps: {} as never, observe() {}, secretValues: new Set() }))
      .rejects.toMatchObject({ error: { code: "policy" } });
    expect(local.runs.some((a) => a.join(" ").includes("compose") && a.join(" ").includes("build"))).toBe(false);
  });

  it("sleeps by stopping the instance and wakes by starting it", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    await host.sleepHost(h, ctx);
    expect(api.instances.get(h.id)!.state).toBe("stopped");
    await host.wakeHost(h, ctx);
    expect(api.instances.get(h.id)!.state).toBe("running");
  });

  it("destroy terminates the instance and deletes the env's keys", async () => {
    const { api, host, envsDir } = setup();
    const h = await host.ensureHost(spec(), ctx);
    await host.destroyHost(h, ctx);
    expect(api.instances.get(h.id)!.state).toBe("terminated");
    expect(existsSync(join(envsDir, "env_1/ssh"))).toBe(false);
    await host.destroyHost(h, ctx); // idempotent
  });

  it("destroy deletes the sweeper's snapshots of the env and says how many (GH-686)", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    const swept = { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1", "pixie:expires": "2026-11-24T05:40:56Z" };
    api.snapshots.set("snap-a", { id: "snap-a", state: "completed", tags: { ...swept, "pixie:snapshot-of": "i-old1" } });
    api.snapshots.set("snap-b", { id: "snap-b", state: "completed", tags: { ...swept, "pixie:snapshot-of": "i-old2" } });
    api.snapshots.set("snap-other", { id: "snap-other", state: "completed", tags: { ...swept, "pixie:env": "env_2" } });
    const logs: string[] = [];
    await host.destroyHost(h, { ...ctx, log: (l) => logs.push(l.msg) });
    expect([...api.snapshots.keys()]).toEqual(["snap-other"]);
    expect(logs).toContain("deleted 2 snapshots of env_1: snap-a, snap-b");
  });

  it("destroy of an env whose VM the sweeper already removed still deletes its snapshots (GH-686)", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    api.instances.get(h.id)!.state = "terminated";
    api.snapshots.set("snap-a", { id: "snap-a", state: "completed", tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1" } });
    await host.destroyHost(h, ctx);
    expect(api.snapshots.size).toBe(0);
  });

  it("destroy succeeds when a snapshot is already gone or can't be deleted, and deletes the rest (GH-686)", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    const tags = { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1" };
    for (const id of ["snap-gone", "snap-busy", "snap-ok"]) api.snapshots.set(id, { id, state: "completed", tags });
    api.deleteSnapshotFails.set("snap-gone", Object.assign(new Error("The snapshot 'snap-gone' does not exist."), { name: "InvalidSnapshot.NotFound" }));
    api.deleteSnapshotFails.set("snap-busy", Object.assign(new Error("snapshot is in use by ami-x"), { name: "InvalidSnapshot.InUse" }));
    const logs: { level: string; msg: string }[] = [];
    await host.destroyHost(h, { ...ctx, log: (l) => logs.push(l) });
    expect(api.instances.get(h.id)!.state).toBe("terminated");
    expect(api.snapshots.has("snap-ok")).toBe(false);
    expect(logs).toContainEqual({ level: "info", msg: "deleted 2 snapshots of env_1: snap-gone, snap-ok" });
    expect(logs).toContainEqual(expect.objectContaining({ level: "warn", msg: expect.stringMatching(/snap-busy.*in use/) }));
  });

  it("destroy deregisters a restore image left on the env's snapshot, then deletes the snapshot (GH-686)", async () => {
    const { api, host } = setup();
    const h = await host.ensureHost(spec(), ctx);
    api.snapshots.set("snap-a", { id: "snap-a", state: "completed", tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1" } });
    await api.registerImage({ name: "pixie-restore-env_1-snap-a", snapshotId: "snap-a", architecture: "x86_64", tags: {} });
    api.calls.length = 0;
    await host.destroyHost(h, ctx);
    expect(api.calls).toEqual(["deregisterImage ami-restore-1", "deleteSnapshot snap-a"]);
    expect(api.snapshots.size).toBe(0);
  });

  it("turns expired AWS credentials into a credentials error for the service's support", async () => {
    const { api, host } = setup();
    api.credentialsExpired = true;
    await expect(host.ensureHost(spec(), ctx)).rejects.toMatchObject({ error: { code: "credentials", needsHuman: expect.stringContaining("service's support") } });
  });

  it("reconnects after waiting out the bootstrap, so the SSH user picks up the docker group", async () => {
    const api = new FakeEc2Api(() => Date.now());
    const local = new FakeLocal();
    local.vm.bootstrapped = false;
    const host = new Ec2Host({ envsDir: mkdtempSync(join(tmpdir(), "envs-")), api: () => api, local, pollMs: 1, sleep: async () => { local.vm.bootstrapped = true; } });
    await host.ensureHost(spec(), ctx);
    const lines = local.runs.map((a) => a.join(" "));
    const probes = lines.filter((l) => l.endsWith("test -f /var/lib/pixie/bootstrapped"));
    expect(probes.length).toBeGreaterThan(1);
    expect(lines.slice(lines.lastIndexOf(probes.at(-1)!)).some((l) => l.includes("-O exit"))).toBe(true);
  });

  it("keeps the connection when the VM was already bootstrapped", async () => {
    const { host, local } = setup();
    await host.ensureHost(spec(), ctx);
    expect(local.runs.some((a) => a.includes("-O"))).toBe(false);
  });

  it("names the missing host settings", async () => {
    const { host } = setup();
    await expect(host.ensureHost(spec({ params: { region: "us-west-2" } }), ctx)).rejects.toMatchObject({
      error: { code: "policy", message: expect.stringContaining("missing subnet_ids") },
    });
  });

  it("sets up ECR pulls only for the configured registries", async () => {
    const reg = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
    const { api, host } = setup();
    await host.ensureHost(spec({ params: { ...PARAMS, ecr_registries: [reg] } as never }), ctx);
    const ud = api.launches[0]!.userData;
    expect(ud).toContain("apt-get install -y -q amazon-ecr-credential-helper");
    expect(ud).toContain(`{"credHelpers":{"${reg}":"ecr-login"}}`);
    expect(ud).toContain(`install -d -m 0700 -o ${HOST_USER} -g ${HOST_USER} /home/${HOST_USER}/.docker`);
    expect(ud).toContain(`> /home/${HOST_USER}/.docker/config.json`);
    expect(ud.indexOf("ecr-login")).toBeGreaterThan(ud.indexOf("get.docker.com"));
    expect(userData({ hostKey: "k", hostKeyPub: "p", clientKeyPub: "c", expiryUntil: 1 })).not.toContain("ecr-login");
  });

  it("refuses an ecr_registries entry that isn't a private ECR registry, before launching", async () => {
    const { api, host } = setup();
    await expect(host.ensureHost(spec({ params: { ...PARAMS, ecr_registries: ["docker.io"] } as never }), ctx)).rejects.toMatchObject({ error: { code: "policy", message: expect.stringContaining("docker.io") } });
    expect(api.launches).toEqual([]);
  });

  it("refuses ecr_registries that isn't a list", async () => {
    const { host } = setup();
    await expect(host.ensureHost(spec({ params: { ...PARAMS, ecr_registries: "123456789012.dkr.ecr.us-west-2.amazonaws.com" } as never }), ctx)).rejects.toMatchObject({
      error: { code: "policy" },
    });
  });

  it("refuses an ECR registry that isn't one", async () => {
    const { host } = setup();
    await expect(host.ensureHost(spec({ params: { ...PARAMS, ecr_registries: ["evil.example.com'; rm -rf /"] } as never }), ctx)).rejects.toMatchObject({
      error: { code: "policy" },
    });
  });
});

/**
 * An environment VM's idle expiry is a scheduled `shutdown -h`, which leaves no StopInstances call: host.sh self-stop
 * makes it one, run for real with systemctl and curl replaced by recorders, the metadata endpoint answering IMDSv2.
 */
describe("an environment VM's poweroff stops it through the EC2 API first (decisions.md 2026-10-30)", () => {
  const box = (jobs: string, ec2Status = 0) => {
    const dir = mkdtempSync(join(tmpdir(), "self-stop-"));
    writeFileSync(join(dir, "host.sh"), HOST_SCRIPT);
    const fake = (name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, name), 0o755); };
    fake("systemctl", `[ "$1" = list-jobs ] && printf '%s\\n' "${jobs}"; true`);
    fake("curl", `url="\${@: -1}"
case "$url" in
  */latest/api/token) echo tok ;;
  */latest/meta-data/*)
    case " $* " in *"X-aws-ec2-metadata-token: tok"*) ;; *) exit 22 ;; esac
    case "\${url#*/latest/meta-data/}" in
      instance-id) echo i-0env ;;
      placement/region) echo us-west-2 ;;
      iam/security-credentials/) echo pixie-envd-vm ;;
      iam/security-credentials/pixie-envd-vm) printf '{ "AccessKeyId" : "ASIAVM", "SecretAccessKey" : "vmsecret", "Token" : "vmtok" }\\n' ;;
      *) exit 22 ;;
    esac ;;
  https://ec2.*) { echo "$*"; cat; } > "${dir}/ec2"; exit ${ec2Status} ;;
  *) exit 6 ;;
esac`);
    const r = execFileSync("sh", [join(dir, "host.sh"), "self-stop"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8" });
    return { r, ec2: existsSync(join(dir, "ec2")) ? readFileSync(join(dir, "ec2"), "utf8") : null };
  };
  it("at a poweroff, calls StopInstances on its own id in its region with the role's credentials on stdin", () => {
    const { ec2 } = box("12 poweroff.target start waiting");
    expect(ec2).toContain("--aws-sigv4 aws:amz:us-west-2:ec2");
    expect(ec2).toContain("Action=StopInstances&InstanceId.1=i-0env&Version=2016-11-15 https://ec2.us-west-2.amazonaws.com/");
    expect(ec2).toContain('user = "ASIAVM:vmsecret"\nheader = "x-amz-security-token: vmtok"');
    expect(ec2!.split("\n")[0]).not.toMatch(/vmsecret|vmtok/);
  });

  it("does nothing at a reboot, and never fails the shutdown when the call does", () => {
    expect(box("12 reboot.target start waiting").ec2).toBeNull();
    const failed = box("12 poweroff.target start waiting", 22);
    expect(failed.ec2).toContain("Action=StopInstances");
  });

  it("user-data installs and starts the unit that runs it at shutdown, after the network so before it stops, right after arming the timer", () => {
    const ud = userData({ hostKey: "k", hostKeyPub: "ssh-ed25519 AAA h", clientKeyPub: "ssh-ed25519 BBB c", expiryUntil: 1 });
    expect(ud).toContain(SELF_STOP_UNIT);
    expect(SELF_STOP_UNIT).toMatch(/ExecStop=\/opt\/pixie\/host\.sh self-stop\n/);
    expect(SELF_STOP_UNIT).toMatch(/\nAfter=network-online\.target nss-lookup\.target\n/);
    expect(SELF_STOP_UNIT).toMatch(/\nRemainAfterExit=yes\n/);
    expect(SELF_STOP_UNIT).toMatch(/systemctl enable --now pixie-self-stop\.service$/);
    const at = ud.indexOf(SELF_STOP_UNIT);
    expect(at).toBeGreaterThan(ud.indexOf("/opt/pixie/host.sh arm "));
    expect(at).toBeLessThan(ud.indexOf("get.docker.com"));
  });
});

describe("SSH over SSM transport", () => {
  const target = { instanceId: "i-1", region: "us-west-2", dir: "/s/env_1/ssh" };

  it("runs commands as one quoted remote command line", async () => {
    const local = new FakeLocal();
    await new SshSsmTransport(target, local).run(["docker", "compose", "-p", "x", "exec", "api", "sh", "-c", "echo 'hi there'"]);
    expect(local.runs[0]).toEqual(["ssh", "-F", "/s/env_1/ssh/config", "pixie-env", "--", "docker compose -p x exec api sh -c 'echo '\\''hi there'\\'''"]);
  });

  it("retries a connection that closed before the SSH handshake, and nothing else", async () => {
    const calls: number[] = [];
    const flaky = (fails: number, stderr: string) => ({
      n: 0,
      async run(): Promise<ExecResult> {
        calls.push(1);
        return this.n++ < fails ? { code: 255, stdout: "", stderr, truncated: false } : { code: 0, stdout: "ok", stderr: "", truncated: false };
      },
    });
    const slept: number[] = [];
    const sleep = async (ms: number) => { slept.push(ms); };
    expect((await new SshSsmTransport(target, flaky(2, "Connection closed by UNKNOWN port 65535") as never, sleep).run(["true"])).code).toBe(0);
    expect(slept).toEqual([2_000, 5_000]);
    slept.length = 0;
    expect((await new SshSsmTransport(target, flaky(9, "Connection closed by UNKNOWN port 65535") as never, sleep).run(["true"])).code).toBe(255);
    expect(slept).toHaveLength(3);
    slept.length = 0;
    expect((await new SshSsmTransport(target, flaky(1, "Permission denied (publickey)") as never, sleep).run(["true"])).code).toBe(255);
    expect(slept).toEqual([]);
    const permanent = "An error occurred (TargetNotConnected) when calling the StartSession operation\nConnection closed by UNKNOWN port 65535";
    expect((await new SshSsmTransport(target, flaky(1, permanent) as never, sleep).run(["true"])).code).toBe(255);
    expect(slept).toEqual([]);
    for (const proxyError of [
      "An error occurred (InvalidInstanceId) when calling the StartSession operation: Instance i-1 is not valid\nConnection closed by UNKNOWN port 65535",
    ]) {
      expect((await new SshSsmTransport(target, flaky(1, proxyError) as never, sleep).run(["true"])).code).toBe(255);
      expect(slept).toEqual([]);
    }
    // A throttled StartSession clears on its own, so it gets the same backoff (design §9.3, the owner's call).
    for (const throttled of ["ThrottlingException", "RequestLimitExceeded"]) {
      const e = `An error occurred (${throttled}) when calling the StartSession operation: Rate exceeded\nConnection closed by UNKNOWN port 65535`;
      slept.length = 0;
      expect((await new SshSsmTransport(target, flaky(2, e) as never, sleep).run(["true"])).code).toBe(0);
      expect(slept).toEqual([2_000, 5_000]);
      // Three retries, then the call fails with the throttling error.
      slept.length = 0;
      calls.length = 0;
      const r = await new SshSsmTransport(target, flaky(9, e) as never, sleep).run(["true"]);
      expect([r.code, calls.length, slept]).toEqual([255, 4, [2_000, 5_000, 10_000]]);
      expect(r.stderr).toContain(throttled);
    }
  });

  it("reads the ProxyCommand's own error from its file, since ssh's ControlMaster hides it, and doesn't retry it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-"));
    const t = { ...target, dir };
    expect(sshConfig(t)).toMatch(new RegExp(`portNumber=%p --region us-west-2 2>'?${join(dir, "proxy.err").replace(/[/.]/g, "\\$&")}'?\n`));
    const slept: number[] = [];
    let runs = 0;
    const local = {
      async run(): Promise<ExecResult> {
        runs++;
        writeFileSync(join(dir, "proxy.err"), "An error occurred (InvalidInstanceId) when calling the StartSession operation: i-1 is not valid\n");
        return { code: 255, stdout: "", stderr: "Connection closed by UNKNOWN port 65535", truncated: false };
      },
    };
    expect((await new SshSsmTransport(t, local as never, async (ms) => { slept.push(ms); }).run(["true"])).code).toBe(255);
    expect([runs, slept]).toEqual([1, []]);
  });

  it("doesn't retry any error the ProxyCommand reported, listed or not (design §9.3)", async () => {
    for (const reported of [
      "\nCould not connect to the endpoint URL: \"https://ssm.us-west-2.amazonaws.com/\"\n",
      "aws: error: argument --target: expected one argument\n",
      "SessionId: s-1 : Your session timed out due to inactivity\n",
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "ssh-"));
      let runs = 0;
      const local = {
        async run(): Promise<ExecResult> {
          runs++;
          writeFileSync(join(dir, "proxy.err"), reported);
          return { code: 255, stdout: "", stderr: "Connection closed by UNKNOWN port 65535", truncated: false };
        },
      };
      const slept: number[] = [];
      expect((await new SshSsmTransport({ ...target, dir }, local as never, async (ms) => { slept.push(ms); }).run(["true"])).code).toBe(255);
      expect([runs, slept]).toEqual([1, []]);
    }
  });

  it("retries a throttled StartSession the ProxyCommand reported in its file (design §9.3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-"));
    let runs = 0;
    const local = {
      async run(): Promise<ExecResult> {
        writeFileSync(join(dir, "proxy.err"), ++runs < 3 ? "An error occurred (ThrottlingException) when calling the StartSession operation: Rate exceeded\n" : "");
        return runs < 3 ? { code: 255, stdout: "", stderr: "Connection closed by UNKNOWN port 65535", truncated: false } : { code: 0, stdout: "ok", stderr: "", truncated: false };
      },
    };
    const slept: number[] = [];
    expect((await new SshSsmTransport({ ...target, dir }, local as never, async (ms) => { slept.push(ms); }).run(["true"])).code).toBe(0);
    expect([runs, slept]).toEqual([3, [2_000, 5_000]]);
  });

  it("still retries a pre-handshake close when the ProxyCommand reported nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-"));
    let runs = 0;
    const local = {
      async run(): Promise<ExecResult> {
        writeFileSync(join(dir, "proxy.err"), runs === 0 ? "" : "\n");
        return ++runs < 2 ? { code: 255, stdout: "", stderr: "Connection closed by UNKNOWN port 65535", truncated: false } : { code: 0, stdout: "ok", stderr: "", truncated: false };
      },
    };
    expect((await new SshSsmTransport({ ...target, dir }, local as never, async () => {}).run(["true"])).code).toBe(0);
    expect(runs).toBe(2);
  });

  it("detaches boots with setsid, nohup and flock", async () => {
    const local = new FakeLocal();
    await new SshSsmTransport(target, local).detach("docker compose up -d; echo $? > /c/boot/b.done", "/c/boot/b.log");
    expect(local.runs[0]!.at(-1)).toMatch(/^sh -c 'mkdir -p \/c\/boot && setsid nohup flock \/c\/boot\/boot.lock sh -c .* >> \/c\/boot\/b.log 2>&1 < \/dev\/null &'$/);
  });

  it("forwards the edge on the shared connection", async () => {
    const local = new FakeLocal();
    const up = await new SshSsmTransport(target, local).forward(7480);
    expect(local.runs[0]).toEqual(["ssh", "-F", "/s/env_1/ssh/config", "-O", "forward", "-L", `127.0.0.1:${up.port}:127.0.0.1:7480`, "pixie-env"]);
  });

});

describe("no VM in a region without the account sweeper (SWP-11)", () => {
  const probe = (found: boolean) => {
    const asked: string[] = [];
    return { asked, guard: (skipRegions: string[] = []): SweeperGuard => ({ skipRegions, probe: { lastRun: async (region) => { asked.push(region); return { found, lastRunAt: null }; } } }) };
  };

  it("refuses provision as policy, sending a person to the service's support, and launches nothing", async () => {
    const p = probe(false);
    const { api, host } = setup(p.guard());
    const err = await host.ensureHost(spec(), ctx).catch((e) => e);
    expect(err.error).toMatchObject({ code: "policy", retryable: false, message: expect.stringMatching(/refusing provision in us-west-2: the account has no sweeper there/) });
    expect(err.error.needsHuman).toMatch(/service's support/);
    expect(p.asked).toEqual(["us-west-2"]);
    expect(api.launches).toEqual([]);
  });

  it("launches once the region has a sweeper, or when the operator opted the region out", async () => {
    const installed = probe(true);
    const a = setup(installed.guard());
    await a.host.ensureHost(spec(), ctx);
    expect(a.api.launches).toHaveLength(1);
    const skipped = probe(false);
    const b = setup(skipped.guard(["us-west-2"]));
    await b.host.ensureHost(spec(), ctx);
    expect(b.api.launches).toHaveLength(1);
    expect(skipped.asked).toEqual([]);
  });
});

describe("waking an env from the sweeper's snapshot (RST-2)", () => {
  it("registers a private image from the snapshot, launches from it with fresh keys, then deregisters the image and deletes the snapshot", async () => {
    const { api, host, envsDir } = setup();
    const first = await host.ensureHost(spec(), ctx);
    const oldKey = readFileSync(join(envsDir, "env_1", "ssh", "host_ed25519.pub"), "utf8");
    const oldClient = readFileSync(join(envsDir, "env_1", "ssh", "id_ed25519.pub"), "utf8");
    api.startPending = true;
    // The sweeper stopped, snapshotted and terminated it.
    api.instances.get(first.id)!.state = "terminated";
    api.snapshots.set("snap-1", { id: "snap-1", state: "completed", tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1" } });

    // A wake keeps the env's generation, so the launch can't reuse the first one's token.
    const restored = await host.ensureHost(spec({ restoreFrom: "snap-1" }), ctx);
    expect(restored.id).not.toBe(first.id);
    const launch = api.launches.at(-1)!;
    expect(launch.imageId).toBe("ami-restore-1");
    expect(api.instances.get(restored.id)!.imageId).toBe("ami-restore-1");
    expect(launch.tags).toMatchObject({ "pixie:env": "env_1", "pixie:managed": "true", "pixie:hold": "7200" });
    // The image and the snapshot go only once the new VM is seen running.
    expect(api.calls).toEqual(["registerImage snap-1", `observed running ${restored.id}`, "deregisterImage ami-restore-1", "deleteSnapshot snap-1"]);
    expect(api.images.size).toBe(0);
    expect(api.snapshots.size).toBe(0);
    // A fresh host key, pinned for the new VM, and handed to it in user-data.
    const newKey = readFileSync(join(envsDir, "env_1", "ssh", "host_ed25519.pub"), "utf8");
    expect(newKey).not.toBe(oldKey);
    expect(launch.userData).toContain(newKey.trim());
    // And a fresh client key pair, whose public half the new VM authorizes instead of the lost one's.
    const newClient = readFileSync(join(envsDir, "env_1", "ssh", "id_ed25519.pub"), "utf8");
    expect(newClient).not.toBe(oldClient);
    expect(launch.userData).toContain(newClient.trim());
    expect(launch.userData).not.toContain(oldClient.trim());
  });

  it("retries a restore whose first VM is gone with a token of its own, and keeps one token across one attempt's subnets (GH-678)", async () => {
    const { api, host } = setup();
    api.snapshots.set("snap-1", { id: "snap-1", state: "completed", tags: {} });
    const first = await host.ensureHost(spec({ restoreFrom: "snap-1" }), ctx);
    // That VM was lost (stopped and terminated) while the env still had its snapshot to wake from.
    api.instances.get(first.id)!.state = "terminated";
    api.snapshots.set("snap-1", { id: "snap-1", state: "completed", tags: {} });
    // A second attempt from the same snapshot, at the same generation, whose first subnet has no capacity.
    api.noCapacity.add("subnet-a");
    const second = await host.ensureHost(spec({ restoreFrom: "snap-1" }), ctx);
    expect(second.id).not.toBe(first.id);
    const [t1, t2a, t2b] = api.launches.map((l) => l.clientToken);
    expect(api.launches.map((l) => l.subnetId)).toEqual(["subnet-a", "subnet-a", "subnet-b"]);
    expect(t2b).toBe(t2a);
    expect(t2a).not.toBe(t1);
    for (const t of [t1!, t2a!]) {
      expect(t.startsWith("env_1-g1-")).toBe(true);
      expect(t.length).toBeLessThanOrEqual(64);
    }
  });

  it("registers the image tagged as Pixie's and the env's, and finds it again on a retry instead of registering a second", async () => {
    const { api, host } = setup();
    api.snapshots.set("snap-1", { id: "snap-1", state: "completed", tags: {} });
    await api.registerImage({ name: "pixie-restore-env_1-snap-1", snapshotId: "snap-1", architecture: "x86_64", tags: {} });
    api.calls.length = 0;
    await host.ensureHost(spec({ restoreFrom: "snap-1" }), ctx);
    expect(api.launches.at(-1)!.imageId).toBe("ami-restore-1");
    expect(api.calls).toEqual(["registerImage snap-1", "deregisterImage ami-restore-1", "deleteSnapshot snap-1"]);
    const fresh = setup();
    fresh.api.snapshots.set("snap-2", { id: "snap-2", state: "completed", tags: {} });
    let registered: Record<string, unknown> = {};
    const reg = fresh.api.registerImage.bind(fresh.api);
    fresh.api.registerImage = async (r) => { registered = r; return reg(r); };
    await fresh.host.ensureHost(spec({ restoreFrom: "snap-2" }), ctx);
    expect(registered).toEqual({ name: "pixie-restore-env_1-snap-2", snapshotId: "snap-2", architecture: "x86_64", tags: { "pixie:managed": "true", "pixie:machine": "m1", "pixie:env": "env_1" } });
  });
});

describe("the EC2 runtime reads the region's sweeper in every reap scan (SWP-10)", () => {
  const scan = async (rt: ComposeOnHostRuntime) => {
    const payload = { runtime: "ec2", project: "shop", machineId: "m1", scope: { region: "us-west-2" } };
    const job = { id: "job_1", kind: "reap_scan", payload } as never;
    return STEPS.reap_scan({ job, runtime: rt, ctx, deps: {} as never, observe() {}, secretValues: new Set() }) as Promise<{ sweeper?: unknown }>;
  };

  it("puts the probe's /pixie/sweeper/last-run, stale or absent, in the scan's result", async () => {
    const asked: string[] = [];
    let answer = { found: true, lastRunAt: Date.UTC(2026, 9, 29, 8) as number | null };
    const guard: SweeperGuard = { skipRegions: [], probe: { lastRun: async (region) => { asked.push(region); return answer; } } };
    const { rt } = setup(guard);
    expect((await scan(rt)).sweeper).toEqual({ found: true, lastRunAt: Date.UTC(2026, 9, 29, 8) });
    answer = { found: false, lastRunAt: null };
    expect((await scan(rt)).sweeper).toEqual({ found: false, lastRunAt: null });
    // Every scan asks again, for the scan's region.
    expect(asked).toEqual(["us-west-2", "us-west-2"]);
  });

  it("leaves it out when this envd doesn't check a sweeper, or the read fails, rather than reporting one", async () => {
    expect((await scan(setup().rt)).sweeper).toBeUndefined();
    const failing: SweeperGuard = { skipRegions: [], probe: { lastRun: async () => { throw Object.assign(new Error("throttled"), { name: "ThrottlingException" }); } } };
    expect((await scan(setup(failing).rt)).sweeper).toBeUndefined();
  });
});
