/**
 * The `ec2` builder kind (design §5.7 The builder VM, The runner; GH-983): the image API on builder VMs, one VM
 * launched for each build and terminated when it ends. The build runs as the systemd unit pixie-build-<id> in a
 * slice of its own, with the build's MemoryMax on both, so its RUN steps are limited and its OOM kills counted; its
 * secrets wait in a staging directory until the unit moves them into its private runtime directory, which systemd
 * removes when the unit ends. No build starts unless its VM's idle timer is armed.
 */
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { gzipSync } from "node:zlib";
import type { BuildEnded, BuilderHandle, BuilderStatus, BuildRecord, ReadFile } from "../../protocol/images.js";
import type { JobPayloads } from "../../protocol/jobs.js";
import { BUILDER_ROOT, BUILDER_SH, STAGE_DIR } from "../../runtime/ec2/builder-bootstrap.js";
import { quiet, type BuilderVm } from "../../runtime/ec2/builder.js";
import type { BuilderParams } from "../../runtime/ec2/builder-params.js";
import { REFRESH_MS, REPLACE_CREDS, registryCreds, startRegistry, type RegistryGrant } from "../../runtime/ec2/registry-access.js";
import type { S3Images } from "../../runtime/ec2/s3-images.js";
import type { HostTransport, StepContext } from "../../runtime/types.js";
import type { SecretResolver } from "../executor.js";
import type { ContextHost } from "./context.js";
import { conflictDetail, ImageBuilder, type BuilderHost, type ImageBuilderDeps, type ImageCheck, type StagedSecrets } from "./image-builder.js";
import { runnerScript, type RunPlan } from "./runner.js";
import { BuildServices } from "./service.js";

type Transport = HostTransport & { pipeCommand(argv: string[]): string[] };

/** How often waiting on a build tells the builder envd is still there (design §12.2). */
const CONTACT_EVERY_MS = 60_000;
/** A finished build's log is copied beside its record up to this size, so it reads with the builder stopped. */
const KEEP_LOG_BYTES = 8 * 1024 * 1024;

export const unitName = (buildId: string) => `pixie-build-${buildId}`;

/**
 * Starts a build's unit in the lowest build slot no running build holds: pixie-build-slot<N>.slice,
 * limited to the build's memory. BuildKit keys a RUN step's cache on its cgroup parent, so builds
 * share their cache only through stable slots; one build at a time per slot keeps the slice's
 * limit and OOM count the build's own. Run as root: `sh -c START_IN_SLOT sh <memory max> <systemd-run args…>`.
 */
export const START_IN_SLOT = `set -eu
mem=$1; shift
exec 9>"\${PIXIE_BUILDER_ROOT:-${BUILDER_ROOT}}/slots.lock"
flock 9
used=$(for u in $(systemctl list-units --plain --no-legend --state=active,activating,deactivating 'pixie-build-*.service' | awk '{print $1}'); do systemctl show -p Slice --value "$u"; done)
n=0
while printf '%s\\n' "$used" | grep -qx "pixie-build-slot$n.slice"; do n=$((n + 1)); done
slice=pixie-build-slot$n.slice
systemd-run --slice="$slice" "$@"
# RUN steps run under the slice, not the unit, so the slice carries the build's limit too.
systemctl set-property --runtime "$slice" MemoryMax="$mem" MemorySwapMax=0 || { systemctl stop "$UNIT"; exit 3; }
`;

/** At this share of its VM's disk used, a build is refused as disk_full instead of failing on its first write (GH-978). */
export const DISK_REFUSE_PCT = 95;

/** A build cache nobody pushed to is kept this long when the job names no plan (GH-983). */
export const CACHE_KEEP_DAYS = 7;
/** The tag each image repository's build cache is kept under, in the repository beside it named `<repo>-cache`, in the same storage. */
export const CACHE_TAG = "buildcache";

/** Whether the builder's Docker uses the containerd image store, without which its build driver can't export a registry cache. */
export async function hasContainerdStore(host: { run: HostTransport["run"] }): Promise<boolean> {
  const r = await host.run(["docker", "info", "--format", "{{json .DriverStatus}}"]);
  return r.code === 0 && r.stdout.includes("io.containerd.snapshotter");
}

/** The builder VM, over SSH over SSM. */
export class VmBuilderHost implements BuilderHost {
  readonly root = BUILDER_ROOT;
  readonly pollMs: number;
  private lastContact = 0;
  private credsWritten = 0;

  constructor(private readonly t: Transport, private readonly images: S3Images, private readonly opts: { pollMs?: number; registry?: () => Promise<RegistryGrant> } = {}) {
    this.pollMs = opts.pollMs ?? 2_000;
  }

  run: HostTransport["run"] = (argv, opts) => this.t.run(argv, opts);

  async readText(path: string): Promise<string | null> {
    const r = await this.t.run(["cat", path]);
    return r.code === 0 ? r.stdout : null;
  }

  async readBytes(path: string, from: number, max: number): Promise<{ data: Buffer; size: number } | null> {
    return this.readPart(path, `tail -c +$(( $2 + 1 )) "$1" | head -c "$3"`, [String(from), String(max)]);
  }

  async readTail(path: string, max: number): Promise<{ data: Buffer; size: number } | null> {
    return this.readPart(path, `tail -c "$2" "$1"`, [String(max)]);
  }

  /** The file's size on the first line, then the part as base64, so binary bytes survive the connection. */
  private async readPart(path: string, part: string, args: string[]): Promise<{ data: Buffer; size: number } | null> {
    const r = await this.t.run(["bash", "-c", `[ -f "$1" ] || exit 3; stat -c %s "$1"; ${part} | base64 -w0`, "bash", path, ...args]);
    if (r.code !== 0) return null;
    const nl = r.stdout.indexOf("\n");
    return { size: Number(r.stdout.slice(0, nl)), data: Buffer.from(r.stdout.slice(nl + 1).trim(), "base64") };
  }

  async writeText(path: string, content: string, mode = 0o600): Promise<void> {
    await this.t.writeFile(path, content, mode);
  }

  async appendText(path: string, text: string): Promise<void> {
    await this.t.run(["sh", "-c", `mkdir -p "$(dirname "$1")" && cat >> "$1"`, "sh", path], { stdin: text });
  }

  async removeTree(path: string): Promise<void> {
    await this.t.run(["rm", "-rf", path]);
  }

  async makeDir(path: string): Promise<void> {
    await this.t.run(["mkdir", "-p", path]);
  }

  context(log: (m: string) => void): ContextHost {
    return { root: this.root, log, run: this.run, indexPack: (mirror) => this.t.pipeCommand(["git", "-C", mirror, "index-pack", "--stdin"]) };
  }

  /** Into /run/pixie-stage/<id> (tmpfs, only the SSH user's); the unit moves them into /run/pixie-build-<id> as it starts. */
  async stageSecrets(_dir: string, buildId: string, secrets: { id: string; value: string }[], keys: { id: string; key: string }[]): Promise<StagedSecrets> {
    const stageDir = posix.join(STAGE_DIR, buildId);
    if (!secrets.length && !keys.length) return { secretsDir: null, secretArgs: [], ssh: [], vm: { stageDir } };
    const runtime = `/run/${unitName(buildId)}`;
    const secretArgs: string[] = [];
    const ssh: RunPlan["ssh"] = [];
    for (const s of secrets) {
      await this.t.writeFile(posix.join(stageDir, `secret-${s.id}`), s.value, 0o600);
      secretArgs.push("--secret", `id=${s.id},src=${runtime}/secret-${s.id}`);
    }
    for (const s of keys) {
      await this.t.writeFile(posix.join(stageDir, `key-${s.id}`), s.key.endsWith("\n") ? s.key : `${s.key}\n`, 0o600);
      ssh.push({ id: s.id, keyFile: `${runtime}/key-${s.id}` });
      secretArgs.push("--ssh", `${s.id}=${runtime}/ssh-${s.id}.sock`);
    }
    return { secretsDir: runtime, secretArgs, ssh, vm: { stageDir } };
  }

  async unstageSecrets(staged: StagedSecrets): Promise<void> {
    if (staged.vm) await this.t.run(["rm", "-rf", staged.vm.stageDir]);
  }

  /** None: the runner gives buildx its slot's slice as the cgroup parent, which it reads from its own cgroup. */
  buildxArgs(): string[] {
    return [];
  }

  /**
   * Loaded into the image store, then `docker push`ed by the runner, which reads the digest from RepoDigests. Every
   * layer, the base image's included, is compressed with zstd, which Docker's containerd image store keeps through the
   * push: an environment's VM unpacks zstd for much less CPU than gzip (docs/hosted-envd-service/fast-start.md).
   */
  pushOutput(ref: string, repo: string): { args: string[]; push: { ref: string; repo: string } } {
    return { args: ["--output", `type=docker,name=${ref},compression=zstd,force-compression=true,oci-mediatypes=true`], push: { ref, repo } };
  }

  async startRunner(plan: RunPlan, buildId: string, memoryGb: number | undefined): Promise<void> {
    const unit = unitName(buildId);
    await this.t.writeFile(posix.join(plan.dir, "run.sh"), runnerScript(plan), 0o700);
    const mem = memoryGb ? [`-p`, `MemoryMax=${memoryGb}G`, "-p", "MemorySwapMax=0"] : [];
    const r = await this.t.run(["sudo", "env", `UNIT=${unit}.service`, "sh", "-c", START_IN_SLOT, "sh", memoryGb ? `${memoryGb}G` : "infinity",
      `--unit=${unit}`, "--uid=ubuntu", "--gid=ubuntu", "--collect",
      "-p", "SupplementaryGroups=docker", "-p", `RuntimeDirectory=${unit}`, "-p", "RuntimeDirectoryMode=0700",
      // SIGTERM to the runner alone, which interrupts buildx and writes its result; the rest is killed after 30 s.
      "-p", "KillMode=mixed", "-p", "TimeoutStopSec=30",
      // An OOM kill under the build's slice ends the step, which reports it; systemd mustn't stop the unit for it.
      "-p", "OOMPolicy=continue", ...mem, "--setenv=HOME=/home/ubuntu", `--working-directory=${plan.dir}`,
      "/bin/bash", posix.join(plan.dir, "run.sh")], { timeoutMs: 60_000 });
    if (r.code === 3) throw new Error(`limiting ${unit}'s build slot to ${memoryGb} GB failed: ${r.stderr.trim()}`);
    if (r.code !== 0) throw new Error(`starting ${unit} failed: ${r.stderr.trim()}`);
  }

  async runnerAlive(_dir: string, buildId: string): Promise<boolean> {
    const r = await this.t.run(["systemctl", "is-active", `${unitName(buildId)}.service`]);
    return ["active", "activating", "deactivating", "reloading"].includes(r.stdout.trim());
  }

  async cancelRunner(_dir: string, buildId: string): Promise<void> {
    await this.t.run(["sudo", "systemctl", "stop", "--no-block", `${unitName(buildId)}.service`]);
  }

  /** systemd kills what is left of the unit and removes its runtime directory; secrets still staged go too. */
  async reapRunner(_dir: string, buildId: string): Promise<void> {
    const unit = `${unitName(buildId)}.service`;
    await this.t.run(["sh", "-c", `sudo systemctl stop "$1" 2>/dev/null; sudo systemctl reset-failed "$1" 2>/dev/null; rm -rf "$2"`, "sh", unit, posix.join(STAGE_DIR, buildId)]);
  }

  /**
   * Touches last-contact at most once a minute: a builder that stops hearing from envd stops itself after 30 minutes.
   * Every REFRESH_MS it also gives the VM's registry fresh credentials, since a build may outlast a session.
   */
  async waiting(): Promise<void> {
    if (this.credsWritten && Date.now() - this.credsWritten >= REFRESH_MS) await this.writeCreds().catch(() => {});
    if (Date.now() - this.lastContact < CONTACT_EVERY_MS) return;
    this.lastContact = Date.now();
    await this.t.run(["touch", posix.join(this.root, "last-contact")]);
  }

  /** Writes the registry's credentials and starts it on the VM; why it couldn't, or null. */
  async startRegistry(): Promise<string | null> {
    const g = await this.writeCreds();
    const r = await this.t.run(["sh", "-c", startRegistry(g)]);
    return r.code === 0 ? null : r.stderr.trim() || `exit ${r.code}`;
  }

  /** Writes the registry fresh credentials, which it reads before its current ones end. */
  async writeCreds(): Promise<RegistryGrant> {
    const g = await this.opts.registry!();
    const r = await this.t.run(["sh", "-c", REPLACE_CREDS], { stdin: registryCreds(g).content });
    if (r.code !== 0) throw new Error(`writing the registry's credentials failed: ${r.stderr.trim()}`);
    this.credsWritten = Date.now();
    return g;
  }

  /** How full the VM's disk is, in percent; null when the VM couldn't say. */
  async diskUsedPct(): Promise<number | null> {
    const r = await this.t.run(["sh", "-c", "df --output=pcent / | tail -1 | tr -dc 0-9"]);
    return r.code === 0 && r.stdout.trim() ? Number(r.stdout.trim()) : null;
  }

  /** Marks a build as queued, which holds the idle stop off. */
  async queued(): Promise<void> {
    this.lastContact = Date.now();
    await this.t.run(["touch", posix.join(this.root, "last-queued"), posix.join(this.root, "last-contact")]);
  }

  pushedDigest(_registry: string, repo: string, tag: string): Promise<string | null> {
    return this.images.tagDigest(repo, tag);
  }
}

export interface VmBuilderDeps {
  vm: BuilderVm;
  params: BuilderParams;
  recordsDir: string;
  secrets: SecretResolver;
  registry: string;
  /** The registry bucket, with envd's own role: reads tags and records how long caches are kept. */
  images: S3Images;
  pollMs?: number;
  /** Credentials for the registry the builder runs, reaching its organization's folder to pull and push. */
  registryGrant: () => Promise<RegistryGrant>;
}

/** A context for calls outside a job, which have no job to log to or heartbeat. */

/** How long a VM launched only to read files from a pushed image may take. */
const READ_DEADLINE_SECONDS = 600;

/** One build's image API, bound to the VM launched for it. */
class VmBuild extends ImageBuilder {
  constructor(deps: ImageBuilderDeps, readonly vmHost: VmBuilderHost, private readonly cacheRef: string | null) {
    super({
      ...deps,
      services: new BuildServices(vmHost.run, {
        // The ready check runs on the builder, where the bridge gateway is.
        probe: async (url) => {
          const r = await vmHost.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", url]);
          if (r.code !== 0) throw new Error(r.stderr.trim() || `curl exit ${r.code}`);
          return Number(r.stdout.trim());
        },
        openPort: async (port) => {
          const r = await vmHost.run(["sudo", BUILDER_SH, "allow-port", String(port)]);
          if (r.code !== 0) throw new Error(`opening port ${port} to builds failed: ${r.stderr.trim()}`);
        },
      }),
    }, vmHost);
  }

  /** Imports the organization's cache unless the build asks for none, and always exports it; a failed export never fails the build. */
  protected override cacheArgs(p: JobPayloads["image_build"]): string[] {
    if (!this.cacheRef) return [];
    return [
      ...(p.request.cache === "no-cache" ? [] : ["--cache-from", `type=registry,ref=${this.cacheRef}`]),
      "--cache-to", `type=registry,ref=${this.cacheRef},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true`,
    ];
  }

  /** A finished build's log goes beside its record, so it reads once the VM is gone. */
  protected override async keepLog(dir: string, rec: string): Promise<void> {
    const log = await this.vmHost.readBytes(posix.join(dir, "log"), 0, KEEP_LOG_BYTES);
    if (log) await writeFile(join(rec, "log"), log.data, { mode: 0o600 });
  }

  readFiles(ref: string, files: ReadFile[]): Promise<Record<string, string | null>> {
    return this.readFilesOf(ref, files);
  }

  serviceList(): Promise<BuilderStatus["services"]> {
    return this.serviceStatus();
  }
}

export class VmImageBuilder {
  /** The builds running on their VMs in this process, by build id. */
  private readonly running = new Map<string, VmBuild>();

  constructor(private readonly d: VmBuilderDeps) {}

  private deps(): ImageBuilderDeps {
    return { recordsDir: this.d.recordsDir, secrets: this.d.secrets, registry: this.d.registry };
  }

  private async host(h: BuilderHandle): Promise<VmBuilderHost> {
    return new VmBuilderHost(await this.d.vm.transport(h), this.d.images, { registry: this.d.registryGrant, ...(this.d.pollMs ? { pollMs: this.d.pollMs } : {}) });
  }

  /** Removes the organization's builder VMs for good, and any cache disk a kept builder left (#625). */
  remove(ctx: StepContext): Promise<{ vms: number; disks: number }> {
    return this.d.vm.remove(this.d.params, ctx);
  }

  /**
   * Runs a build on a VM of its own: the one a restarted envd finds still running it, else one launched for it. The
   * VM is terminated when the build ends, however it ends.
   */
  async build(p: JobPayloads["image_build"], ctx: StepContext): Promise<BuildEnded> {
    const found = await this.d.vm.find(this.d.params, p.buildId);
    const h = found ?? (await this.d.vm.launch(this.d.params, { id: p.buildId, deadlineSeconds: p.request.deadlineSeconds }, ctx));
    try {
      return await this.buildOn(h, !found, p, ctx);
    } finally {
      await this.d.vm.terminate(h).catch((e: unknown) => ctx.log({ level: "warn", msg: `terminating the builder ${h.instanceId} failed: ${e instanceof Error ? e.message : String(e)}` }));
    }
  }

  private async buildOn(h: BuilderHandle, fresh: boolean, p: JobPayloads["image_build"], ctx: StepContext): Promise<BuildEnded> {
    const host = await this.host(h);
    const refuse = (reason: BuildEnded["reason"], detail: string): BuildEnded => {
      ctx.log({ level: "warn", msg: detail });
      return { outcome: "infrastructure", reason, detail, startedAt: Date.now(), endedAt: Date.now() };
    };
    // No build starts on a builder that couldn't stop itself (design §12.2).
    if (!(await this.d.vm.idleArmed(h))) return refuse("builder_unavailable", "the builder's idle timer isn't armed, so no build is admitted on it");
    await host.queued();
    // A full disk fails a build's first write, which reads as a context it couldn't send (GH-978). A build envd goes
    // back to after a restart already has its disk.
    const disk = fresh ? await host.diskUsedPct() : null;
    if (disk !== null && disk >= DISK_REFUSE_PCT) return refuse("disk_full", `the builder's disk is ${disk}% full`);
    // A build envd goes back to has its registry running, and may have pushed its tag: its registry gets fresh credentials.
    if (fresh) {
      const started = await host.startRegistry();
      if (started) return refuse("builder_unavailable", `starting the builder's registry failed: ${started}`);
    } else {
      await host.writeCreds();
    }
    let cacheRef: string | null = null;
    if ("push" in p.request.output) {
      const { repo, tag } = p.request.output.push;
      // Distribution lets a push replace a tag, so a build is refused before it runs when the tag holds an image (BLD-16).
      const held = fresh ? await this.d.images.tagDigest(repo, tag) : null;
      if (held) return refuse("push_failed", conflictDetail(repo, tag, held));
      // The cache sits beside the image, in the same organization's folder, so the build's credentials reach it and no other's.
      if (await hasContainerdStore(host)) {
        const keepHours = p.builderParams?.keep_hours;
        await this.d.images.keepCache(repo, keepHours ? Math.max(1, Math.ceil(keepHours / 24)) : CACHE_KEEP_DAYS);
        cacheRef = `${this.d.registry}/${repo}-cache:${CACHE_TAG}`;
      }
    }
    const b = new VmBuild(this.deps(), host, cacheRef);
    this.running.set(p.buildId, b);
    try {
      return await b.build(p, ctx);
    } finally {
      this.running.delete(p.buildId);
    }
  }

  async content(buildId: string): Promise<Partial<BuildRecord>> {
    const raw = await readFile(join(this.d.recordsDir, buildId, "record.json"), "utf8").catch(() => null);
    if (raw) return JSON.parse(raw) as Partial<BuildRecord>;
    return this.running.get(buildId)?.content(buildId) ?? { logTail: [], logBytes: 0 };
  }

  async log(buildId: string, req: { fromByte?: number; maxBytes?: number; gzip?: boolean }) {
    const kept = await readFile(join(this.d.recordsDir, buildId, "log")).catch(() => null);
    if (kept) {
      const from = Math.max(0, req.fromByte ?? 0);
      const buf = kept.subarray(from, from + Math.min(Math.max(1, req.maxBytes ?? 256 * 1024), 4 * 1024 * 1024));
      return { data: req.gzip ? gzipSync(buf).toString("base64") : buf.toString("utf8"), nextByte: from + buf.length, done: true };
    }
    return this.running.get(buildId)?.log(buildId, req) ?? { data: "", nextByte: req.fromByte ?? 0, done: false };
  }

  /** A pushed tag is checked in the registry bucket, so resolving launches no builder; only files not cached yet need one, for the read. */
  async check(images: ImageCheck[], readFiles?: ReadFile[]): Promise<{ present: boolean; files?: Record<string, string | null> }[]> {
    const out: { present: boolean; files?: Record<string, string | null> }[] = [];
    for (const i of images) {
      if (!("push" in i.output)) {
        out.push({ present: false });
        continue;
      }
      const digest = await this.d.images.tagDigest(i.output.push.repo, i.output.push.tag);
      const present = digest === i.manifestDigest;
      if (present && readFiles?.length) out.push({ present, files: await this.readFrom(`${this.d.registry}/${i.output.push.repo}@${digest}`, readFiles) });
      else out.push({ present });
    }
    return out;
  }

  /** Reads files from a pushed image on a VM launched for the read alone. */
  private async readFrom(ref: string, files: ReadFile[]): Promise<Record<string, string | null>> {
    const h = await this.d.vm.launch(this.d.params, { id: `read-${randomBytes(6).toString("hex")}`, deadlineSeconds: READ_DEADLINE_SECONDS }, quiet);
    try {
      const host = await this.host(h);
      const started = await host.startRegistry();
      if (started) throw new Error(`starting the registry to read files failed: ${started}`);
      return await new VmBuild(this.deps(), host, null).readFiles(ref, files);
    } finally {
      await this.d.vm.terminate(h).catch(() => {});
    }
  }

  /** The builder VMs running now, one per build, with each running build's services. */
  async status(counts: { running: number; queued: number }): Promise<BuilderStatus> {
    const vms = await this.d.vm.list(this.d.params);
    const services = (await Promise.all([...this.running.values()].map((b) => b.serviceList()))).flat();
    return { state: vms.length ? "running" : "missing", ...(vms[0] ? { instanceId: vms[0].id } : {}), ...counts, services };
  }

  /** admin.builderStop: terminates every builder VM at once, which ends their builds. */
  async stop(): Promise<boolean> {
    return (await this.d.vm.terminateAll(this.d.params)) > 0;
  }

  /** admin.builderServiceStop: a build-time service lives on the VM of a build that uses it. */
  async stopService(project: string, name: string): Promise<boolean> {
    let stopped = false;
    for (const b of this.running.values()) stopped = (await b.services.stop(project, name)) || stopped;
    return stopped;
  }
}
