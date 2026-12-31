/**
 * The image API in the control plane (design §5.2, §5.7): records builds in image_builds, joins a
 * request to the live build with its key and request hash, queues one image_build job per build and
 * admits it with decideBuild, and answers resolve, wait, status, logs, cancel and list. The builder
 * itself is reached only through the executor (I5 ImageRpc).
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { totalmem } from "node:os";
import { isAbsolute } from "node:path";
import {
  defaultKey, ecrRegistry, hasContent, REGISTRY_HOST, repositoryOf, requestHash, underPrefixes, type BuildEnded, type BuildRecord, type BuildRequest, type ContextSource, type ReadFile,
  type ResolvedImage,
} from "../protocol/images.js";
import { IpcError, type Params } from "../protocol/ipc.js";
import type { ImageRpc, JobPayloads, JobReport } from "../protocol/jobs.js";
import { allowsBuildSecret, allowsRepo, type TokenScope } from "../protocol/tokens.js";
import type { Clock, Peak } from "../protocol/types.js";
import type { ImageJobs, ProjectSettings } from "./controller.js";
import { BUILDER_RESERVE_GB, decideBuild, LOCAL_BUILDER_RESERVE_GB, typeMemoryGb } from "./reconcile.js";
import type { BuildRow, JobRow, Store } from "./store.js";

export interface ImageConfig {
  /** registries.ecr: where push outputs go, and the repository prefixes the image API serves. */
  registry?: string;
  prefixes: string[];
  maxParallelBuilds: number;
  projects(): ProjectSettings[];
  /** builders.<region>: the regions with a builder VM, each with its own build slots. */
  builders?: Record<string, { maxParallelBuilds: number; instanceType: string }>;
  /** This machine's id, which names its builder VMs in the builders table. */
  machineId?: string;
  /**
   * The builder a build gets, sent with its job: a control plane that sizes builders sets it, from who asked for the
   * build (an environment's build step is `env:<id>`) and the repository the image goes to.
   */
  builderParams?: (build: { principal: string; repo: string | null }) => Promise<JobPayloads["image_build"]["builderParams"] | undefined>;
  /** What a build used on its builder VM: a hosted service keeps it to check claims by. */
  buildPeak?: (build: BuildRow, peak: Peak) => Promise<void>;
}

export interface ImageServiceDeps {
  store: Store;
  clock: Clock;
  rpc: ImageRpc;
  config: ImageConfig;
  /** Tells the executor's claim loop a job was queued. */
  onEnqueued?: () => void;
  /**
   * The hosted control plane: a build arrives content-free with the client's request hash, and its job carries no
   * request; the account executor holds the whole one from the relay and checks it (design §13.1, §5.5). Resolve
   * answers from the build records alone (I12 imageResolve), never asking the executor, which this plane doesn't reach:
   * the executor's build step checks each answer against the registry (hostedRecords, GH-108).
   */
  hosted?: boolean;
  /** The local builder's memory, for admission (default this machine's). */
  memoryGb?: () => number;
  /** Whether a repository on this machine belongs to the project, for a git context's localRepo. */
  ownsRepo?: (project: ProjectSettings, localRepo: string) => Promise<boolean>;
}

type Progress = (message: string) => void;

export class ImageService extends EventEmitter implements ImageJobs {
  /** Why admission holds a queued build back, by build id. */
  private readonly held = new Map<string, string>();
  /** Why a running build was cancelled, for when its job ends. */
  private readonly cancelled = new Map<string, "caller" | "env_down">();

  constructor(private readonly deps: ImageServiceDeps) {
    super();
    this.setMaxListeners(0);
  }

  private now(): number {
    return this.deps.clock.now();
  }

  // ---- calls -------------------------------------------------------------------

  async build(scope: TokenScope, p: Params["image.build"], progress: Progress): Promise<BuildRecord> {
    const { waitSeconds, requestHash: given, ...req } = p;
    if (this.deps.hosted) {
      if (!given || !/^[0-9a-f]{64}$/.test(given)) throw new IpcError("invalid", "a hosted image.build names the request hash its whole request has; the content goes to the executor through the relay");
      if (hasContent(req)) throw new IpcError("invalid", "a hosted image.build carries no inline file content or args: they reach the executor through the relay, never the control plane");
    } else if (given !== undefined) throw new IpcError("invalid", "requestHash is for the hosted control plane; send the whole request");
    const project = await this.check(scope, req);
    const key = req.key ?? defaultKey(req.output)!;
    const hash = given ?? requestHash(req);
    const { repo, tag } = outputTag(req);
    const secrets: Record<string, string> = {};
    for (const s of req.secrets ?? []) secrets[s.id] = project.secrets[s.ref]!;
    const sshKeys: Record<string, string> = {};
    for (const s of req.ssh ?? []) sshKeys[s.id] = s.keyRef === "build_ssh_key" ? project.buildSshKey! : project.secrets[s.keyRef]!;
    const now = this.now();
    const id = `bld_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const base = { id, key, request_hash: hash, project: req.project, principal: scope.principal, builder_region: this.regionOf(req), repo, tag,
      deadline_s: req.deadlineSeconds, memory_gb: req.memoryGb ?? null, request: req, queued_at: now, waiters: [scope.principal] };
    if (!req.force && repo && tag) {
      const present = await this.presentTag(req.project, repo, tag);
      // A loaded ref counts only when it carries this request's hash; a pushed tag can't change, so it counts as it is.
      if (present && ("push" in req.output || present.request_hash === hash)) {
        const row = await this.deps.store.insertOrJoinBuild({ ...base, state: "done", outcome: "built", reason: "present", ended_at: now,
          manifest_digest: present.manifest_digest, config_digest: present.config_digest });
        if (!row.mismatch) return this.record(row.row, row.joined);
      }
    }
    const asked = await this.deps.config.builderParams?.({ principal: scope.principal, repo });
    const r = await this.deps.store.tx(async (t) => {
      const res = await t.insertOrJoinBuild(base);
      if (res.mismatch) return res;
      if (res.joined) {
        if (!res.row.waiters.includes(scope.principal)) await t.updateBuild(res.row.id, { waiters: [...res.row.waiters, scope.principal] });
        return res;
      }
      const builder = base.builder_region === "local" ? null : (await t.getBuilder(this.machine(), base.builder_region))?.handle ?? null;
      // Hosted, the job names the request by its hash and carries what this plane checked; the executor holds the rest.
      const payload: JobPayloads["image_build"] = this.deps.hosted
        ? { buildId: id, requestHash: hash, region: base.builder_region, request: null as never, checked: req, secrets, sshKeys, builder, ...(asked ? { builderParams: asked } : {}) }
        : { buildId: id, requestHash: hash, region: base.builder_region, request: req, secrets, sshKeys, builder, ...(asked ? { builderParams: asked } : {}) };
      await t.enqueue({ kind: "image_build", subject: { kind: "image", id }, envId: null, generation: 1, payload, idempotencyKey: `${id}:image_build:1` },
        { maxAttempts: 1, now });
      return res;
    });
    if (r.mismatch) {
      throw new IpcError("invalid", `key ${key} is building another request (request hash ${r.row.request_hash.slice(0, 12)}, this one ${hash.slice(0, 12)}): a key, like a tag, means one image`);
    }
    if (!r.joined) this.deps.onEnqueued?.();
    const wait = Math.min(waitSeconds ?? 0, 3600);
    return wait > 0 ? this.wait(scope, r.row.id, wait, progress, r.joined) : this.record((await this.deps.store.getBuild(r.row.id))!, r.joined);
  }

  async wait(scope: TokenScope, buildId: string, timeoutSeconds: number, progress: Progress, joined = false): Promise<BuildRecord> {
    await this.visible(scope, buildId);
    const until = this.now() + Math.min(timeoutSeconds, 3600) * 1000;
    let last = "";
    for (;;) {
      const row = (await this.deps.store.getBuild(buildId))!;
      if (row.state === "done" || this.now() >= until) return this.record(row, joined);
      const line = (await this.deps.rpc.buildContent(buildId, row.builder_region).catch(() => ({ logTail: [] as string[] }))).logTail?.at(-1) ?? this.held.get(buildId) ?? row.state;
      if (line !== last) progress((last = line));
      // Woken by this build's own event: another build's must not use the listener up.
      await new Promise<void>((resolve) => {
        const on = (id: string) => id === buildId && done();
        const done = () => {
          clearTimeout(t);
          this.off("build", on);
          resolve();
        };
        const t = setTimeout(done, 1_000);
        this.on("build", on);
      });
    }
  }

  async status(scope: TokenScope, buildId: string): Promise<BuildRecord> {
    return this.record(await this.visible(scope, buildId), false);
  }

  async list(scope: TokenScope, p: Params["image.list"]): Promise<BuildRecord[]> {
    const rows = (await this.deps.store.listBuilds(p)).filter((b) => this.mayRead(scope, b));
    return Promise.all(rows.map((b) => this.record(b, false)));
  }

  async logs(scope: TokenScope, p: Params["image.logs"]) {
    const row = await this.visible(scope, p.buildId);
    return this.deps.rpc.buildLog(p.buildId, p, row.builder_region);
  }

  /** Cancels a queued build at once; a running one through its job, which stops the runner within seconds. */
  async cancel(scope: TokenScope, buildId: string, reason: "caller" | "env_down" = "caller"): Promise<BuildRecord> {
    const row = await this.visible(scope, buildId);
    if (row.state === "done") return this.record(row, false);
    const job = await this.deps.store.buildJob(buildId);
    await this.deps.store.tx(async (t) => {
      if (job?.state === "running") {
        this.cancelled.set(buildId, reason);
        return await t.requestCancel(job.id);
      }
      if (job) await t.finishJob(job.id, "cancelled", this.now());
      await this.end(buildId, { outcome: "cancelled", reason, detail: `cancelled by ${scope.principal}` });
    });
    this.emit("build", buildId);
    return this.record((await this.deps.store.getBuild(buildId))!, false);
  }

  /** Which tags are present (design §5.7 The registry: Resolve): recorded by envd, and still holding that digest. */
  async resolve(scope: TokenScope, p: Params["image.resolve"]): Promise<{ images: ResolvedImage[] }> {
    this.projectFor(scope, p.project);
    const images: ResolvedImage[] = [];
    for (const { repo, tag } of p.images) {
      if (!allowsRepo(scope, repo)) throw new IpcError("forbidden", `this token may not use repository ${repo}`);
      const live = (await this.deps.store.listBuilds({ project: p.project })).find((b) => b.state !== "done" && b.repo === repo && b.tag === tag);
      if (live) {
        images.push({ repo, tag, state: "building", buildId: live.id });
        continue;
      }
      const row = await this.presentTag(p.project, repo, tag, p.readFiles);
      images.push(row ? { repo, tag, state: "present", ref: refOf(row, this.deps.config.registry), manifestDigest: row.manifest_digest!, ...(row.config_digest ? { configDigest: row.config_digest } : {}),
        ...(p.readFiles?.length ? { files: pick(row.files ?? {}, p.readFiles) } : {}) } : { repo, tag, state: "absent" });
    }
    return { images };
  }

  async builderStatus(region = this.defaultRegion()) {
    const live = (await this.deps.store.listBuilds()).filter((b) => b.builder_region === region && b.state !== "done");
    return this.deps.rpc.builderStatus(region, { running: live.filter((b) => b.state === "running").length, queued: live.filter((b) => b.state === "queued").length });
  }

  async serviceStop(p: Params["admin.builderServiceStop"]) {
    return { stopped: await this.deps.rpc.builderServiceStop(p.region ?? this.defaultRegion(), p.project, p.name) };
  }

  /** admin.builderStop: stops the region's builder VM at once. */
  async builderStop(p: Params["admin.builderStop"]) {
    return { stopped: await this.deps.rpc.builderStop(p.region ?? this.defaultRegion()) };
  }

  /** Imports a digest pushed before the builder existed, so the next resolve finds it present. */
  async adopt(scope: TokenScope, p: Params["admin.imageAdopt"]): Promise<ResolvedImage> {
    this.projectFor(scope, p.project);
    if (!/^sha256:[0-9a-f]{64}$/.test(p.manifestDigest)) throw new IpcError("invalid", "manifestDigest must be sha256:<64 hex>");
    if (!this.deps.config.registry) throw new IpcError("invalid", "adopting an image needs registries.ecr.registry in the operator config");
    const region = this.defaultRegion();
    // Adopted only as it is: the tag must hold that digest in the registry now.
    const [held] = await this.deps.rpc.imageCheck(region, [{ output: { push: { repo: p.repo, tag: p.tag } }, manifestDigest: p.manifestDigest, requestHash: "adopted" }]);
    if (!held?.present) throw new IpcError("invalid", `${p.repo}:${p.tag} doesn't hold ${p.manifestDigest} in ${this.deps.config.registry}`);
    const now = this.now();
    const row = (await this.deps.store.insertOrJoinBuild({
      id: `bld_${randomUUID().replace(/-/g, "").slice(0, 16)}`, key: `adopt:${p.repo}:${p.tag}:${now}`, request_hash: "adopted", project: p.project, principal: scope.principal,
      builder_region: region, repo: p.repo, tag: p.tag, deadline_s: 0, memory_gb: null, request: null, queued_at: now, waiters: [],
      state: "done", outcome: "built", reason: "present", detail: `adopted by ${scope.principal}`, manifest_digest: p.manifestDigest, ended_at: now,
    })).row;
    return { repo: p.repo, tag: p.tag, state: "present", ref: refOf(row, this.deps.config.registry), manifestDigest: p.manifestDigest };
  }

  // ---- ImageJobs: the controller hands image_build jobs here --------------------

  async waitingFor(waiter: string): Promise<string | undefined> {
    for (const b of await this.deps.store.listBuilds({ state: "queued" })) if (b.waiters.includes(waiter) && this.held.has(b.id)) return this.held.get(b.id);
    return undefined;
  }

  async admit(job: JobRow): Promise<boolean> {
    const b = await this.deps.store.getBuild(job.subject_id);
    if (!b || b.state === "done") {
      await this.deps.store.finishJob(job.id, "cancelled", this.now());
      return false;
    }
    // A running build whose job was requeued (envd restarted): reattach, whatever the load.
    if (b.state === "running") {
      await this.deps.store.updateBuild(b.id, { attempt: b.attempt + 1 });
      return true;
    }
    const running = (await this.deps.store.listBuilds({ state: "running" })).filter((x) => x.builder_region === b.builder_region);
    // A builder VM's memory is its type's: the plan's when the job names one; its idle timer is checked by the step,
    // on the builder, before anything starts. Each build gets a VM of its own (GH-983).
    const vm = b.builder_region === "local" ? undefined : this.deps.config.builders?.[b.builder_region];
    const asked = (job.payload as JobPayloads["image_build"] | null)?.builderParams;
    const vmType = vm ? asked?.instance_type ?? (await this.deps.store.getBuilder(this.machine(), b.builder_region))?.handle.instanceType ?? vm.instanceType : null;
    const d = decideBuild(
      { queuedAt: b.queued_at, memoryGb: b.memory_gb ?? 0, queueTimeoutSeconds: b.request?.queueTimeoutSeconds ?? null, services: (b.request?.services ?? []).map((s) => s.name) },
      {
        armed: true, memoryGb: vmType ? typeMemoryGb(vmType) : (this.deps.memoryGb ?? (() => totalmem() / 1024 ** 3))(),
        running: running.map((x) => x.memory_gb ?? 0), unready: [], reserveGb: vmType ? BUILDER_RESERVE_GB : LOCAL_BUILDER_RESERVE_GB, perBuild: !!vm,
      },
      // The plan's limit, which the job carries, counts the organization's running builds: this store holds only its own.
      this.now(), { maxParallelBuilds: asked?.parallel_builds ?? vm?.maxParallelBuilds ?? this.deps.config.maxParallelBuilds },
    );
    if (d.action === "wait") {
      this.held.set(b.id, d.reason);
      return false;
    }
    this.held.delete(b.id);
    if (d.action === "end") {
      await this.deps.store.finishJob(job.id, "cancelled", this.now());
      await this.end(b.id, { outcome: "infrastructure", reason: d.reason, detail: d.detail });
      this.emit("build", b.id);
      return false;
    }
    await this.deps.store.updateBuild(b.id, { state: "running", started_at: this.now(), attempt: b.attempt + 1, unit: `pixie-build-${b.id}` });
    this.emit("build", b.id);
    return true;
  }

  async progress(job: JobRow, r: JobReport): Promise<void> {
    await this.noteBuilder(job, r);
    this.emit("build", job.subject_id);
  }

  /** Records the builder VM a job ran on, and when envd last heard from it (design §8.6). */
  private async noteBuilder(job: JobRow, r: JobReport): Promise<void> {
    const region = (job.payload as JobPayloads["image_build"]).region;
    if (region === "local") return;
    if (r.observed?.builder) await this.deps.store.putBuilder(this.machine(), r.observed.builder, this.now());
    else await this.deps.store.touchBuilder(this.machine(), region, this.now());
  }

  async finished(job: JobRow, r: JobReport): Promise<void> {
    await this.noteBuilder(job, r);
    const id = job.subject_id;
    const ended = r.result as BuildEnded | undefined;
    if (r.status === "succeeded" && ended) {
      const row = ended.peak && this.deps.config.buildPeak ? await this.deps.store.getBuild(id) : undefined;
      if (row) await this.deps.config.buildPeak!(row, ended.peak!);
      await this.end(id, {
        outcome: ended.outcome, reason: ended.outcome === "cancelled" ? this.cancelled.get(id) ?? ended.reason : ended.reason, detail: ended.detail ?? null,
        manifest_digest: ended.manifestDigest ?? null, config_digest: ended.configDigest ?? null, files: ended.files ?? null, started_at: ended.startedAt,
      }, ended.endedAt);
    } else if (job.state === "cancelled") {
      await this.end(id, { outcome: "cancelled", reason: this.cancelled.get(id) ?? "caller", detail: r.error?.message ?? "cancelled" });
    } else {
      await this.end(id, { outcome: "infrastructure", reason: "builder_unavailable", detail: r.error?.message ?? "the build job failed" });
    }
    this.cancelled.delete(id);
    this.emit("build", id);
  }

  // ---- helpers -----------------------------------------------------------------

  private async end(id: string, patch: Partial<BuildRow>, at = this.now()): Promise<void> {
    await this.deps.store.updateBuild(id, { ...patch, state: "done", ended_at: at });
  }

  /** The newest recorded build of the tag whose output still holds its digest, with read-back files cached by configDigest. */
  private async presentTag(project: string, repo: string, tag: string, readFiles?: ReadFile[]): Promise<BuildRow | null> {
    const row = await this.deps.store.builtTag(project, repo, tag);
    if (!row?.manifest_digest) return null;
    if (this.deps.hosted) return row;
    const output = row.request?.output ?? { push: { repo, tag } };
    const cached = row.files ?? {};
    const need = (readFiles ?? []).filter((f) => !(f.path in cached));
    const [c] = await this.deps.rpc.imageCheck(row.builder_region, [{ output, manifestDigest: row.manifest_digest, requestHash: row.request_hash }], need.length ? need : undefined);
    if (!c?.present) return null;
    if (c.files) {
      const files = { ...cached, ...c.files };
      await this.deps.store.updateBuild(row.id, { files });
      return { ...row, files };
    }
    return row;
  }

  private async record(row: BuildRow, joined: boolean): Promise<BuildRecord> {
    const content = await this.deps.rpc.buildContent(row.id, row.builder_region).catch(() => ({}) as Partial<BuildRecord>);
    return {
      buildId: row.id, key: row.key, state: row.state, logTail: [], logBytes: 0, builderVersion: "", ...content,
      ...(row.outcome ? { outcome: row.outcome } : {}), ...(row.reason ? { reason: row.reason } : {}),
      ...(row.detail ?? content.detail ? { detail: (row.detail ?? content.detail)! } : {}),
      ...(row.manifest_digest ? { ref: refOf(row, this.deps.config.registry), manifestDigest: row.manifest_digest } : {}),
      ...(row.config_digest ? { configDigest: row.config_digest } : {}),
      ...(row.files ? { files: row.files } : {}),
      queuedAt: row.queued_at, ...(row.started_at ? { startedAt: row.started_at } : {}), ...(row.ended_at ? { endedAt: row.ended_at } : {}),
      attempt: row.attempt, joined,
    };
  }

  private mayRead(scope: TokenScope, b: BuildRow): boolean {
    if (scope.verbs === "admin" || b.principal === scope.principal) return true;
    return !!b.repo && allowsRepo(scope, b.repo);
  }

  private async visible(scope: TokenScope, buildId: string): Promise<BuildRow> {
    const b = await this.deps.store.getBuild(buildId);
    if (!b) throw new IpcError("not_found", `no build ${buildId}`);
    if (!this.mayRead(scope, b)) throw new IpcError("forbidden", `build ${buildId} belongs to another principal`);
    return b;
  }

  /**
   * Where a request builds: the region it names, else the registry's region when that region has a
   * builder VM, else the local builder (design §5.7).
   */
  private regionOf(req: BuildRequest): string {
    return req.region ?? this.defaultRegion();
  }

  private defaultRegion(): string {
    // Hosted, the registry runs on each VM and names no region: an organization's builds run in its one builder region.
    const regions = Object.keys(this.deps.config.builders ?? {});
    const r = ecrRegistry(this.deps.config.registry)?.region ?? (this.deps.config.registry === REGISTRY_HOST && regions.length === 1 ? regions[0] : undefined);
    return r && this.deps.config.builders?.[r] ? r : "local";
  }

  private machine(): string {
    return this.deps.config.machineId ?? "local";
  }

  private projectFor(scope: TokenScope, name: string): ProjectSettings {
    if (scope.project && scope.project !== name) throw new IpcError("forbidden", `this token is limited to project ${scope.project}`);
    const p = this.deps.config.projects().find((x) => x.name === name);
    if (!p) throw new IpcError("not_found", `no project ${name} in the operator config`);
    return p;
  }

  /** Validates a request against the token's scope and the operator profile (design §5.2, §5.7). */
  private async check(scope: TokenScope, req: BuildRequest): Promise<ProjectSettings> {
    const p = this.projectFor(scope, req.project);
    const bad = (m: string) => new IpcError("invalid", m);
    const o = req.output as Record<string, unknown>;
    if (Object.keys(o ?? {}).length !== 1 || !("push" in o || "load" in o || "discard" in o)) throw bad("output must be one of push, load or discard");
    if ("push" in req.output) {
      const { repo, tag } = req.output.push;
      if (!repo || !tag) throw bad("push needs a repo and a tag");
      if (!this.deps.config.registry) throw bad("push needs registries.ecr.registry in the operator config");
      if (!underPrefixes(repo, this.deps.config.prefixes)) throw bad(`repository ${repo} isn't under the image API's prefixes (${this.deps.config.prefixes.join(", ")})`);
      if (!allowsRepo(scope, repo)) throw new IpcError("forbidden", `this token may push only under ${scope.images?.prefixes.join(", ") || "no prefix"}, not ${repo}`);
    } else if ("load" in req.output) {
      if (!allowsRepo(scope, repositoryOf(req.output.load.ref))) throw new IpcError("forbidden", `this token may not load ${req.output.load.ref}`);
    } else if (!req.key) throw bad("a discard build needs a key the caller chooses");
    if (req.network !== "none" && req.network !== "egress") throw bad(`network must be none or egress, not ${String(req.network)}: host networking would reach the builder's credentials`);
    if (!Number.isInteger(req.deadlineSeconds) || req.deadlineSeconds <= 0) throw bad("deadlineSeconds must be a positive whole number");
    const region = this.regionOf(req);
    if (region !== "local" && !this.deps.config.builders?.[region]) throw bad(`region ${region} has no builder: the operator profile has no builders.${region}`);
    if (region !== "local" && "load" in req.output) throw bad("load is for the local builder; a builder VM pushes to the registry");
    if (req.memoryGb !== undefined && !(req.memoryGb > 0)) throw bad("memoryGb must be positive");
    for (const f of req.readFiles ?? []) if (!isAbsolute(f.path)) throw bad(`readFiles path ${f.path} must be absolute`);
    for (const s of req.secrets ?? []) {
      if (!allowsBuildSecret(scope, s.ref)) throw new IpcError("forbidden", `this token may not mount secret ${s.ref}: a build that mounts a secret can print it, so the token's images.secrets must list it`);
      if (!p.secrets[s.ref]) throw bad(`secret ${s.ref} isn't one projects.${p.name}.secrets holds`);
    }
    for (const s of req.ssh ?? []) {
      if (!allowsBuildSecret(scope, s.keyRef)) throw new IpcError("forbidden", `this token may not mount deploy key ${s.keyRef}: the token's images.secrets must list it`);
      if (s.keyRef === "build_ssh_key" ? !p.buildSshKey : !p.secrets[s.keyRef]) throw bad(`deploy key ${s.keyRef} isn't held by the operator profile (projects.${p.name}.build_ssh_key)`);
    }
    for (const [h, ip] of Object.entries(req.extraHosts ?? {})) if (!/^[\d.:a-fA-F]+$/.test(ip)) throw bad(`extraHosts ${h} must map to an address, not ${ip}`);
    const names = new Set<string>();
    for (const s of req.services ?? []) {
      if (names.has(s.name)) throw bad(`service ${s.name} is listed twice`);
      names.add(s.name);
      if (!allowsRepo(scope, repositoryOf(s.image))) throw new IpcError("forbidden", `this token may not run service image ${s.image}`);
      if (!s.ready?.http?.startsWith("/")) throw bad(`service ${s.name} needs ready.http, a path such as /healthz`);
    }
    for (const c of [req.context, ...Object.values(req.namedContexts ?? {})] as ContextSource[]) {
      if ("git" in c && c.git.localRepo && !(await (this.deps.ownsRepo?.(p, c.git.localRepo) ?? Promise.resolve(false)))) {
        throw new IpcError("forbidden", `a git context's localRepo isn't project ${p.name}'s repository or one of its worktrees`);
      }
    }
    return p;
  }
}

/** The tag a build's output records: the push tag, or the load ref's name and tag. */
function outputTag(req: BuildRequest): { repo: string | null; tag: string | null } {
  if ("push" in req.output) return req.output.push;
  if ("load" in req.output) {
    const ref = req.output.load.ref;
    const i = ref.lastIndexOf(":");
    return i > ref.lastIndexOf("/") ? { repo: ref.slice(0, i), tag: ref.slice(i + 1) } : { repo: ref, tag: "latest" };
  }
  return { repo: null, tag: null };
}

function refOf(row: BuildRow, registry: string | undefined): string {
  const o = row.request?.output;
  if (o && "load" in o) return o.load.ref;
  return `${registry ? `${registry}/` : ""}${row.repo}@${row.manifest_digest}`;
}

function pick(files: Record<string, string | null>, want: ReadFile[]): Record<string, string | null> {
  return Object.fromEntries(want.map((f) => [f.path, files[f.path] ?? null]));
}

