/**
 * The builder VMs (design §5.7 The builder VM, GH-983): one fresh VM per image build, launched for it with only an
 * encrypted root disk and terminated when the build ends, so no VM or disk outlives a build. Each is tagged with its
 * build, by which a restarted envd finds it again. It isn't a Runtime, because it holds no environment: it gives I7 a
 * HostTransport over SSH over SSM.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { jobError } from "../../protocol/jobs.js";
import type { BuilderHandle } from "../../protocol/images.js";
import type { HostTransport, SecretFiles, StepContext } from "../types.js";
import { builderUserData, IDLE_TIMER } from "./builder-bootstrap.js";
import { STATE_DIR } from "./bootstrap.js";
import type { BuilderParams } from "./builder-params.js";
import { expiresTag, isCapacityError, type Ec2BuilderApi, type InstanceInfo, type VolumeInfo } from "./ec2-api.js";
import { guard, hostKeys, waitBootstrapped, waitInstanceState, type WaitOpts } from "./ec2-host.js";
import { controlDir, prepareControlDir, SshSsmTransport, writeSshFiles, type LocalRunner, type SshTarget } from "./ssh-ssm.js";
import { requireSweeper, type SweeperGuard } from "./sweeper-state.js";

/** A builder VM shuts itself down this long after its build's deadline: time to boot before the build and push after it. */
const SHUTDOWN_GRACE_MINUTES = 30;
/** The account sweeper terminates a builder VM this long after it should have shut itself down. */
const SWEEP_GRACE_MINUTES = 30;
/** A VM whose build ended, and that envd never terminated, shuts itself down after this long with no build queued. */
const IDLE_MINUTES = 10;
/** A pool VM shuts itself down, and so terminates, this long after its first boot if envd never stopped it. */
const POOL_BOOT_MINUTES = 60;

export interface BuilderVmOptions {
  /** ~/.pixie-env/builders: <region>/ssh holds the builders' keys, and <region>/ssh/<instance> each VM's SSH files. */
  buildersDir: string;
  machineId: string;
  api: (region: string) => Ec2BuilderApi;
  local: LocalRunner;
  /** The registry builds push to; the builder logs in to it with its instance role. */
  registry: string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs?: number;
  bootstrapTimeoutMs?: number;
  controlDir?: string;
  /** The account sweeper: no builder is launched in a region without one (design §12.5). */
  sweeper?: SweeperGuard;
  /** On the account executor, where the builder's keys also live, as `builders/<region>/ssh` (ACX-4). */
  keyFiles?: SecretFiles;
  /**
   * The organization these builders belong to, on an executor that serves several: each VM carries it as `pixie:tenant`
   * and is found by it, so no organization's build is found on another's VM.
   */
  tenant?: string;
  /** How the builder reaches the registry: its own role (the default), or a token the executor writes before each build. */
  registryLogin?: "role" | "token";
  /** The executor's pool of stopped builder VMs, which builds take from before launching one (GH-983). */
  pool?: BuilderPool;
  /** The pool's own VMs, which belong to no organization, have the executor's keys, kept as `builders/pool/<region>/ssh`. */
  keysAs?: "pool";
}

/** Every builder VM's tags. */
export function builderTags(machineId: string, region: string): Record<string, string> {
  return { "pixie:managed": "true", "pixie:machine": machineId, "pixie:role": "builder", "pixie:region": region };
}

/**
 * The tags of the data volume a builder kept between builds had before GH-983. Its own tag tells it from a builder's
 * root volume, which carries the instance's tags. Only `remove` and the reaper's report still look for one.
 */
export function builderDataTags(machineId: string, region: string): Record<string, string> {
  return { ...builderTags(machineId, region), "pixie:volume": "builder-data" };
}

export class BuilderVm {
  private tags(region: string): Record<string, string> {
    return { ...builderTags(this.opts.machineId, region), ...(this.opts.tenant ? { "pixie:tenant": this.opts.tenant } : {}) };
  }
  private dataTags(region: string): Record<string, string> {
    return { ...this.tags(region), "pixie:volume": "builder-data" };
  }

  private readonly transports = new Map<string, SshSsmTransport>();
  /** Per region, the last key lookup, so builds launched at once make the keys once. */
  private readonly keying = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: BuilderVmOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return (this.opts.sleep ?? ((t, s) => new Promise<void>((r, j) => {
      const h = setTimeout(r, t);
      s?.addEventListener("abort", () => { clearTimeout(h); j(s.reason); }, { once: true });
    })))(ms, signal);
  }
  private waits(ctx: StepContext): WaitOpts {
    return { now: () => this.now(), sleep: (ms, s) => this.sleep(ms, s), pollMs: this.opts.pollMs ?? 5_000, ctx };
  }
  private api(p: { region: string }): Ec2BuilderApi {
    return this.opts.api(p.region);
  }
  private sshDir(region: string): string {
    return join(this.opts.buildersDir, region, "ssh");
  }
  private keys(region: string) {
    // Each organization's builders have keys of their own, kept under its own name.
    const name = this.opts.keysAs === "pool" ? `builders/pool/${region}/ssh` : this.opts.tenant ? `builders/${this.opts.tenant}/${region}/ssh` : `builders/${region}/ssh`;
    const run = (this.keying.get(region) ?? Promise.resolve()).catch(() => {})
      .then(() => hostKeys(this.sshDir(region), this.opts.local, this.opts.keyFiles ? { files: this.opts.keyFiles, name } : undefined));
    this.keying.set(region, run);
    return run;
  }

  /**
   * A VM for one build: a stopped one from the executor's pool, else one launched now, either way bootstrapped. On a
   * capacity error a launch tries another type of the same family, then another zone. The VM shuts itself down, and so
   * terminates, a margin after the build's deadline, and the account sweeper terminates it a margin after that.
   */
  async launch(p: BuilderParams, build: { id: string; deadlineSeconds: number }, ctx: StepContext): Promise<BuilderHandle> {
    const shutdownMinutes = Math.ceil(build.deadlineSeconds / 60) + SHUTDOWN_GRACE_MINUTES;
    const holdSeconds = (shutdownMinutes + SWEEP_GRACE_MINUTES) * 60;
    const tags = {
      ...this.tags(p.region), "pixie:build": build.id, "pixie:hold": String(holdSeconds), "pixie:expires": expiresTag(this.now() + holdSeconds * 1000),
      Name: `pixie-builder-${build.id}`,
    };
    return (await this.opts.pool?.take(p, tags, shutdownMinutes, ctx)) ?? this.launchVm(p, tags, shutdownMinutes, build.id, ctx);
  }

  /** Launches a VM with these tags, armed to shut down after `shutdownMinutes`, and waits until it has bootstrapped. */
  private async launchVm(p: BuilderParams, tags: Record<string, string>, shutdownMinutes: number, what: string, ctx: StepContext): Promise<BuilderHandle> {
    await guard(() => requireSweeper(this.opts.sweeper, p.region, "launching a builder"));
    const api = this.api(p);
    const zones = await guard(() => api.subnetZones(p.subnets));
    const keys = await this.keys(p.region);
    await prepareControlDir(this.opts.controlDir ?? controlDir());
    const imageId = typeof p.ami === "string" ? p.ami : await guard(() => api.latestImage((p.ami as { owner: string }).owner, (p.ami as { name: string }).name));
    const userData = builderUserData({
      hostKey: keys.hostKey, hostKeyPub: keys.hostKeyPub, clientKeyPub: keys.clientKeyPub, idleMinutes: IDLE_MINUTES, shutdownMinutes,
      registry: this.opts.registry, ...(this.opts.registryLogin ? { registryLogin: this.opts.registryLogin } : {}),
    });
    // One suffix per launch: its retries stay idempotent, and a later attempt gets a VM of its own.
    const attempt = randomBytes(6).toString("hex");
    const types = await this.types(p, p.instance_type);
    let lastErr: unknown;
    for (const subnet of p.subnets) {
      for (const type of types) {
        try {
          const id = await guard(() => api.launch({
            clientToken: `${what}-${attempt}-${type}-${subnet}`.slice(0, 64), imageId, instanceType: type, subnetId: subnet, securityGroupId: p.security_group,
            instanceProfile: p.instance_profile, rootGb: p.root_gb, shutdownBehavior: "terminate", userData, tags,
          }));
          ctx.log({ level: "info", msg: `launched the builder ${id} (${type}) in ${subnet} for ${what}` });
          const handle = this.handle(p, id, type, zones[subnet] ?? "");
          try {
            await this.writeSsh(handle);
            await this.waitReady(handle, ctx);
          } catch (err) {
            // A VM that never became ready serves no build: it goes now, not at its deadline.
            await this.terminate(handle).catch(() => {});
            throw err;
          }
          return handle;
        } catch (err) {
          if (!isCapacityError(err)) throw err;
          lastErr = err;
          ctx.log({ level: "warn", msg: `no capacity for the builder as ${type} in ${subnet}: ${(err as Error).message}` });
        }
      }
    }
    throw jobError("capacity", `no capacity for the builder (${p.instance_type} family) in ${p.subnets.join(", ")}: ${(lastErr as Error)?.message ?? ""}`, { retryable: true });
  }

  /** The pool's tags: the executor's builder tags, never an organization's or a build's. */
  poolTags(region: string): Record<string, string> {
    return { ...builderTags(this.opts.machineId, region), "pixie:pool": "ready" };
  }

  /** A pool VM: launched, bootstrapped, then stopped before it ever runs a build, and held abandon_days. */
  async launchPooled(p: BuilderParams, ctx: StepContext): Promise<void> {
    const holdSeconds = p.abandon_days * 86_400;
    const h = await this.launchVm(p, {
      ...this.poolTags(p.region), "pixie:hold": String(holdSeconds), "pixie:expires": expiresTag(this.now() + holdSeconds * 1000), Name: "pixie-builder-pool",
    }, POOL_BOOT_MINUTES, "pool", ctx);
    await this.drop(h.instanceId);
    const api = this.api(p);
    try {
      await guard(() => api.stop(h.instanceId));
      await waitInstanceState(api, h.instanceId, "stopped", this.waits(ctx));
    } catch (err) {
      await this.terminate(h).catch(() => {});
      throw err;
    }
  }

  /** Pool VMs this process claimed: EC2's tag reads are eventually consistent, so a claim just made may still read as ready. */
  private readonly claimed = new Set<string>();

  /** Marks one stopped pool VM of the type as the build's, with the build's tags, before anything else sees it as ready. */
  async claimPooled(p: BuilderParams, tags: Record<string, string>): Promise<InstanceInfo | null> {
    const api = this.api(p);
    const inst = (await guard(() => api.findByTags(this.poolTags(p.region))))
      .find((i) => i.state === "stopped" && i.instanceType === p.instance_type && !this.claimed.has(i.id));
    if (!inst) return null;
    this.claimed.add(inst.id);
    await guard(() => api.tag([inst.id], { ...tags, "pixie:pool": "taken" }));
    return inst;
  }

  /**
   * Starts a claimed pool VM and waits until it is ready, then arms the build's shutdown, since the one user-data
   * armed went with the stop. A VM that fails any of it is terminated.
   */
  async startPooled(p: BuilderParams, inst: InstanceInfo, shutdownMinutes: number, ctx: StepContext): Promise<BuilderHandle> {
    const h: BuilderHandle = { ...this.handle(p, inst.id, inst.instanceType ?? p.instance_type, ""), pooled: true };
    try {
      await guard(() => this.api(p).start(inst.id));
      await this.writeSsh(h);
      await this.waitReady(h, ctx);
      const armed = await (await this.transport(h)).run(["sudo", "-n", "shutdown", "-h", `+${shutdownMinutes}`, "pixie: the build's deadline passed"]);
      if (armed.code !== 0) throw new Error(`arming its shutdown failed: ${armed.stderr.trim()}`);
    } catch (err) {
      await this.terminate(h).catch(() => {});
      throw err;
    }
    return h;
  }

  /** The pool VMs of the type that are ready or being made ready. */
  async pooledCount(p: BuilderParams): Promise<number> {
    return (await guard(() => this.api(p).findByTags(this.poolTags(p.region))))
      .filter((i) => i.instanceType === p.instance_type && i.state !== "shutting-down" && i.state !== "terminated").length;
  }

  /** The running VM of a build, as a new envd finds it after a restart; null when there is none to go back to. */
  async find(p: BuilderParams, buildId: string): Promise<BuilderHandle | null> {
    const inst = (await guard(() => this.api(p).findByTags({ ...this.tags(p.region), "pixie:build": buildId })))
      .find((i) => i.state === "running" || i.state === "pending");
    if (!inst) return null;
    // A VM taken from the pool has the pool's keys.
    const owner = inst.tags["pixie:pool"] && this.opts.pool ? this.opts.pool.vm : this;
    // Keys made just now were never given to that VM, which would refuse them.
    if ((await owner.keys(p.region)).made) return null;
    const handle = { ...owner.handle(p, inst.id, inst.instanceType ?? p.instance_type, ""), ...(owner !== this ? { pooled: true } : {}) };
    await owner.writeSsh(handle);
    return handle;
  }

  /** Terminates a build's VM, which deletes its disk, and its SSH files here. A VM already gone is no error. */
  async terminate(h: BuilderHandle): Promise<void> {
    if (h.pooled && this.opts.pool) return this.opts.pool.vm.terminate(h);
    await this.drop(h.instanceId);
    const api = this.opts.api(h.region);
    const [inst] = await guard(() => api.describe([h.instanceId]));
    if (inst && inst.state !== "terminated" && inst.state !== "shutting-down") await guard(() => api.terminate(h.instanceId));
    await rm(h.sshDir, { recursive: true, force: true });
  }

  /** The builder VMs running or starting now for builds; a pool VM still being made ready serves none yet. */
  async list(p: BuilderParams): Promise<InstanceInfo[]> {
    return (await guard(() => this.api(p).findByTags(this.tags(p.region))))
      .filter((i) => (i.state === "running" || i.state === "pending") && i.tags["pixie:pool"] !== "ready");
  }

  /** Terminates every running builder VM at once (admin.builderStop), which ends their builds; returns how many. */
  async terminateAll(p: BuilderParams): Promise<number> {
    const running = await this.list(p);
    for (const i of running) {
      await this.drop(i.id);
      await guard(() => this.api(p).terminate(i.id));
    }
    return running.length;
  }

  /**
   * Removes every builder VM for good, as when its organization leaves the executor (#625), and any data volume a
   * builder kept between builds left behind, before GH-983: terminates every VM its tags find, waits until each is
   * gone, then deletes the volumes. What is already gone counts for nothing and is no error, so a retried purge removes
   * only what is left. Waiting heartbeats the job; a VM or disk still busy after `timeoutMs` fails it as retryable.
   */
  async remove(p: Pick<BuilderParams, "region">, ctx: StepContext, timeoutMs = 10 * 60_000): Promise<{ vms: number; disks: number }> {
    const api = this.api(p);
    const live = (i: InstanceInfo) => i.state !== "terminated";
    const insts = (await guard(() => api.findByTags(this.tags(p.region)))).filter(live);
    let vms = 0;
    for (const i of insts) {
      await this.drop(i.id);
      if (i.state !== "shutting-down") {
        await guard(() => api.terminate(i.id));
        vms++;
        ctx.log({ level: "info", msg: `terminated the builder ${i.id}` });
      }
    }
    const until = this.now() + timeoutMs;
    const wait = async (what: string) => {
      if (this.now() > until) throw jobError("timeout", `removing the builder: ${what}`, { retryable: true });
      await ctx.heartbeat();
      await this.sleep(this.opts.pollMs ?? 5_000, ctx.signal);
    };
    // A kept builder's data volume stays attached until its VM has shut down.
    for (let left = insts.map((i) => i.id); left.length;) {
      left = (await guard(() => api.describe(left))).filter(live).map((i) => i.id);
      if (left.length) await wait(`${left.join(", ")} is still shutting down`);
    }
    let disks = 0;
    for (const v of await guard(() => api.findVolumes(this.dataTags(p.region)))) {
      for (let cur: VolumeInfo | undefined = v; ;) {
        if (!cur || cur.state === "deleting" || cur.state === "deleted") break;
        if ((cur.state === "available" || cur.state === "error") && !cur.attachedTo) {
          await guard(() => api.deleteVolume(cur!.id));
          disks++;
          ctx.log({ level: "info", msg: `deleted the builder's cache disk ${cur.id}` });
          break;
        }
        await wait(`its cache disk ${cur.id} is ${cur.attachedTo ? `still attached to ${cur.attachedTo}` : cur.state}`);
        [cur] = await guard(() => api.describeVolumes([v.id]));
      }
    }
    return { vms, disks };
  }

  /** Whether the VM's idle timer is armed: no build is admitted without it (design §12.2). */
  async idleArmed(h: BuilderHandle): Promise<boolean> {
    return (await (await this.transport(h)).run(["systemctl", "is-active", "--quiet", IDLE_TIMER])).code === 0;
  }

  async transport(h: BuilderHandle): Promise<HostTransport & { pipeCommand(argv: string[]): string[] }> {
    if (h.pooled && this.opts.pool) return this.opts.pool.vm.transport(h);
    let t = this.transports.get(h.instanceId);
    if (!t) {
      await prepareControlDir(this.opts.controlDir ?? controlDir());
      // A replacement executor has the builders' keys only in Secrets Manager (ACX-4).
      if (!existsSync(join(h.sshDir, "config"))) await this.writeSsh(h);
      t = new SshSsmTransport(this.target(h), this.opts.local);
      this.transports.set(h.instanceId, t);
    }
    return t;
  }

  private handle(p: BuilderParams, instanceId: string, instanceType: string, az: string): BuilderHandle {
    return { region: p.region, instanceId, volumeId: "", az, instanceType, sshDir: join(this.sshDir(p.region), instanceId) };
  }

  /** The VM's own SSH config and pinned host key, beside a copy of the client key, so VMs running at once never share them. */
  private async writeSsh(h: BuilderHandle): Promise<void> {
    const keys = await this.keys(h.region);
    await writeSshFiles(this.target(h), keys.hostKeyPub);
    const key = join(h.sshDir, "id_ed25519");
    await copyFile(join(this.sshDir(h.region), "id_ed25519"), key);
    await chmod(key, 0o600);
  }

  /** The type asked for first, then the family's others, nearest in size first, larger before smaller. */
  private async types(p: BuilderParams, type: string): Promise<string[]> {
    const family = type.split(".")[0]!;
    const all = await guard(() => this.api(p).familyTypes(family)).catch(() => []);
    const want = all.find((t) => t.type === type)?.vcpus ?? 0;
    const others = all.filter((t) => t.type !== type && t.vcpus >= 4)
      .sort((a, b) => Math.abs(a.vcpus - want) - Math.abs(b.vcpus - want) || b.vcpus - a.vcpus).map((t) => t.type);
    return [type, ...others.slice(0, 2)];
  }

  /** Running, bootstrapped and with Docker up. */
  private async waitReady(h: BuilderHandle, ctx: StepContext): Promise<void> {
    await waitInstanceState(this.opts.api(h.region), h.instanceId, "running", this.waits(ctx));
    // Through sudo: a connection opened before user-data added ubuntu to the docker group never gains it.
    await waitBootstrapped(await this.transport(h), h.instanceId, { ...this.waits(ctx), timeoutMs: this.opts.bootstrapTimeoutMs ?? 20 * 60_000 }, () => this.drop(h.instanceId),
      ["sh", "-c", `test -f ${STATE_DIR}/bootstrapped && sudo -n docker info >/dev/null 2>&1`]);
  }

  private async drop(instanceId: string): Promise<void> {
    const t = this.transports.get(instanceId);
    this.transports.delete(instanceId);
    await t?.close();
  }

  private target(h: BuilderHandle): SshTarget {
    return { instanceId: h.instanceId, region: h.region, dir: h.sshDir, controlDir: this.opts.controlDir ?? controlDir() };
  }
}

/**
 * The executor's pool of stopped builder VMs (GH-983): per instance type, `pool_size` VMs that bootstrapped and then
 * stopped without running any build, so they hold no organization's token, secret or source. A build takes one,
 * which then serves that build alone and is terminated after it, and the pool is filled again behind it. A VM in the
 * pool belongs to no organization, so it has the executor's keys, never an organization's.
 */
export class BuilderPool {
  /** Claims run one at a time, so no two builds start the same VM. */
  private claiming: Promise<unknown> = Promise.resolve();
  /** Per region and type, the fill running now. */
  private readonly filling = new Map<string, Promise<number>>();

  constructor(readonly vm: BuilderVm) {}

  /**
   * A stopped pool VM of the build's type, re-tagged for the build and its organization, started, bootstrapped and
   * armed to shut down after `shutdownMinutes`; null when the pool has none, or the one taken failed to start.
   * Every take fills the pool again behind it.
   */
  async take(p: BuilderParams, tags: Record<string, string>, shutdownMinutes: number, ctx: StepContext): Promise<BuilderHandle | null> {
    if (p.pool_size <= 0) return null;
    const claim = this.claiming.catch(() => {}).then(() => this.vm.claimPooled(p, tags));
    this.claiming = claim;
    const inst = await claim;
    void this.fill(p, quiet).catch((err: unknown) => ctx.log({ level: "warn", msg: `filling the builder pool failed: ${err instanceof Error ? err.message : String(err)}` }));
    if (!inst) return null;
    try {
      const h = await this.vm.startPooled(p, inst, shutdownMinutes, ctx);
      ctx.log({ level: "info", msg: `started the builder ${inst.id} from the pool` });
      return h;
    } catch (err) {
      ctx.log({ level: "warn", msg: `the pool's builder ${inst.id} didn't start (${err instanceof Error ? err.message : String(err)}); launching one instead` });
      return null;
    }
  }

  /** Launches pool VMs of the type until `pool_size` are ready or being made ready; returns how many it launched. */
  fill(p: BuilderParams, ctx: StepContext): Promise<number> {
    const key = `${p.region}:${p.instance_type}`;
    const running = this.filling.get(key);
    if (running) return running;
    const run = (async () => {
      if (p.pool_size <= 0) return 0;
      const missing = Math.max(0, p.pool_size - (await this.vm.pooledCount(p)));
      await Promise.all(Array.from({ length: missing }, () => this.vm.launchPooled(p, ctx)));
      return missing;
    })().finally(() => this.filling.delete(key));
    this.filling.set(key, run);
    return run;
  }

  /** Waits for every fill running now. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.filling.values()]);
  }
}

/** A step context for work no job waits on, such as filling the pool. */
export const quiet: StepContext = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() };
