/**
 * The `ec2` host (design §5.6): one VM per environment, reached only through SSH over SSM, with a
 * self-stop timer the executor keeps re-arming. Stack logic is shared with local Docker through
 * ComposeOnHostRuntime.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { jobError, StepError, type HoldRenewal } from "../../protocol/jobs.js";
import type { HostObservation, HostSpec, Peak, RuntimeHandle, SourceSnapshot, Upstream } from "../../protocol/types.js";
import type { HostProvider } from "../compose-stack.js";
import type { HostTransport, RuntimeCaps, RuntimeReaper, SecretFiles, StepContext } from "../types.js";
import { ECR_REGISTRY, HOST_SH, HOST_USER, STATE_DIR, userData } from "./bootstrap.js";
import { expiresTag, isCapacityError, isCredentialsError, QUARANTINE_TAG, type Ec2Api, type Ec2BuilderApi, type Ec2RestoreApi, type InstanceInfo } from "./ec2-api.js";
import { controlDir, prepareControlDir, SshSsmTransport, writeSshFiles, type LocalRunner, type SshTarget } from "./ssh-ssm.js";
import { requireSweeper, type SweeperGuard } from "./sweeper-state.js";

/** How long a just-launched instance may be missing from DescribeInstances before it counts as gone. */
const NOT_FOUND_GRACE_MS = 2 * 60_000;

/** An EC2 host's parameters: where the hosted executor launches it and how large it is. */
export interface Ec2Params {
  region: string;
  subnet_ids: string[];
  security_group_id: string;
  instance_profile: string;
  instance_type: string;
  root_gb?: number;
  /** How a burstable type is charged past its baseline; an executor that serves several organizations sets `standard`. */
  cpu_credits?: "standard" | "unlimited";
  ami: { owner: string; name: string } | string;
  tags?: Record<string, string>;
  /** Private ECR registries the VM pulls images from; the instance profile must grant the pulls. */
  ecr_registries?: string[];
}

export interface Ec2HostOptions {
  envsDir: string;
  /** One API per region. */
  api: (region: string) => Ec2Api;
  local: LocalRunner;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs?: number;
  /** How long to wait for a new VM to finish its user-data. */
  bootstrapTimeoutMs?: number;
  /** Where SSH ControlMaster sockets go; default controlDir(). */
  controlDir?: string;
  /** The account sweeper: no VM is launched in a region without one, and reap scans read its last run (design §12.5). */
  sweeper?: SweeperGuard;
  /** On the account executor, where each env's keys also live, as `envs/<env id>/ssh` (ACX-4). */
  keyFiles?: SecretFiles;
}

const ROOT = (envId: string) => `/home/${HOST_USER}/pixie/${envId}`;


/**
 * The tags that mark a machine's resources as its own, for a reaper's lookups. An executor that serves several
 * organizations scans for one at a time, so a scan lists, renews and stops only that organization's resources.
 */
const own = (scope: { machineId: string; tenant?: string }): Record<string, string> =>
  ({ "pixie:managed": "true", "pixie:machine": scope.machineId, ...(scope.tenant ? { "pixie:tenant": scope.tenant } : {}) });
export class Ec2Host implements HostProvider {
  readonly kind = "ec2";
  readonly caps: RuntimeCaps = { remote: true, sleep: true, selfExpiry: true, persistentVolumes: true, isolation: "vm" };
  private readonly transports = new Map<string, SshSsmTransport>();

  constructor(private readonly opts: Ec2HostOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return (this.opts.sleep ?? ((t, s) => new Promise<void>((r, j) => {
      const h = setTimeout(r, t);
      s?.addEventListener("abort", () => { clearTimeout(h); j(s.reason); }, { once: true });
    })))(ms, signal);
  }

  layout(envId: string) {
    return { root: `${ROOT(envId)}/src`, compiledDir: `${ROOT(envId)}/compiled` };
  }

  private api(h: { region: string }): Ec2Api {
    return this.opts.api(h.region);
  }

  /**
   * Reuses the env's instance if one exists (found by its tags), else launches one, trying each subnet
   * in order on capacity errors. Each launch attempt draws a ClientToken of its own (env, generation and a random
   * suffix) and sends it to every subnet it tries, so RunInstances retried inside the attempt is idempotent, while
   * an attempt after the env's earlier VM is gone, which brings new keys and tags, never reuses an earlier token.
   */
  async ensureHost(spec: HostSpec, ctx: StepContext): Promise<RuntimeHandle> {
    const p = params(spec);
    const api = this.opts.api(p.region);
    const dir = join(this.opts.envsDir, spec.envId, "ssh");
    await prepareControlDir(this.opts.controlDir ?? controlDir());
    const existing = (await guard(() => api.findByTags({ "pixie:env": spec.envId, "pixie:machine": spec.tags["pixie:machine"]! })))
      .filter((i) => i.state !== "terminated" && i.state !== "shutting-down");
    // A VM restored from a snapshot gets a key pair and host key of its own, never the lost VM's (design §12.5).
    if (spec.restoreFrom && !existing.length) {
      await rm(dir, { recursive: true, force: true });
      await this.opts.keyFiles?.remove(`envs/${spec.envId}/ssh`);
    }
    const keys = await this.keys(dir, spec.envId);
    const launchAt = api.serverTime() ?? this.now();
    const tags = { ...p.tags, ...spec.tags, Name: `pixie-${spec.slug}`, "pixie:project": spec.project, "pixie:expires": expiresTag(launchAt + spec.holdMs) };
    let id = existing[0]?.id;
    const launched = !id;
    if (!id) {
      await guard(() => requireSweeper(this.opts.sweeper, p.region, "provision"));
      const imageId = spec.restoreFrom ? await this.restoreImage(spec, p)
        : typeof p.ami === "string" ? p.ami : await guard(() => api.latestImage((p.ami as { owner: string }).owner, (p.ami as { name: string }).name));
      const ud = userData({ hostKey: keys.hostKey, hostKeyPub: keys.hostKeyPub, clientKeyPub: keys.clientKeyPub, expiryUntil: Math.ceil(spec.expiry.idleUntil / 1000), ecrRegistries: p.ecr_registries });
      let lastErr: unknown;
      const clientToken = `${spec.envId.slice(0, 40)}-g${spec.generation}-${randomBytes(6).toString("hex")}`;
      for (const subnetId of p.subnet_ids) {
        try {
          id = await api.launch({
            clientToken, imageId, instanceType: p.instance_type, subnetId,
            securityGroupId: p.security_group_id, instanceProfile: p.instance_profile, rootGb: p.root_gb ?? 150, userData: ud, tags,
            ...(p.cpu_credits ? { cpuCredits: p.cpu_credits } : {}),
          });
          ctx.log({ level: "info", msg: `launched ${id} in ${subnetId}` });
          break;
        } catch (err) {
          lastErr = err;
          if (isCredentialsError(err)) throw credentials(err);
          if (!isCapacityError(err)) throw jobError("internal", `RunInstances failed: ${(err as Error).message}`);
          ctx.log({ level: "warn", msg: `no capacity in ${subnetId}: ${(err as Error).message}` });
        }
      }
      if (!id) throw jobError("capacity", `no capacity for ${p.instance_type} in ${p.subnet_ids.join(", ")}: ${(lastErr as Error)?.message ?? ""}`, { retryable: true });
    }
    const handle: RuntimeHandle = {
      kind: this.kind, id, envId: spec.envId, slug: spec.slug, project: spec.project, region: p.region,
      // The host's organization, on an executor that serves several: whoever acts on the host later can tell whose it is.
      ...(spec.tags["pixie:tenant"] ? { tenant: spec.tags["pixie:tenant"] } : {}),
      sshDir: dir,
      resources: [{ provider: "aws", kind: "ec2-instance", externalId: id, region: p.region, tags }],
    };
    try {
      await writeSshFiles(this.target(handle), keys.hostKeyPub);
      await this.waitState(handle, "running", ctx);
      await this.waitBootstrapped(handle, ctx);
    } catch (err) {
      // The env stores its instance only once the host is up, so a VM launched here that won't come up would
      // run until the reaper finds it. A retryable failure keeps it: the retry reuses it by its tags.
      if (launched && !(err instanceof StepError && err.error.retryable)) await this.abandon(handle, ctx);
      throw err;
    }
    if (spec.restoreFrom) await this.finishRestore(spec, p, ctx);
    return handle;
  }

  private restoreApi(p: Ec2Params): Ec2RestoreApi {
    const api = this.opts.api(p.region);
    if (!("registerImage" in api)) throw jobError("internal", "this EC2 API can't restore from a snapshot", { retryable: false });
    return api as Ec2RestoreApi;
  }

  /**
   * A private image whose root is the sweeper's snapshot of the env's disk, tagged with the env (design §12.5,
   * Restore). Its name makes a retry find the same image. The VM launched from it gets fresh keys through user-data.
   */
  private restoreImage(spec: HostSpec, p: Ec2Params): Promise<string> {
    const arch = /arm64/.test(typeof p.ami === "string" ? "" : String((p.ami as { name?: string }).name)) ? "arm64" : "x86_64";
    return guard(() => this.restoreApi(p).registerImage({
      name: restoreImageName(spec), snapshotId: spec.restoreFrom!, architecture: arch,
      tags: { "pixie:managed": "true", "pixie:machine": spec.tags["pixie:machine"]!, "pixie:env": spec.envId },
    }));
  }

  /** Once the restored VM runs: the image and the snapshot go. A failure leaves them to their holds and the sweeper. */
  private async finishRestore(spec: HostSpec, p: Ec2Params, ctx: StepContext): Promise<void> {
    const api = this.restoreApi(p);
    try {
      const image = await guard(() => api.imageByName(restoreImageName(spec)));
      if (image) await guard(() => api.deregisterImage(image));
      await guard(() => api.deleteSnapshot(spec.restoreFrom!));
      ctx.log({ level: "info", msg: `restored from ${spec.restoreFrom}; deleted it and its image` });
    } catch (err) {
      if ((err as { name?: string }).name === "InvalidSnapshot.NotFound") return;
      ctx.log({ level: "warn", msg: `cleaning up after restoring from ${spec.restoreFrom} failed (the sweeper removes it when its hold runs out): ${(err as Error).message}` });
    }
  }

  async inspectHost(h: RuntimeHandle): Promise<HostObservation> {
    const [info] = await guard(() => this.api(h as never).describe([h.id]));
    if (!info || info.state === "terminated") return { state: info ? "terminated" : "missing", bootstrapped: false, expiryArmedUntil: null };
    if (info.state !== "running") return { state: info.state === "shutting-down" ? "stopping" : info.state, bootstrapped: true, expiryArmedUntil: null };
    const t = await this.transport(h);
    const r = await t.run(["sh", "-c", `test -f ${STATE_DIR}/bootstrapped && ${HOST_SH} expiry`]);
    // 255 is ssh's own failure: the host wasn't reached, which says nothing about its timer.
    if (r.code === 255) throw jobError("host_lost", `can't reach ${h.id} over SSH: ${r.stderr.trim().split("\n").slice(-2).join(" ")}`, { retryable: true });
    const secs = Number(r.stdout.trim());
    return { state: "running", bootstrapped: r.code === 0, expiryArmedUntil: r.code === 0 && secs > 0 ? secs * 1000 : null };
  }

  async armExpiry(h: RuntimeHandle, until: number): Promise<number | null> {
    const t = await this.transport(h);
    const r = await t.run(["sudo", HOST_SH, "arm", String(Math.ceil(until / 1000))]);
    if (r.code !== 0) throw jobError("host_lost", `arming the self-stop timer failed: ${r.stderr.trim()}`, { retryable: true });
    return Number(r.stdout.trim()) * 1000;
  }

  async peak(h: RuntimeHandle): Promise<Peak> {
    const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
    const r = await (await this.transport(h)).run(["sudo", HOST_SH, "peaks"]);
    const [mem, disk, oom] = r.stdout.trim().split(/\s+/).map(Number);
    if (r.code !== 0 || !Number.isFinite(mem) || !Number.isFinite(disk)) throw new Error(`host.sh peaks failed: ${r.stderr.trim() || r.stdout.trim()}`);
    return { memoryGb: gb(mem!), diskGb: gb(disk!), oom: (oom ?? 0) > 0 };
  }

  async sleepHost(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    await this.dropTransport(h);
    await guard(() => this.api(h as never).stop(h.id));
    await this.waitState(h, "stopped", ctx);
  }

  async wakeHost(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    // A VM the abuse guard stopped stays stopped: starting it again would undo the stop within the minute.
    const [inst] = await guard(() => this.api(h as never).describe([h.id]));
    refuseQuarantined(inst, "environment");
    await guard(() => this.api(h as never).start(h.id));
    await this.waitState(h, "running", ctx);
    await this.waitBootstrapped(h, ctx);
  }

  async destroyHost(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    await this.dropTransport(h);
    const api = this.api(h as never);
    const [info] = await guard(() => api.describe([h.id]));
    if (info && info.state !== "terminated") {
      await guard(() => api.terminate(h.id));
      ctx.log({ level: "info", msg: `terminated ${h.id}` });
    }
    await this.deleteSnapshots(h, ctx);
    await rm(String(h.sshDir ?? join(this.opts.envsDir, String(h.envId), "ssh")), { recursive: true, force: true });
    await this.opts.keyFiles?.remove(`envs/${h.envId}/ssh`);
  }

  /**
   * The account sweeper's snapshots of the env's disk (design §12.5) go with it, each with any restore image still
   * registered on it. One already gone counts as deleted; one that can't be deleted is logged and left to its hold.
   */
  private async deleteSnapshots(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    const api = this.api(h as never);
    if (!("findSnapshots" in api)) return;
    const restore = api as Ec2RestoreApi;
    const envId = String(h.envId);
    let found: { id: string }[];
    try {
      found = await guard(() => restore.findSnapshots({ "pixie:managed": "true", "pixie:env": envId }));
    } catch (err) {
      ctx.log({ level: "warn", msg: `listing ${envId}'s snapshots failed (the sweeper removes them when their hold runs out): ${(err as Error).message}` });
      return;
    }
    const deleted: string[] = [];
    for (const { id } of found) {
      try {
        const image = await guard(() => restore.imageByName(`pixie-restore-${envId}-${id}`));
        if (image) await guard(() => restore.deregisterImage(image));
        await guard(() => restore.deleteSnapshot(id));
        deleted.push(id);
      } catch (err) {
        if ((err as { name?: string }).name === "InvalidSnapshot.NotFound") deleted.push(id);
        else ctx.log({ level: "warn", msg: `deleting snapshot ${id} of ${envId} failed (the sweeper removes it when its hold runs out): ${(err as Error).message}` });
      }
    }
    if (deleted.length) ctx.log({ level: "info", msg: `deleted ${deleted.length} snapshot${deleted.length === 1 ? "" : "s"} of ${envId}: ${deleted.join(", ")}` });
  }

  /** Terminates a VM this call launched that didn't come up; a failure here is logged, not thrown over the cause. */
  private async abandon(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    await this.dropTransport(h).catch(() => {});
    try {
      await this.api(h as never).terminate(h.id);
      ctx.log({ level: "warn", msg: `terminated ${h.id}, which didn't come up` });
    } catch (err) {
      ctx.log({ level: "error", msg: `terminating ${h.id} failed (the reaper will find it): ${(err as Error).message}` });
    }
  }

  async transport(h: RuntimeHandle): Promise<HostTransport> {
    let t = this.transports.get(h.id);
    if (!t) {
      // Its ControlPath directory: a process that never launched this host (a restarted or replacement executor) has none yet.
      await prepareControlDir(this.opts.controlDir ?? controlDir());
      // A replacement executor has the env's keys only in Secrets Manager: restore them and write the env's ssh config.
      const dir = String(h.sshDir ?? join(this.opts.envsDir, String(h.envId), "ssh"));
      if (this.opts.keyFiles && !existsSync(join(dir, "config")) && await this.opts.keyFiles.restore(`envs/${h.envId}/ssh`, dir)) {
        await writeSshFiles(this.target(h), await readFile(join(dir, "host_ed25519.pub"), "utf8"));
      }
      t = new SshSsmTransport(this.target(h), this.opts.local);
      this.transports.set(h.id, t);
    }
    return t;
  }

  async syncSource(h: RuntimeHandle, t: HostTransport, src: SourceSnapshot): Promise<{ bytes: number }> {
    return t.sync(src, this.layout(String(h.envId)).root);
  }

  upstream(_h: RuntimeHandle, t: HostTransport, edgeHostPort: number): Promise<Upstream> {
    return t.forward(edgeHostPort);
  }

  private async dropTransport(h: RuntimeHandle): Promise<void> {
    const t = this.transports.get(h.id);
    this.transports.delete(h.id);
    await t?.close();
  }

  private waitState(h: RuntimeHandle, want: "running" | "stopped", ctx: StepContext): Promise<void> {
    return waitInstanceState(this.api(h as never), h.id, want, this.waits(ctx));
  }

  private async waitBootstrapped(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    await waitBootstrapped(await this.transport(h), h.id, { ...this.waits(ctx), timeoutMs: this.opts.bootstrapTimeoutMs ?? 15 * 60_000 }, () => this.dropTransport(h));
  }

  private waits(ctx: StepContext): WaitOpts {
    return { now: () => this.now(), sleep: (ms, s) => this.sleep(ms, s), pollMs: this.opts.pollMs ?? 5_000, ctx };
  }

  private keys(dir: string, envId: string): Promise<{ hostKey: string; hostKeyPub: string; clientKeyPub: string }> {
    return hostKeys(dir, this.opts.local, this.opts.keyFiles ? { files: this.opts.keyFiles, name: `envs/${envId}/ssh` } : undefined);
  }

  private target(h: RuntimeHandle): SshTarget {
    return { instanceId: h.id, region: String(h.region), dir: String(h.sshDir), controlDir: this.opts.controlDir ?? controlDir() };
  }

  /** Envs of this machine's running or pending instances in the spec's region (design §8.5). */
  async liveHosts(spec: HostSpec, machineId: string): Promise<string[]> {
    const p = params(spec);
    const all = await guard(() => this.opts.api(p.region).findByTags({ "pixie:managed": "true", "pixie:machine": machineId }));
    return [...new Set(all.filter((i) => i.state === "running" || i.state === "pending").flatMap((i) => (i.tags["pixie:env"] ? [i.tags["pixie:env"]] : [])))];
  }

  /**
   * Writes each held env's pixie:expires, on its instance and volumes, and the builder's, on its instance and
   * data volume: AWS's time plus the hold that remains, with pixie:hold the hold's length (design §12.5). Any failure throws, leaving the tags
   * already written and the rest as they were.
   */
  private async renew(scope: { region: string; machineId: string; tenant?: string }, holds: Parameters<NonNullable<RuntimeReaper["renew"]>>[1]): Promise<HoldRenewal> {
    const api = this.opts.api(scope.region);
    const all = await guard(() => api.findByTags(own(scope)));
    const at = api.serverTime();
    if (at === null) throw new Error("EC2's responses carried no Date to renew holds from");
    const tag = (ids: string[], until: number, holdMs: number) =>
      guard(() => api.tag([...new Set(ids)], { "pixie:hold": String(Math.round(holdMs / 1000)), "pixie:expires": expiresTag(until) }));
    const disks = (is: InstanceInfo[]) => is.flatMap((i) => [i.id, ...(i.volumeIds ?? [])]);
    const out: HoldRenewal = { envs: [] };
    for (const h of holds.envs) {
      const mine = all.filter((i) => i.tags["pixie:env"] === h.envId);
      if (!mine.length) continue;
      await tag(disks(mine), at + h.remainingMs, h.holdMs ?? h.remainingMs);
      out.envs.push({ envId: h.envId, until: at + h.remainingMs });
    }
    if (holds.builderRemainingMs !== undefined) {
      // Only the data volume the builders row names, and only while it exists: an orphaned one runs out (design §12.3).
      const named = holds.builderVolumeId;
      const data = named && "findVolumes" in api
        ? (await guard(() => (api as Ec2BuilderApi).findVolumes({ ...own(scope), "pixie:role": "builder", "pixie:volume": "builder-data" })))
          .filter((v) => v.id === named)
        : [];
      // A builder VM of one build is held to its build's deadline, which its launch wrote (GH-983).
      const ids = [...disks(all.filter((i) => i.tags["pixie:role"] === "builder" && !i.tags["pixie:build"])), ...data.map((v) => v.id)];
      if (ids.length) {
        await tag(ids, at + holds.builderRemainingMs, holds.builderHoldMs ?? holds.builderRemainingMs);
        out.builderUntil = at + holds.builderRemainingMs;
      }
    }
    return out;
  }

  /** The reaper's view of this machine's instances (design §8.3). */
  readonly reaper: RuntimeReaper = {
    managed: (scope): Promise<InstanceInfo[]> =>
      guard(() => this.opts.api(scope.region).findByTags(own(scope))),
    snapshots: (scope) => {
      const api = this.opts.api(scope.region);
      return "findSnapshots" in api
        ? guard(() => (api as Ec2RestoreApi).findSnapshots(own(scope)))
        : Promise.resolve(null);
    },
    builderVolumes: (scope) => {
      const api = this.opts.api(scope.region);
      return "findVolumes" in api
        ? guard(() => (api as Ec2BuilderApi).findVolumes({ ...own(scope), "pixie:role": "builder", "pixie:volume": "builder-data" }))
        : Promise.resolve([]);
    },
    renew: (scope, holds) => this.renew(scope, holds),
    sweeper: (scope) => (this.opts.sweeper ? guard(() => this.opts.sweeper!.probe.lastRun(scope.region)) : Promise.resolve(null)),
    stop: (scope, id) => guard(() => this.opts.api(scope.region).stop(id)),
    terminate: (scope, id) => guard(() => this.opts.api(scope.region).terminate(id)),
  };
}

export interface WaitOpts {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs: number;
  ctx: StepContext;
}

/** Polls until the instance reaches `want`, heartbeating the job; fails when it is gone or after 10 minutes. */
export async function waitInstanceState(api: Ec2Api, id: string, want: "running" | "stopped", o: WaitOpts): Promise<void> {
  const start = o.now();
  const deadline = start + 10 * 60_000;
  for (;;) {
    const [info] = await guard(() => api.describe([id]));
    // DescribeInstances is eventually consistent: an instance RunInstances just returned can be "not found"
    // for a while, so only a lasting absence means it's gone.
    if (!info && o.now() - start < NOT_FOUND_GRACE_MS) {
      await o.ctx.heartbeat();
      await o.sleep(o.pollMs, o.ctx.signal);
      continue;
    }
    if (!info || info.state === "terminated") throw jobError("host_lost", `instance ${id} is gone`, { retryable: false });
    if (info.state === want) return;
    if (o.now() > deadline) throw jobError("timeout", `instance ${id} did not reach ${want}`, { retryable: true });
    await o.ctx.heartbeat();
    await o.sleep(o.pollMs, o.ctx.signal);
  }
}

/**
 * SSH answers once the SSM agent and sshd are up; the marker appears when user-data finished. `check`
 * is the command that says it has; `reconnect` drops a connection opened before the SSH user joined
 * the docker group, so later commands can reach the Docker socket.
 */
export async function waitBootstrapped(t: HostTransport, id: string, o: WaitOpts & { timeoutMs: number }, reconnect: () => Promise<void>,
  check: string[] = ["test", "-f", `${STATE_DIR}/bootstrapped`]): Promise<void> {
  const deadline = o.now() + o.timeoutMs;
  let last = "";
  for (let waited = false; ; waited = true) {
    const r = await t.run(check, { timeoutMs: 90_000 });
    if (r.code === 0) {
      if (waited) await reconnect();
      return;
    }
    last = r.stderr.trim();
    if (/aws: (command )?not found|SessionManagerPlugin is not found/i.test(last)) {
      throw jobError("credentials", `SSM is not usable from this machine: ${last}`, { retryable: false, needsHuman: "install the AWS CLI and the Session Manager plugin" });
    }
    if (o.now() > deadline) throw jobError("timeout", `instance ${id} did not finish bootstrapping: ${last}`, { retryable: false });
    await o.ctx.heartbeat();
    await o.sleep(o.pollMs, o.ctx.signal);
  }
}

/** The four key files of a host's SSH directory; its config and known_hosts are written from them. */
export const KEY_FILES = ["id_ed25519", "id_ed25519.pub", "host_ed25519", "host_ed25519.pub"];

/**
 * A client key and a host key, created once in `dir` and kept with the host they reach (design §13). With `keep`,
 * the keys also live in Secrets Manager (ACX-4): missing files are restored from it first, and new keys are saved there.
 */
/** The SSH keys in `dir`, restored from `keep` or generated when missing; `made` says this call generated them. */
export async function hostKeys(dir: string, local: LocalRunner, keep?: { files: SecretFiles; name: string }): Promise<{ hostKey: string; hostKeyPub: string; clientKeyPub: string; made: boolean }> {
  if (keep && !(await readFile(join(dir, "host_ed25519.pub"), "utf8").then(() => true, () => false))) await keep.files.restore(keep.name, dir);
  let made = false;
  for (const name of ["id_ed25519", "host_ed25519"]) {
    const path = join(dir, name);
    const exists = await readFile(`${path}.pub`, "utf8").then(() => true, () => false);
    if (exists) continue;
    await local.run(["mkdir", "-p", "-m", "700", dir]);
    const r = await local.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", `pixie-${name}`, "-f", path]);
    if (r.code !== 0) throw jobError("internal", `ssh-keygen failed: ${r.stderr.trim()}`);
    made = true;
  }
  if (keep && made) await keep.files.save(keep.name, dir, KEY_FILES);
  return {
    hostKey: await readFile(join(dir, "host_ed25519"), "utf8"),
    hostKeyPub: await readFile(join(dir, "host_ed25519.pub"), "utf8"),
    clientKeyPub: await readFile(join(dir, "id_ed25519.pub"), "utf8"),
    made,
  };
}

/** What a person does about a problem only the hosted service's staff can fix. */
const SUPPORT = "write to the service's support with this message";

/** Validates the host settings; the spec can never supply these. */
export function params(spec: HostSpec): Ec2Params {
  const p = spec.params as unknown as Partial<Ec2Params>;
  const missing = (["region", "subnet_ids", "security_group_id", "instance_profile", "instance_type", "ami"] as const).filter((k) => !p[k] || (Array.isArray(p[k]) && !(p[k] as unknown[]).length));
  if (missing.length) {
    throw jobError("policy", `the EC2 host settings of ${spec.project} are missing ${missing.join(", ")}`, { retryable: false, needsHuman: SUPPORT });
  }
  if (p.ecr_registries !== undefined && !Array.isArray(p.ecr_registries)) {
    throw jobError("policy", `the EC2 host settings of ${spec.project} have an ecr_registries that isn't a list`, { retryable: false, needsHuman: SUPPORT });
  }
  const bad = (p.ecr_registries ?? []).filter((r) => typeof r !== "string" || !ECR_REGISTRY.test(r));
  if (bad.length) {
    throw jobError("policy", `the EC2 host settings of ${spec.project} name ecr_registries that aren't ECR registries: ${bad.join(", ")}`, { retryable: false, needsHuman: SUPPORT });
  }
  return p as Ec2Params;
}

export function credentials(err: unknown) {
  return jobError("credentials", `the executor's AWS credentials failed: ${(err as Error).message}`, { retryable: false, needsHuman: SUPPORT });
}

/** Turns an AWS credentials failure into a credentials error. */
export async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isCredentialsError(err)) throw credentials(err);
    throw err;
  }
}

/** The private image a restore registers from the env's snapshot; one name per env and snapshot. */
export const restoreImageName = (spec: HostSpec): string => `pixie-restore-${spec.envId}-${spec.restoreFrom}`;

/** Refuses, for good, to start an instance that carries the abuse guard's tag: only the service's staff remove it. */
export function refuseQuarantined(inst: { id: string; tags: Record<string, string> } | undefined, what: "environment" | "builder"): void {
  const why = inst?.tags[QUARANTINE_TAG];
  if (why === undefined) return;
  throw jobError("policy", `this ${what}'s VM ${inst!.id} was stopped by the service's abuse guard${why ? ` (${why})` : ""} and is not started again`, {
    retryable: false, needsHuman: "write to the service's support with this message; the VM stays stopped until its staff clear it",
  });
}
