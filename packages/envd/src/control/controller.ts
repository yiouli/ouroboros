/**
 * The control plane (design §3.2, §7): owns env records, decides with `decide()`, and hands work to
 * the executor only as jobs (I4). It is the only writer of env state. It also serves as the
 * in-process JobSource in phase 1.
 */
import { EventEmitter } from "node:events";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { freemem } from "node:os";
import { IpcError } from "../protocol/ipc.js";
import {
  idempotencyKey, type AgentCaps, type HoldRenewal, type AgentRpc, type Job, type JobKind, type JobPayloads, type JobReport, type JobSource, type JobSpec,
} from "../protocol/jobs.js";
import type { ControlEventData, UpRequest } from "../protocol/control.js";
import type { EnvDescription, EnvDirectory, RpcTarget, SourceStore } from "../protocol/live.js";
import { sweeperOk, type Clock, type ImagePin, type EnvStatus, type HostSize, type Peak, type PublicRouteStatus, type HostSpec, type Phase, type SourceFingerprint, type SweeperState } from "../protocol/types.js";
import { ADMIT_RETRY_MS, admit, decide, DEFAULT_LIMITS, STEP_PHASE, type Decision, type EnvView, type Limits } from "./reconcile.js";
import { waiterOf } from "./env-images.js";
import { orphanBuilderVolumes, planReap, sweptEnvs, type BuilderVolume, type ManagedInstance, type ReapPlan, type ReapSnapshot } from "./reaper.js";
import type { ProjectSettings } from "../protocol/profile.js";
import type { Desired, EnvRow, JobRow, Observed, Store, Verdicts } from "./store.js";
import { capLifecycle, DEFAULT_HOLD_MS, DEFAULT_TTL, deadlines, extendIdle, hostExpiry, type LifecycleLimits } from "./ttl.js";

export type { ProjectSettings } from "../protocol/profile.js";

export interface ControlConfig {
  gateway: { port: number; domain: string };
  limits: Limits;
  machineId: string;
  /** The operator's identity, used as the env owner tag. */
  owner: string;
  projects(): ProjectSettings[];
  /** Each region's builder: how long it is held past this machine's last renewal, `builders.<region>.abandon_days` (design §12.5). */
  builders?: Record<string, { holdMs: number }>;
  /** `registries.ecr.env_prefix`: the repository prefix environments' images go under (default `pixie/`). */
  envImagePrefix?: string;
}

/** Static facts about a runtime kind that the control plane needs to compile and decide. */
export interface RuntimeInfo {
  caps: { remote: boolean; selfExpiry: boolean };
  /** The runtime can list and remove the cloud resources it manages. */
  reaps?: boolean;
  /** Where the stack root and compiled files live on the host. */
  paths(envId: string, worktree: string): { root: string; compiledDir: string };
}

export interface ControllerDeps {
  /**
   * The domain of a pixie.ai environment's public names, `<connector id>.<pixie domain>` (design §9.5): hosted, the project's
   * executor's id; self-hosted, the machine's connector. Null, or absent, when pixie.ai addresses can't be given.
   */
  pixieDomainOf?: (env: Pick<EnvRow, "project">) => string | null;
  /** The pixie.ai client's state for an env's executor (design §9.5): status reports a disconnected one beside each public route. */
  publicState?: (env: Pick<EnvRow, "project">) => { connected: boolean; error?: string } | null;
  /** Why the account can't have pixie.ai addresses now, such as a Free plan or no public sign-in (design §9.5); null when it can. */
  publicReason?: (env: Pick<EnvRow, "project">) => { reason: "plan" | "not_signed_in"; hint: string } | null;
  store: Store;
  clock: Clock;
  config: ControlConfig;
  runtimes: Record<string, RuntimeInfo>;
  /** The executor's SourceStore, which up registers each env key's worktree with (design §5.5). */
  sources?: SourceStore;
  rpc: AgentRpc;
  /**
   * Limits that may change while the controller runs, read at each decision and each admission and laid over
   * `config.limits`: a control plane whose limits follow something outside it, such as a plan, sets this.
   */
  limits?: () => Partial<Limits>;
  /** A hosted service's VM for a new env, by the claims it was asked with: the runtime params it sets and the size it names. */
  sizeHost?: (claims: UpRequest["claims"]) => { params: Record<string, unknown>; size: HostSize } | undefined;
  /** What an env's VM used while it ran, reported as it went to sleep: a hosted service keeps it to check claims by. */
  runPeak?: (env: EnvRow, peak: Peak) => Promise<void>;
  leaseMs?: number;
  maxAttempts?: number;
  /** Backoff before attempt n+1: base × 2^(n−1), capped. */
  backoffBaseMs?: number;
  /** Free memory on this machine in bytes, for the free-memory guard (default os.freemem). */
  freeMem?: () => number;
  /** How often the reaper scans (design §8.3: every 30 minutes). */
  reapEveryMs?: number;
  /**
   * Whether a reap scan could find anything now. A control plane with many organizations on one executor answers
   * false for one that has nothing there, so it costs the executor no scan. Without it, every round scans.
   */
  reapDue?: () => Promise<boolean>;
  /** An orphan is stopped first, then terminated once seen for this long. */
  orphanGraceMs?: number;
  /** Posts a finished verify run's commit statuses from the env's worktree and the run's result directory, both the local API's. Returns status refs. */
  reportStatuses?: (envKey: string, runId: string) => Promise<string[]>;
  /** The image API's side of the job queue (design §5.7): admission by decideBuild, and each build's reports. */
  images?: ImageJobs;
  /**
   * Hosted: whether a queued job may be offered to this executor, the one connected for its organization and account
   * (design §5.4). Self-hosted every job is the one executor's.
   */
  offers?: (job: JobRow, agentId: string, store: Store) => Promise<boolean>;
  /**
   * Hosted: the last check-in of an env's owner machine, and of the builder's owner, the account executor (design §12.5).
   * A scan renews each hold from it. Unset self-hosted, where envd is the owner and the scan's own time its check-in.
   */
  checkIns?: { env(e: EnvRow): Promise<number | null>; builder(region: string): Promise<number | null> };
}

/** How the controller hands image_build jobs to the image API. */
export interface ImageJobs {
  /** Whether a queued image_build job may be claimed now. It may end the build instead, which cancels the job. */
  admit(job: JobRow): Promise<boolean>;
  progress(job: JobRow, r: JobReport): Promise<void>;
  /** The job ended: succeeded, failed or cancelled. */
  finished(job: JobRow, r: JobReport): Promise<void>;
  /** Why admission holds back a build this waiter waits on, if it does: an env's build step shows it as its own wait. */
  waitingFor?(waiter: string): Promise<string | undefined>;
}

export interface VerifyRunRequest { scenario?: string; gates?: boolean; all?: boolean; report?: boolean }

export type { UpRequest } from "../protocol/control.js";

const LEASE_MS = 60_000;

export class Controller extends EventEmitter implements JobSource, EnvDirectory {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly baseLimits: Limits;
  private readonly waiting = new Map<string, string>();
  /** Why admission holds a queued job back, by job id (design §8.5). */
  private readonly held = new Map<string, string>();
  /** Each region's account sweeper, as the latest reap scan there read it (design §12.5). */
  private readonly sweepers = new Map<string, SweeperState>();
  /** Each executor's job slots, AgentCaps.maxParallel from its last claim. */
  private readonly slots = new Map<string, number>();
  private readonly leaseMs: number;

  constructor(private readonly deps: ControllerDeps) {
    super();
    this.setMaxListeners(0);
    this.store = deps.store;
    this.clock = deps.clock;
    this.baseLimits = { ...DEFAULT_LIMITS, ...deps.config.limits };
    this.leaseMs = deps.leaseMs ?? LEASE_MS;
  }

  /** The limits in force now. */
  private get limits(): Limits {
    return this.deps.limits ? { ...this.baseLimits, ...this.deps.limits() } : this.baseLimits;
  }

  private now(): number {
    return this.clock.now();
  }

  // ---- verbs ---------------------------------------------------------------

  /** `env_up` (design §7.2): create, update to the worktree's current code, wake, or retry. Idempotent. */
  async up(principal: string, req: UpRequest, guard?: (e: { id: string; principal: string; project: string }) => void): Promise<EnvStatus> {
    const project = this.deps.config.projects().find((p) => p.name === req.project);
    if (!project) throw new IpcError("not_found", `project ${req.project} is not in the operator config`);
    // The local API resolved the runtime; the operator profile still decides whether the project may use it.
    const runtime = req.runtime;
    if (!project.runtimes.allowed.includes(runtime)) {
      throw new IpcError("forbidden", `runtime ${runtime} is not allowed for project ${project.name} (allowed: ${project.runtimes.allowed.join(", ")})`);
    }
    if (!this.deps.runtimes[runtime]) throw new IpcError("invalid", `runtime ${runtime} is not available in this envd`);
    if (req.holdMs !== undefined) checkHold(req.holdMs, project.name, project.lifecycle.maxHoldMs);
    const name = req.name ?? null;
    const key = req.envKey;
    const fp: SourceFingerprint = { ...req.source, branch: req.branch };
    const projectId = await this.store.upsertProject(project.name, {}, this.now());
    const existing = await this.store.findEnvByKey(projectId, key);
    const live = existing && existing.phase !== "destroyed";
    guard?.(live ? { id: existing.id, principal: existing.principal, project: existing.project } : { id: "", principal, project: project.name });

    if (existing && existing.phase !== "destroyed") {
      await this.touch(existing.id);
      if (req.holdMs !== undefined && req.holdMs !== existing.hold_ms) await this.store.updateEnv(existing.id, { hold_ms: req.holdMs }, this.now());
      const pub = publicPatch(existing, req.public);
      if (pub) await this.store.updateEnv(existing.id, pub, this.now());
      const same = !pub && existing.desired.source?.treeId === fp.treeId && existing.desired.specDigest === req.specDigest && sameServices(existing.desired.services, req.services);
      if (existing.phase === "ready" && same && existing.generation === existing.served_generation && !existing.desired.sleep && !existing.desired.destroy) {
        return await this.status(existing.id);
      }
      await this.store.tx(async (s) => {
        const cur = (await s.getEnv(existing.id))!;
        // Clearing destroy takes back an env_down (or an idle or max-age destroy) that hasn't finished: a destroy that
        // already began still runs, and reconcile then brings the env back from requested (GH-612).
        const desired: Desired = { ...cur.desired, sleep: false, destroy: false };
        const patch: Partial<EnvRow> = { desired };
        // A changed public switch changes ENV_PUBLIC_URL_<route>, so the next generation compiles the stack again.
        // So does a different choice of services, which the compile narrows the spec to (GH-1149).
        const changed = cur.desired.source?.treeId !== fp.treeId || cur.desired.specDigest !== req.specDigest || pub !== null
          || !sameServices(cur.desired.services, req.services);
        if (changed) {
          patch.generation = cur.generation + 1;
          desired.source = fp;
          desired.specDigest = req.specDigest;
          desired.forceBuild = [];
          if (req.services) desired.services = req.services;
          else delete desired.services;
        }
        if (cur.phase === "failed") Object.assign(patch, this.retryPatch(cur, changed));
        await s.updateEnv(cur.id, patch, this.now());
        if (patch.phase) await s.usageTransition(cur, patch.phase as Phase, this.now(), usageUnit(patch.desired ?? cur.desired));
      });
      await this.reconcile(existing.id);
      return await this.status(existing.id);
    }

    const id = existing?.id ?? `env_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const slug = existing?.slug ?? req.slug;
    const generation = (existing?.generation ?? 0) + 1;
    const now = this.now();
    // The project's defaults until the first sync reports the spec's own lifecycle in its summary (design §12.1).
    const dl = deadlines(now, now, defaultLifecycle(project));
    const desired: Desired = {
      source: fp, specDigest: req.specDigest,
      forceBuild: [], destroy: false, sleep: false, ...(req.services ? { services: req.services } : {}),
      host: hostOf(project.runtimes.params[runtime] ?? {}, this.deps.sizeHost?.(req.claims)),
    };
    await this.store.tx(async (s) => {
      if (existing) {
        await s.updateEnv(id, {
          phase: "requested", generation, served_generation: 0, desired, observed: {}, handle: null, failed_step: null, last_error: null,
          runtime, principal, created_at: now, last_activity_at: now, idle_deadline: dl.idle, hard_deadline: dl.hard, hold_ms: req.holdMs ?? null,
          // A recreated env is a new environment: a new address, if it asks for one.
          public_token: null, public_provider: null, ...publicPatch(null, req.public),
        }, now);
      } else {
        await s.insertEnv({
          id, slug, envKey: key, projectId, name, worktree: null, branch: fp.branch, owner: this.deps.config.owner, principal, runtime,
          desired, now, idleDeadline: dl.idle, hardDeadline: dl.hard, holdMs: req.holdMs ?? null,
        });
        const pub = publicPatch(null, req.public);
        if (pub?.public_token) await s.updateEnv(id, pub, now);
      }
      await s.usageTransition({ id, project: project.name, runtime }, "requested", now, usageUnit(desired));
    });
    await this.reconcile(id);
    return await this.status(id);
  }

  /** `env_down`: destroy. Cancels a running job first; the record is kept. */
  async down(envRef: string): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    if (env.phase === "destroyed") return await this.status(env.id);
    await this.store.updateEnv(env.id, { desired: { ...env.desired, destroy: true } }, this.now());
    const active = await this.store.activeJob(env.id);
    // A destroy already under way is what env_down asks for: cancelling it would only start it again.
    if (active && active.kind !== "destroy") {
      if (active.state === "queued") await this.store.finishJob(active.id, "cancelled", this.now());
      else await this.store.requestCancel(active.id);
    }
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /** Wakes a sleeping env without touching its code (the gateway's wake-on-request). */
  /**
   * The machine's public names changed (design §9.5), as signing in for public addresses does: every env that asked for
   * public access gets a new generation, so its stack compiles again with the names, as an env_up would.
   */
  async publicChanged(): Promise<void> {
    for (const env of await this.store.listEnvs()) {
      if (env.public_provider !== "pixie" || env.phase === "destroyed" || env.desired.destroy) continue;
      await this.store.updateEnv(env.id, { generation: env.generation + 1 }, this.now());
      await this.reconcile(env.id);
    }
  }

  async wake(envRef: string): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    if (env.desired.sleep) await this.store.updateEnv(env.id, { desired: { ...env.desired, sleep: false } }, this.now());
    await this.touch(env.id);
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  async sleep(envRef: string): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    await this.store.updateEnv(env.id, { desired: { ...env.desired, sleep: true } }, this.now());
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /** `env_extend`: set the idle deadline to `hours` from now, capped by the idle TTL and the hard deadline. */
  async extend(envRef: string, hours = 4): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    const idle = extendIdle(this.now(), hours, env.observed.summary?.lifecycle.idleTtlMs ?? DEFAULT_TTL.idleTtlMs, env.hard_deadline, env.keep);
    await this.store.updateEnv(env.id, { idle_deadline: idle, last_activity_at: this.now() }, this.now());
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /** `env_rebuild`: a new generation that force-builds the named services. */
  async rebuild(envRef: string, services: string[]): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    if (env.phase !== "ready") throw new IpcError("busy", `env is ${env.phase}; rebuild needs a ready env`);
    const builds = new Set(env.observed.summary?.builds ?? []);
    const unknown = services.filter((s) => !builds.has(s));
    if (unknown.length) throw new IpcError("invalid", `not built services: ${unknown.join(", ")}`);
    await this.store.updateEnv(env.id, { generation: env.generation + 1, desired: { ...env.desired, forceBuild: services } }, this.now());
    await this.touch(env.id);
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /** `env_reset_data`: queues a reset_data job and returns its id. */
  async resetData(envRef: string): Promise<string> {
    const env = await this.mustGet(envRef);
    if (env.phase !== "ready") throw new IpcError("busy", `env is ${env.phase}; reset needs a ready env`);
    const id = await this.enqueueJob(env, "reset_data");
    if (!id) throw new IpcError("busy", "another job is running for this env");
    await this.touch(env.id);
    return id;
  }

  /** `pixie-env keep`: hold an env past max_ttl, or release it (design §12.1). Operator only. */
  async keep(envRef: string, keep: boolean): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    if (env.phase === "destroyed") throw new IpcError("invalid", `env ${env.slug} is destroyed`);
    await this.store.updateEnv(env.id, { keep }, this.now());
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /** `pixie-env retry`: resume a failed env from its failed step. */
  async retry(envRef: string): Promise<EnvStatus> {
    const env = await this.mustGet(envRef);
    if (env.phase !== "failed") throw new IpcError("invalid", `env is ${env.phase}, not failed`);
    const patch = this.retryPatch(env, false);
    await this.store.updateEnv(env.id, patch, this.now());
    await this.store.usageTransition(env, patch.phase as Phase, this.now(), usageUnit(env.desired));
    await this.reconcile(env.id);
    return await this.status(env.id);
  }

  /**
   * `verify_run` (design §11.1): refuses unless the env is ready and serving the worktree's current
   * code, then queues a verify job. Returns its job id.
   */
  /** `treeId`: the tree the caller's worktree holds now, which the env must be serving (design §11.1). */
  async verify(envRef: string, req: VerifyRunRequest & { treeId?: string | null }): Promise<string> {
    const env = await this.mustGet(envRef);
    if (env.phase !== "ready") throw new IpcError("busy", `env is ${env.phase}; verify needs a ready env`);
    if ((await this.status(env.id, req.treeId ?? undefined)).behind) throw new IpcError("busy", `env ${env.slug} is behind this worktree's code; run env_up first`);
    if (await this.store.activeJob(env.id) || (await this.store.jobsFor(env.id, ["queued", "running"])).some((j) => j.kind === "verify")) {
      throw new IpcError("busy", "another job is running for this env");
    }
    // The control plane knows the checks only by name; the executor finds the gates and hashes each against its approval.
    const all = env.observed.summary?.checks ?? [];
    const checks: string[] | "gates" = req.scenario ? [req.scenario] : req.gates ? "gates" : req.all ? all : [];
    if (!checks.length) throw new IpcError("invalid", "name a scenario, or pass gates or all");
    const unknown = checks === "gates" ? [] : checks.filter((n) => !all.includes(n));
    if (unknown.length) throw new IpcError("invalid", `no scenario named ${unknown.join(", ")}; the spec has ${all.join(", ") || "none"}`);
    const runId = `vr_${new Date(this.now()).toISOString().replace(/[-:]/g, "").slice(0, 15)}_${randomUUID().slice(0, 6)}`;
    const src = env.desired.source!;
    const payload: JobPayloads["verify"] = {
      ...this.envPayload(env), runId, checks,
      fingerprint: {
        headSha: src.headSha, treeId: src.treeId, dirty: src.dirty,
        images: Object.fromEntries(Object.entries(env.observed.images ?? {}).map(([k, v]) => [k, v.imageId])),
        data: Object.fromEntries(Object.entries(env.observed.data ?? {}).map(([k, v]) => [k, { provider: v.provider, templateVersion: v.templateVersion }])),
      },
    };
    const id = await this.store.enqueue({ kind: "verify", subject: { kind: "env", id: env.id }, envId: env.id, generation: env.generation, payload, idempotencyKey: `${env.id}:verify:${runId}` }, { maxAttempts: 1, now: this.now() });
    if (!id) throw new IpcError("busy", "could not queue the verify job");
    this.reportFor.set(id, req.report ?? true);
    await this.touch(env.id);
    this.emit("enqueued");
    return id;
  }

  /** verify_list: each scenario of a ready env's spec, with its gate approval against the current spec hash. */
  async listScenarios(envRef: string): Promise<import("../protocol/ipc.js").ScenarioListing[]> {
    const env = await this.mustGet(envRef);
    if (!env.observed.summary) throw new IpcError("busy", `env is ${env.phase}; its spec is not compiled yet`);
    // The scenarios' runners, gates and files are the spec's content, so the executor, which compiled it, lists them.
    return this.deps.rpc.scenarios(env.id, this.rpcTarget(env));
  }

  private readonly reportFor = new Map<string, boolean>();

  /** Puts every env a principal owns to sleep (slack-relay session end). */
  async release(principal: string): Promise<string[]> {
    const ids = (await this.store.listEnvs()).filter((e) => e.principal === principal && e.phase !== "destroyed").map((e) => e.id);
    for (const id of ids) await this.sleep(id);
    await this.store.revokeTokens(principal, this.now());
    return ids;
  }

  /** Records activity: extends the idle deadline. */
  async touch(envId: string): Promise<void> {
    // The activity's own time, not when the store answers.
    const now = this.now();
    const env = await this.store.getEnv(envId);
    if (!env || env.phase === "destroyed") return;
    const ttl = env.observed.summary?.lifecycle;
    const idle = ttl ? now + ttl.idleTtlMs : env.idle_deadline;
    // An idle deadline past the hard one means nothing unless the env is kept, and env_status would show it.
    const capped = env.hard_deadline !== null && !env.keep && idle !== null ? Math.min(idle, env.hard_deadline) : idle;
    await this.store.updateEnv(env.id, { last_activity_at: now, idle_deadline: Math.max(capped ?? 0, env.idle_deadline ?? 0) }, now);
  }

  // ---- reads ---------------------------------------------------------------

  async get(envRef: string): Promise<EnvRow | undefined> {
    return await this.store.getEnv(envRef);
  }

  async mustGet(envRef: string): Promise<EnvRow> {
    const env = await this.store.getEnv(envRef);
    if (!env) throw new IpcError("not_found", `no env ${envRef}`);
    return env;
  }

  /** The live env of an env key, if one exists. */
  async findByKey(envKey: string): Promise<EnvRow | undefined> {
    return (await this.store.listEnvs()).find((e) => e.env_key === envKey);
  }

  async status(envRef: string, worktreeTreeId?: string): Promise<EnvStatus> {
    const e = await this.mustGet(envRef);
    const active = await this.store.activeJob(e.id);
    const served = e.observed.servedTreeId ?? null;
    const current = worktreeTreeId ?? e.desired.source?.treeId ?? null;
    const s: EnvStatus = {
      id: e.id, slug: e.slug, envKey: e.env_key, project: e.project, name: e.name, worktree: null, branch: e.branch, runtime: e.runtime,
      phase: e.phase, generation: e.generation, servedGeneration: e.served_generation,
      urls: e.observed.summary?.urls ?? {},
      servedTreeId: served, worktreeTreeId: current,
      behind: e.phase !== "destroyed" && (served === null || served !== current || e.generation !== e.served_generation),
      services: e.observed.services ?? [],
      deadlines: { idle: e.idle_deadline, hard: e.hard_deadline },
      keep: e.keep,
      hold: this.holdOf(e),
    };
    if (e.desired.host.size) s.size = e.desired.host.size;
    if (e.phase === "sleeping" && typeof e.handle?.restorableUntil === "number") s.restorableUntil = e.handle.restorableUntil;
    const pub = this.publicRoutesOf(e);
    if (pub) s.publicRoutes = pub;
    // A queued job admission holds back says why; otherwise the last decision that waited does.
    const w = active
      ? active.state === "queued" ? this.held.get(active.id) ?? await this.slotWait() : active.kind === "build" ? await this.deps.images?.waitingFor?.(waiterOf(e.id)) : undefined
      : this.waiting.get(e.id);
    if (w) s.waiting = w;
    if (active) s.jobId = active.id;
    if (e.last_error) {
      s.lastError = e.last_error;
      if (e.last_error.needsHuman) s.needsHuman = e.last_error.needsHuman;
    }
    if (!s.hold.renewing && e.phase !== "destroyed") {
      s.needsHuman ??= `renewing this environment's hold is failing; it runs out at ${new Date(s.hold.until).toISOString()}, and the account's sweeper ` +
        "then snapshots and deletes it. Check the executor's AWS credentials.";
    }
    const sweeper = this.sweeperOf(e);
    if (sweeper) {
      s.sweeper = sweeper;
      if (!sweeper.ok && e.phase !== "destroyed") {
        s.needsHuman ??= this.sweepers.get(sweeper.region)!.found
          ? `the account sweeper in ${sweeper.region} hasn't succeeded ${sweeper.lastRunAt === null ? "since it was installed" : `since ${new Date(sweeper.lastRunAt).toISOString()}`}, `
            + "so nothing removes this environment if envd's machine is lost; read its log group /aws/lambda/pixie-envd-sweeper"
          : `the account has no sweeper in ${sweeper.region}, so nothing removes this environment if envd's machine is lost; `
            + "write to the service's support with this message";
      }
    }
    if (e.failed_step) s.failedStep = e.failed_step;
    const built = Object.entries(e.observed.images ?? {}).filter(([, i]) => i.image);
    if (built.length) {
      s.build = { services: Object.fromEntries(built.map(([svc, i]) => [svc, { image: i.image!, reason: i.reason ?? "present", ...(i.buildId ? { buildId: i.buildId } : {}) }])) };
    }
    const v = await this.store.lastVerifyRun(e.id);
    const checks = v ? Object.values(v.verdicts) : [];
    if (v && checks.length) {
      const gates = checks.filter((c) => c.gate !== false);
      const any = (verdict: string) => checks.some((c) => c.verdict === verdict);
      s.verified = {
        runId: v.runId, treeId: v.treeId,
        verdict: any("error") ? "error" : any("fail") ? "fail" : any("flaky") ? "flaky" : "pass",
        gatesPassed: gates.length > 0 && gates.every((c) => c.gate === true && c.verdict === "pass"),
        at: v.finishedAt,
      };
    }
    return s;
  }


  async list(): Promise<EnvStatus[]> {
    return Promise.all((await this.store.listEnvs()).map((e) => this.status(e.id)));
  }

  // ---- reconcile -----------------------------------------------------------

  /** Applies decisions until the env has to wait for something. */
  /** One env's reconciles run one after another, so two never decide on the same record. */
  reconcile(envId: string): Promise<void> {
    const run = (this.reconciling.get(envId) ?? Promise.resolve()).then(() => this.reconcileNow(envId));
    const tail = run.catch(() => {});
    this.reconciling.set(envId, tail);
    void tail.then(() => this.reconciling.get(envId) === tail && this.reconciling.delete(envId));
    return run;
  }

  private readonly reconciling = new Map<string, Promise<void>>();

  private async reconcileNow(envId: string): Promise<void> {
    for (let i = 0; i < 10; i++) {
      const env = await this.store.getEnv(envId);
      if (!env) return;
      const d = decide(await this.view(env), this.now(), this.limits);
      if (d.action === "wait") {
        this.waiting.set(envId, d.reason);
        break;
      }
      this.waiting.delete(envId);
      if (!await this.apply(env, d)) break;
    }
    await this.phaseEvent(envId);
    this.emit("env", envId);
  }

  /** Periodic work: requeue jobs whose executor died, then reconcile every live env (TTL, limits). */
  async tick(): Promise<void> {
    const now = this.now();
    for (const j of await this.store.expiredLeases(now)) {
      await this.store.addJobEvents(j.id, [{ at: now, level: "warn", msg: "lease expired; requeued" }]);
      await this.store.requeue(j.id, null);
    }
    for (const e of await this.store.listEnvs()) await this.reconcile(e.id);
    const every = this.deps.reapEveryMs ?? 30 * 60_000;
    if (now - this.lastReap >= every) {
      if ((await this.deps.reapDue?.()) ?? true) await this.scheduleReap();
      // Nothing to scan for: ask again in a minute, not at every tick.
      else this.lastReap = now - every + Math.min(every, 60_000);
    }
    this.emit("enqueued");
  }

  private lastReap = 0;

  /**
   * Queues a reap_scan for every project that can run on a remote runtime with a reaper, and one that only renews
   * the builder for each builder region no such scan covers. Returns the job ids, a scan already in flight included,
   * so admin.reap waits for that one rather than reporting none.
   */
  async scheduleReap(): Promise<string[]> {
    this.lastReap = this.now();
    const ids: string[] = [];
    let enqueued = false;
    const inFlight = async (envId: string) => (await this.store.jobsFor(envId, ["queued", "running"]))[0]?.id;
    const covered = new Set<string>();
    for (const p of this.deps.config.projects()) {
      for (const runtime of p.runtimes.allowed) {
        const info = this.deps.runtimes[runtime];
        const params = p.runtimes.params[runtime];
        if (!info?.caps.remote || !info.reaps || typeof params?.region !== "string") continue;
        if (runtime === "ec2") covered.add(params.region);
        const envId = `reap:${p.name}:${runtime}`;
        const live = await inFlight(envId);
        if (live) {
          ids.push(live);
          continue;
        }
        const payload: JobPayloads["reap_scan"] = {
          runtime, project: p.name, machineId: this.deps.config.machineId, scope: { region: params.region },
          holds: await this.holds(p.name, runtime, params.region),
        };
        const id = await this.store.enqueue({ kind: "reap_scan", subject: { kind: "env", id: envId }, envId, generation: 0, payload, idempotencyKey: `${envId}:${this.now()}` }, { maxAttempts: 2, now: this.now() });
        if (id) {
          ids.push(id);
          enqueued = true;
        }
      }
    }
    // A builder renews only through a scan, so a region whose projects all run elsewhere gets one of its own.
    for (const region of Object.keys(this.deps.config.builders ?? {})) {
      if (covered.has(region) || !this.deps.runtimes.ec2?.reaps) continue;
      const envId = `reap:builder:${region}`;
      const live = await inFlight(envId);
      if (live) {
        ids.push(live);
        continue;
      }
      const payload: JobPayloads["reap_scan"] = {
        runtime: "ec2", project: "", machineId: this.deps.config.machineId, scope: { region },
        renewOnly: true, holds: { envs: [], ...(await this.builderHolds(region)) },
      };
      const id = await this.store.enqueue({ kind: "reap_scan", subject: { kind: "env", id: envId }, envId, generation: 0, payload, idempotencyKey: `${envId}:${this.now()}` }, { maxAttempts: 2, now: this.now() });
      if (id) {
        ids.push(id);
        enqueued = true;
      }
    }
    if (enqueued) this.emit("enqueued");
    return ids;
  }

  /**
   * What a reap scan renews (design §12.5): how long each live env of the project and the region's builder are
   * still held. Self-hosted, envd is their owner and its check-in is the scan's own time, so each is its full hold;
   * hosted, each is its owner's last check-in plus the hold, minus now.
   */
  private async holds(project: string, runtime: string, region: string): Promise<NonNullable<JobPayloads["reap_scan"]["holds"]>> {
    const envs = [];
    for (const e of (await this.store.listEnvs()).filter((x) => x.project === project && x.runtime === runtime)) {
      envs.push({ envId: e.id, remainingMs: await this.remaining(this.holdMsOf(e), () => this.deps.checkIns!.env(e)), holdMs: this.holdMsOf(e) });
    }
    return { envs, ...(runtime === "ec2" ? await this.builderHolds(region) : {}) };
  }

  /** What is left of a hold of `ms` past its owner's last check-in; none for an owner never seen. */
  private async remaining(ms: number, lastCheckIn: () => Promise<number | null>): Promise<number> {
    if (!this.deps.checkIns) return ms;
    const at = await lastCheckIn();
    return at === null ? 0 : Math.max(0, at + ms - this.now());
  }

  /** The builder's part of a scan's holds: its hold, and the data volume its builders row names. */
  private async builderHolds(region: string): Promise<Omit<NonNullable<JobPayloads["reap_scan"]["holds"]>, "envs">> {
    const b = this.deps.config.builders?.[region];
    if (!b) return {};
    const row = await this.store.getBuilder(this.deps.config.machineId, region);
    const remainingMs = await this.remaining(b.holdMs, () => this.deps.checkIns!.builder(region));
    return { builderRemainingMs: remainingMs, builderHoldMs: b.holdMs, ...(row ? { builderVolumeId: row.volume_id } : {}) };
  }

  /**
   * Keeps what a scan's renewal wrote, for env_status. A scan that failed or couldn't tag (null) leaves each
   * env's old expiry and turns renewing false; an env the renewal didn't find, such as one not launched yet, stays as it was.
   */
  private async recordRenewal(p: JobPayloads["reap_scan"], renewal: HoldRenewal | null): Promise<void> {
    if (!p.holds || p.actions) return;
    const written = new Map((renewal?.envs ?? []).map((x) => [x.envId, x.until]));
    const now = this.now();
    for (const { envId } of p.holds.envs) {
      const e = await this.store.getEnv(envId);
      if (!e) continue;
      const until = written.get(envId);
      if (until !== undefined) await this.store.updateEnv(e.id, { observed: { ...e.observed, hold: { until, renewing: true } } }, now);
      else if (renewal === null) await this.store.updateEnv(e.id, { observed: { ...e.observed, hold: { until: this.holdOf(e).until, renewing: false } } }, now);
    }
  }

  /**
   * An env whose VM the account sweeper removed (design §12.5, Restore): it sleeps on the snapshot, and the next
   * env_up wakes it from there; with no snapshot left it is destroyed.
   */
  private async recordSwept(s: ReapPlan["swept"][number], now: number): Promise<void> {
    const env = await this.store.getEnv(s.envId);
    if (!env) return;
    await this.store.addAudit({ at: now, actor: "reaper", action: s.snapshot ? "swept" : "destroy", envId: env.id,
      detail: s.snapshot ? { snapshotId: s.snapshot.id, restorableUntil: s.snapshot.restorableUntil } : { reason: "its VM and its snapshot are gone" } });
    if (!s.snapshot) {
      await this.down(env.id);
      return;
    }
    await this.store.tx(async (t) => {
      await t.updateEnv(env.id, {
        phase: "sleeping", desired: { ...env.desired, sleep: true },
        handle: { ...env.handle!, snapshotId: s.snapshot!.id, restorableUntil: s.snapshot!.restorableUntil },
        observed: { ...env.observed, host: { state: "terminated", bootstrapped: false, expiryArmedUntil: null }, services: [] },
      }, now);
      if (env.phase !== "sleeping") await t.usageTransition(env, "sleeping", now, usageUnit(env.desired));
    });
    await this.phaseEvent(env.id);
    this.emit("env", env.id);
  }

  /** env_status's sweeper: the env's region's, once a scan there has read it. */
  private sweeperOf(e: EnvRow): EnvStatus["sweeper"] {
    const region = this.deps.config.projects().find((x) => x.name === e.project)?.runtimes.params[e.runtime]?.region;
    if (typeof region !== "string") return undefined;
    const state = this.sweepers.get(region);
    return state ? { region, lastRunAt: state.lastRunAt, ok: sweeperOk(state, this.now()) } : undefined;
  }

  /**
   * An env's hold (design §12.5): env_up's, else the 2-hour default, and never longer than its project's
   * lifecycle.max_hold, which a plan's hold_hours sets: a plan that holds less cuts the default, and a project that
   * moved to such a plan cuts its envs' holds from the next scan on.
   */
  private holdMsOf(e: EnvRow): number {
    const max = this.deps.config.projects().find((p) => p.name === e.project)?.lifecycle.maxHoldMs ?? Infinity;
    return Math.min(e.hold_ms ?? DEFAULT_HOLD_MS, max);
  }

  /** env_status's hold. Envs on a runtime with nothing in the cloud are held for as long as envd runs. */
  private holdOf(e: EnvRow): EnvStatus["hold"] {
    const ms = this.holdMsOf(e);
    if (!this.deps.runtimes[e.runtime]?.reaps) return { ms, until: this.now() + ms, renewing: true };
    return { ms, until: e.observed.hold?.until ?? e.created_at + ms, renewing: e.observed.hold?.renewing ?? true };
  }

  /** Projects that have a reap scan of this machine in this scan's region (scheduleReap's rule). The profile
   * isn't compared: two profiles can reach the same account, and one that reaches another account can't
   * list this scan's instances anyway. */
  private reapCovered(p: JobPayloads["reap_scan"]): Set<string> {
    const out = new Set<string>([p.project]);
    for (const q of this.deps.config.projects()) {
      if (!q.runtimes.allowed.includes(p.runtime)) continue;
      if (q.runtimes.params[p.runtime]?.region === p.scope.region) out.add(q.name);
    }
    return out;
  }

  /** Applies a reap scan's result: destroys stale envs, and queues stop/terminate for orphans. */
  private async recordVerify(job: JobRow, r: { runId: string; verdicts: Verdicts }): Promise<void> {
    const env = await this.store.getEnv(job.env_id!);
    if (!env || !r?.runId) return;
    let refs: string[] = [];
    if (this.reportFor.get(job.id) !== false && this.deps.reportStatuses) {
      refs = await this.deps.reportStatuses(env.env_key, r.runId).catch(async (err) => {
        await this.store.addJobEvents(job.id, [{ at: this.now(), level: "warn", msg: `posting commit statuses failed: ${(err as Error).message}` }]);
        return [];
      });
    }
    this.reportFor.delete(job.id);
    const p = job.payload as JobPayloads["verify"];
    await this.store.recordVerifyRun({
      runId: r.runId, envId: env.id, generation: job.generation, treeId: p.fingerprint.treeId, verdicts: r.verdicts,
      startedAt: job.started_at ?? job.created_at, finishedAt: job.finished_at ?? this.now(),
    });
    await this.store.setJobResult(job.id, { runId: r.runId, verdicts: r.verdicts, statuses: refs });
    this.emit("verified", job.id);
    this.emit("env", env.id);
  }

  private async applyReap(job: JobRow, result: { instances?: ManagedInstance[]; volumes?: BuilderVolume[]; done?: { stop: string[]; terminate: string[] }; renewal?: HoldRenewal; sweeper?: SweeperState; snapshots?: ReapSnapshot[] }): Promise<ReapPlan | null> {
    const p = job.payload as JobPayloads["reap_scan"];
    const now = this.now();
    if (p.holds) await this.recordRenewal(p, result.renewal ?? null);
    if (result.sweeper) this.sweepers.set(p.scope.region, result.sweeper);
    if (p.renewOnly) return null;
    if (result.done) {
      await this.store.recordResources(null, result.done.terminate.map((id) => ({ provider: "aws", kind: "ec2-instance", externalId: id, region: p.scope.region, deleted: true })), now);
      return null;
    }
    const project = this.deps.config.projects().find((x) => x.name === p.project);
    const envs = await Promise.all((await this.store.listEnvs({ includeDestroyed: true })).filter((e) => e.project === p.project && e.runtime === p.runtime)
      .map(async (e) => ({ id: e.id, name: e.name, slug: e.slug, phase: e.phase, instanceId: e.handle?.id ?? null, keep: e.keep,
        snapshotId: typeof e.handle?.snapshotId === "string" ? e.handle.snapshotId : null, busy: !!await this.store.activeJob(e.id) })));
    const instances = result.instances ?? [];
    const firstSeen: Record<string, number> = {};
    for (const i of instances) {
      const seen = await this.store.resourceFirstSeen("aws", "ec2-instance", i.id);
      if (seen !== undefined) firstSeen[i.id] = seen;
    }
    const plan = planReap(instances, envs, now, {
      protect: project?.reap?.protect ?? [], keepTag: project?.reap?.keepTag ?? "Keep",
      stoppedOlderThanDays: project?.reap?.stoppedOlderThanDays ?? 7, orphanGraceMs: this.deps.orphanGraceMs ?? 60 * 60_000,
    }, firstSeen, { project: p.project, covered: this.reapCovered(p) });
    plan.orphanVolumes = orphanBuilderVolumes(result.volumes ?? [], new Set((await this.store.listBuilders(p.machineId)).map((b) => b.volume_id)));
    // Without the snapshots, a VM that is gone says nothing: it might be restorable.
    if (result.snapshots) plan.swept = sweptEnvs(instances, envs, result.snapshots, now);
    for (const s of plan.swept) await this.recordSwept(s, now);
    // Remember orphans the first time they're seen, so termination waits out the grace period.
    const fresh = new Set(plan.orphans.filter((id) => firstSeen[id] === undefined));
    const orphans = instances.filter((i) => fresh.has(i.id));
    await this.store.recordResources(null, orphans.map((i) => ({ provider: "aws", kind: "ec2-instance", externalId: i.id, region: p.scope.region, tags: i.tags })), now);
    for (const d of plan.destroyEnvs) {
      await this.store.addAudit({ at: now, actor: "reaper", action: "destroy", envId: d.envId, detail: { reason: d.reason } });
      await this.down(d.envId);
    }
    if (plan.stop.length || plan.terminate.length) {
      for (const x of [...plan.stop, ...plan.terminate]) await this.store.addAudit({ at: now, actor: "reaper", action: plan.stop.includes(x) ? "stop" : "terminate", envId: null, detail: x });
      const actions = { stop: plan.stop.map((x) => x.id), terminate: plan.terminate.map((x) => x.id) };
      await this.store.enqueue({ kind: "reap_scan", subject: { kind: "env", id: job.subject_id }, envId: job.subject_id, generation: 0, payload: { ...p, actions }, idempotencyKey: `${job.env_id}:act:${now}` }, { maxAttempts: 2, now });
      this.emit("enqueued");
    }
    return plan;
  }

  private async apply(env: EnvRow, d: Exclude<Decision, { action: "wait" }>): Promise<boolean> {
    const now = this.now();
    if (d.action === "transition") {
      await this.store.tx(async (s) => {
        const patch: Partial<EnvRow> = { phase: d.phase };
        // A finished destroy that env_up took back starts over as a new env would, on the same record (GH-612). The new
        // generation keeps its steps from matching the jobs the first host already ran.
        if (env.phase === "destroying" && d.phase === "requested") Object.assign(patch, this.freshStart(env, now));
        if (d.served) {
          patch.served_generation = env.generation;
          patch.observed = { ...env.observed, servedTreeId: env.desired.source?.treeId };
        }
        await s.updateEnv(env.id, patch, now);
        await s.usageTransition(env, d.phase === "destroyed" ? null : d.phase, now, usageUnit(env.desired));
      });
      await this.phaseEvent(env.id);
      return true;
    }
    const id = await this.store.tx(async (s) => {
      // A sleep for idleness or max age is remembered, so the env stays asleep until env_up clears it.
      if (d.kind === "sleep" && !env.desired.sleep) {
        env = { ...env, desired: { ...env.desired, sleep: true } };
        await s.updateEnv(env.id, { desired: env.desired }, now);
      }
      // So is a destroy: once it finishes the env rests in destroyed, unless env_up cleared this meanwhile (GH-612).
      if (d.kind === "destroy" && !env.desired.destroy) {
        env = { ...env, desired: { ...env.desired, destroy: true } };
        await s.updateEnv(env.id, { desired: env.desired }, now);
      }
      const jobId = await this.enqueueJob(env, d.kind);
      if (jobId && d.phase && d.phase !== env.phase) {
        await s.updateEnv(env.id, { phase: d.phase, last_error: null, failed_step: null }, now);
        await s.usageTransition(env, d.phase, now, usageUnit(env.desired));
      }
      return jobId;
    });
    if (!id) return false;
    if (d.phase) await this.phaseEvent(env.id);
    this.emit("enqueued");
    return true;
  }

  /**
   * The I12 event for an env's phase, when it changed since the last one (design §5.12). The local API learns from
   * these when to register an env's routes with the gateway and when to remove them.
   */
  private async phaseEvent(envId: string): Promise<void> {
    const e = await this.store.getEnv(envId);
    if (!e) return;
    const key = `${e.phase}:${e.generation}:${e.served_generation}`;
    if (this.lastPhase.get(envId) === key) return;
    this.lastPhase.set(envId, key);
    if (e.phase === "destroyed") await this.store.setRoutes(e.id, []);
    await this.event({ type: "phase", env: e.id, phase: e.phase, generation: e.generation, servedGeneration: e.served_generation });
  }

  private readonly lastPhase = new Map<string, string>();

  /** Appends an I12 event and wakes every events() reader. */
  private async event(e: ControlEventData): Promise<void> {
    const cursor = await this.store.appendEvent(e, this.now());
    this.emit("event", cursor);
  }

  private localRuntimes(): string[] {
    return Object.entries(this.deps.runtimes).filter(([, r]) => !r.caps.remote).map(([k]) => k);
  }

  private async view(env: EnvRow): Promise<EnvView> {
    const active = await this.store.activeJob(env.id);
    const last = await this.store.lastFinishedJob(env.id);
    const lc = env.observed.summary?.lifecycle;
    const info = this.deps.runtimes[env.runtime];
    return {
      phase: env.phase, generation: env.generation, servedGeneration: env.served_generation,
      hasHost: env.handle !== null, keep: env.keep,
      idleDeadline: env.idle_deadline, hardDeadline: env.hard_deadline,
      onIdle: lc?.onIdle ?? "sleep", onMax: lc?.onMax ?? "destroy",
      wantDestroy: env.desired.destroy, wantSleep: env.desired.sleep,
      desiredTreeId: env.desired.source?.treeId ?? null, syncedTreeId: env.observed.syncedTreeId ?? null,
      selfExpiry: info?.caps.selfExpiry ?? false, expiryArmedUntil: env.observed.host?.expiryArmedUntil ?? null,
      activeJob: active ? { kind: active.kind, generation: active.generation } : null,
      verifying: (await this.store.jobsFor(env.id, ["queued", "running"])).some((j) => j.kind === "verify"),
      lastJob: last && last.state !== "queued" && last.state !== "running" ? { kind: last.kind, generation: last.generation, state: last.state } : null,
    };
  }

  private async enqueueJob(env: EnvRow, kind: JobKind): Promise<string | null> {
    const spec = { kind, subject: { kind: "env", id: env.id }, envId: env.id, generation: env.generation, payload: this.payload(env, kind), idempotencyKey: idempotencyKey(env.id, kind, env.generation) } as JobSpec;
    return await this.store.enqueue(spec, { maxAttempts: this.deps.maxAttempts ?? 3, now: this.now() });
  }

  /** The token and domain an env's public names take, while it has public access and a domain can be given (design §9.5). */
  private publicNamesOf(env: EnvRow): { token: string; domain: string } | null {
    if (env.public_provider !== "pixie" || !env.public_token || this.deps.publicReason?.(env)) return null;
    const domain = this.deps.pixieDomainOf?.(env) ?? null;
    return domain ? { token: env.public_token, domain } : null;
  }

  /** The env's public routes, each with its address or the reason it has none (design §9.5). */
  private publicRoutesOf(e: EnvRow): PublicRouteStatus[] | undefined {
    const summary = e.observed.summary;
    const routes = (summary?.routes ?? []).filter((r) => r.public);
    if (!routes.length) return undefined;
    const names = this.publicNamesOf(e);
    const why = summary?.publicProvider !== "pixie"
      ? { reason: "no_provider" as const, hint: "The project names no provider of public addresses, and only the developer can choose one: raise a blocker asking whether to name pixie.ai in x-env.public.provider, and don't edit the spec yourself" }
      : e.public_provider !== "pixie" ? { reason: "public_off" as const, hint: "Pass public: true to env_up to give the public routes their addresses" }
      : this.deps.publicReason?.(e) ?? (names ? null : { reason: "provider_error" as const, hint: "pixie.ai hasn't given this environment's public names a domain yet" });
    const provider = this.deps.publicState?.(e) ?? null;
    const down = provider && !provider.connected ? { reason: "provider_error" as const, hint: provider.error ?? "the pixie.ai client isn't connected" } : {};
    return routes.map((r) => (why ? { route: r.name, address: null, ...why } : { route: r.name, address: `https://${r.name}-${names!.token}.${names!.domain}`, ...down }));
  }

  /** What every env job names: the record's metadata, never source, specs or secret values (design §5.4). */
  private envPayload(env: EnvRow): JobPayloads["sync"] {
    const src = env.desired.source;
    const data = Object.entries(env.observed.data ?? {}).filter(([, st]) => Object.keys(st.outputs ?? {}).length);
    return {
      runtime: env.runtime, handle: env.handle, project: env.project, envKey: env.env_key, slug: env.slug,
      source: src ? { treeId: src.treeId, headSha: src.headSha, dirty: src.dirty } : null,
      gateway: this.deps.config.gateway,
      ...(data.length ? { dataOutputs: Object.fromEntries(data.map(([name, st]) => [name, { ...st.outputs }])) } : {}),
      ...(this.publicNamesOf(env) ? { public: this.publicNamesOf(env)! } : {}),
      ...(env.desired.services ? { select: env.desired.services } : {}),
    };
  }

  /** The env an I5 call acts on, at the generation it serves. */
  private rpcTarget(env: EnvRow): RpcTarget {
    return { ...this.envPayload(env), generation: env.served_generation || env.generation };
  }

  private payload(env: EnvRow, kind: JobKind): JobPayloads[JobKind] {
    const base = this.envPayload(env);
    const d = env.desired;
    const grace = this.limits.expiryGraceMs;
    const idle = env.idle_deadline ?? this.now();
    const host = (): HostSpec => ({
      envId: env.id, slug: env.slug, project: env.project, owner: env.owner, resources: {},
      expiry: { idleUntil: hostExpiry(idle, grace), hardUntil: env.hard_deadline ?? idle },
      holdMs: this.holdMsOf(env),
      tags: {
        "pixie:managed": "true", "pixie:machine": this.deps.config.machineId, "pixie:env": env.id, Owner: env.owner,
        "pixie:hold": String(Math.round(this.holdMsOf(env) / 1000)),
      },
      params: d.host.params, generation: env.generation,
    });
    switch (kind) {
      case "provision":
        return { ...base, host: host() };
      case "sync":
        return base;
      case "build":
        return {
          ...base, force: d.forceBuild, builder: { region: builderRegion(env) },
          previous: Object.fromEntries(Object.entries(env.observed.images ?? {}).map(([k, v]) => [k, v.imageRef])),
        };
      case "start":
        return { ...base, warm: env.phase === "waking", pins: pinsOf(env) };
      case "seed":
        return { ...base, bootStartedAt: env.observed.boot?.startedAt ?? null };
      case "wake": {
        // An env the sweeper removed wakes as a new VM made from its snapshot (design §12.5, Restore).
        const snapshotId = typeof env.handle?.snapshotId === "string" ? env.handle.snapshotId : undefined;
        return {
          ...base, expiryUntil: hostExpiry(Math.max(idle, this.now()), grace),
          ...(snapshotId ? { restore: { ...host(), restoreFrom: snapshotId } } : {}),
        };
      }
      case "destroy":
        return base;
      case "extend":
        return { ...base, until: hostExpiry(idle, grace) };
      case "sleep":
        return base;
      case "reset_data":
        return base;
      default:
        throw new Error(`no payload for ${kind}`);
    }
  }

  /** What a destroyed env's record takes to start over from requested: a new generation, no host, fresh deadlines. */
  private freshStart(env: EnvRow, now: number): Partial<EnvRow> {
    const project = this.deps.config.projects().find((p) => p.name === env.project);
    const dl = project ? deadlines(now, now, defaultLifecycle(project)) : { idle: env.idle_deadline, hard: env.hard_deadline };
    return {
      generation: env.generation + 1, served_generation: 0, observed: {}, handle: null, failed_step: null, last_error: null,
      created_at: now, last_activity_at: now, idle_deadline: dl.idle, hard_deadline: dl.hard,
    };
  }

  private retryPatch(env: EnvRow, treeChanged: boolean): Partial<EnvRow> {
    let step = env.failed_step ?? "provision";
    if (treeChanged && ["build", "start", "seed"].includes(step)) step = env.handle ? "sync" : "provision";
    const phase = STEP_PHASE[step] ?? (env.served_generation > 0 ? "ready" : "requested");
    return { phase, failed_step: null, last_error: null };
  }

  // ---- EnvDirectory (I4) -------------------------------------------------------

  /** The record's metadata for each env that exists, for an executor serving its live calls (design §5.4). */
  async describe(envIds: string[]): Promise<EnvDescription[]> {
    const out: EnvDescription[] = [];
    for (const id of envIds) {
      const e = await this.store.getEnv(id);
      if (e) out.push({ envId: e.id, generation: e.generation, servedGeneration: e.served_generation, target: this.rpcTarget(e) });
    }
    return out;
  }

  // ---- JobSource (I4, executor side) ----------------------------------------

  /** Whether the limits let a queued job run now; a held job's reason is what env_status shows. */
  private async admits(j: JobRow & { runtime: string | undefined }): Promise<boolean> {
    if (j.kind === "image_build") return (await this.deps.images?.admit(j)) ?? false;
    const envId = j.subject_id;
    const local = this.localRuntimes();
    const isLocal = j.runtime !== undefined && local.includes(j.runtime);
    const reason = admit(j.kind, isLocal, this.limits, {
      holdingEnvs: await this.store.countHoldingEnvs(envId),
      holdingLocalEnvs: local.length ? await this.store.countHoldingEnvs(envId, local) : 0,
      freeMemGb: isLocal ? (this.deps.freeMem ?? freemem)() / 1024 ** 3 : Infinity,
    });
    if (reason) {
      this.held.set(j.id, reason);
      this.emit("env", envId);
    } else this.held.delete(j.id);
    return reason === null;
  }

  /**
   * Why a queued job no limit holds back still waits: every executor's job slots are taken (limits.max_parallel_jobs,
   * design §8.5). Image builds hold no job slot.
   */
  private async slotWait(): Promise<string | undefined> {
    if (!this.slots.size) return undefined;
    const max = [...this.slots.values()].reduce((a, b) => a + b, 0);
    const running = await this.store.runningSlotJobs();
    return running >= max ? `waiting for a job slot (${running} running, limits.max_parallel_jobs ${max})` : undefined;
  }

  /** The oldest queued job for one of `runtimes` that admission lets run; one it holds back is retried later. */
  private claimOne(agentId: string, runtimes: string[]): Promise<Job | null> {
    return this.store.tx(async (s) => {
      const now = this.now();
      for (const j of await s.claimable(now, 50)) {
        const runtime = (j.payload as { runtime?: string }).runtime;
        if (runtime && !runtimes.includes(runtime)) continue;
        if (this.deps.offers && !(await this.deps.offers(j, agentId, s))) continue;
        if (!(await this.admits({ ...j, runtime }))) {
          await s.holdJob(j.id, now + ADMIT_RETRY_MS);
          continue;
        }
        const leased = await s.leaseJob(j.id, agentId, now, this.leaseMs);
        if (leased) return leased;
      }
      return null;
    });
  }

  async claim(agentId: string, caps: AgentCaps, waitMs: number): Promise<Job | null> {
    // A claim for image builds alone comes from an executor whose slots are full; it doesn't say how many it has.
    if (caps.runtimes.length) this.slots.set(agentId, caps.maxParallel);
    const until = Date.now() + waitMs;
    for (;;) {
      const job = await this.claimOne(agentId, caps.runtimes);
      if (job) {
        if (job.envId) this.emit("env", job.envId);
        return job;
      }
      const left = until - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(left, 1_000));
        function done() {
          clearTimeout(t);
          resolve();
        }
        this.once("enqueued", done);
      });
    }
  }

  async report(r: JobReport): Promise<{ cancel: boolean }> {
    const job = await this.store.getJob(r.jobId);
    if (!job || job.state !== "running" || job.lease_owner !== r.agentId) return { cancel: true };
    const now = this.now();
    if (r.events?.length) {
      await this.store.addJobEvents(job.id, r.events);
      if (job.env_id) for (const event of r.events) await this.event({ type: "job", env: job.env_id, jobId: job.id, kind: job.kind, event });
    }
    if (job.kind === "image_build") return await this.reportImage(job, r, now);
    if (r.observed) await this.mergeObserved(job, r.observed);

    if (r.status === "progress") {
      await this.store.extendLease(job.id, r.agentId, now + this.leaseMs);
      this.emit("env", job.env_id!);
      return { cancel: job.cancel_requested };
    }
    if (r.status === "succeeded") {
      await this.store.finishJob(job.id, "succeeded", now, r.result);
      await this.afterSuccess(job, r.result);
    } else if (job.cancel_requested) {
      await this.store.finishJob(job.id, "cancelled", now, undefined, r.error);
    } else {
      await this.failed(job, r.error ?? { code: "internal", message: "job failed without an error", retryable: false });
    }
    this.emit("job", job.id);
    await this.reconcile(job.env_id!);
    return { cancel: false };
  }

  /**
   * An image_build job's report: the build's record is the image API's, and a failed build is never retried, except
   * hosted, a job whose request hasn't reached the executor through the relay yet (RLY-15), which waits for it.
   */
  private async reportImage(job: JobRow, r: JobReport, now: number): Promise<{ cancel: boolean }> {
    if (r.status === "progress") {
      await this.store.extendLease(job.id, r.agentId, now + this.leaseMs);
      await this.deps.images?.progress(job, r);
      return { cancel: job.cancel_requested };
    }
    if (r.status === "failed" && r.error?.code === "source_missing" && r.error.retryable && !job.cancel_requested && job.attempts < REQUEST_WAIT_ATTEMPTS) {
      const delay = Math.min((this.deps.backoffBaseMs ?? 5_000) * 2 ** (job.attempts - 1), 60_000);
      await this.store.addJobEvents(job.id, [{ at: now, level: "warn", msg: `the build's request hasn't reached the executor; retrying in ${Math.round(delay / 1000)}s` }]);
      await this.store.requeue(job.id, now + delay, r.error);
      this.emit("enqueued");
      return { cancel: false };
    }
    await this.store.finishJob(job.id, job.cancel_requested && r.status === "failed" ? "cancelled" : r.status, now, r.result, r.error);
    await this.deps.images?.finished((await this.store.getJob(job.id))!, r);
    this.emit("job", job.id);
    return { cancel: false };
  }

  private async failed(job: JobRow, error: NonNullable<JobReport["error"]>): Promise<void> {
    const now = this.now();
    if (error.retryable && job.attempts < job.max_attempts) {
      const base = this.deps.backoffBaseMs ?? 5_000;
      const delay = Math.min(base * 2 ** (job.attempts - 1), 5 * 60_000);
      await this.store.addJobEvents(job.id, [{ at: now, level: "warn", msg: `attempt ${job.attempts} failed; retrying in ${Math.round(delay / 1000)}s`, data: { code: error.code } }]);
      await this.store.requeue(job.id, now + delay, error);
      await this.store.updateEnv(job.env_id!, { last_error: error }, now);
      return;
    }
    await this.store.finishJob(job.id, "failed", now, undefined, error);
    if (job.kind === "reap_scan") await this.recordRenewal(job.payload as JobPayloads["reap_scan"], null);
    const env = await this.store.getEnv(job.env_id!);
    if (!env) return;
    // Results for an older generation never change the phase; reconcile restarts with the newest code.
    if (job.generation < env.generation && STEP_PHASE[job.kind] && job.kind !== "destroy") return;
    // A pull that found its image gone sends the env back to its build step, whose resolve builds it again
    // (design §5.7 Retention). Once per generation: a second one fails the env like any start.
    if (job.kind === "start" && error.code === "image_gone" && !await this.rebuiltForGoneImage(env)) {
      await this.store.addJobEvents(job.id, [{ at: now, level: "warn", msg: "an image was gone from the registry; resolving and building again" }]);
      await this.store.updateEnv(env.id, { phase: "building", last_error: error }, now);
      await this.enqueueJob((await this.store.getEnv(env.id))!, "build");
      this.emit("enqueued");
      return;
    }
    if (job.kind === "extend" || job.kind === "reset_data" || job.kind === "verify") {
      await this.store.updateEnv(env.id, { last_error: error }, now);
      return;
    }
    await this.store.tx(async (s) => {
      await s.updateEnv(env.id, { phase: "failed", failed_step: job.kind, last_error: error }, now);
      await s.usageTransition(env, "failed", now, usageUnit(env.desired));
    });
  }

  /** Whether this generation already went back to its build step for an image gone from the registry. */
  private async rebuiltForGoneImage(env: EnvRow): Promise<boolean> {
    return (await this.store.jobsFor(env.id, ["failed"])).filter((j) => j.kind === "start" && j.generation === env.generation && j.error?.code === "image_gone").length > 1;
  }

  private async afterSuccess(job: JobRow, result: unknown): Promise<void> {
    if (job.kind === "verify") {
      void this.recordVerify(job, result as { runId: string; verdicts: Verdicts });
      return;
    }
    if (job.kind === "reap_scan") {
      const plan = await this.applyReap(job, (result ?? {}) as never);
      if (plan) await this.store.setJobResult(job.id, { ...(result as object), plan });
      return;
    }
    const env = await this.store.getEnv(job.env_id!);
    if (!env) return;
    if (job.kind === "wake" || job.kind === "sleep") await this.store.updateEnv(env.id, { last_error: null }, this.now());
    if (job.kind === "destroy") await this.store.updateEnv(env.id, { handle: null }, this.now());
    if (job.kind === "reset_data" && result && typeof result === "object") {
      await this.store.updateEnv(env.id, { observed: { ...env.observed, data: result as Observed["data"] } }, this.now());
    }
  }

  private async mergeObserved(job: JobRow, patch: NonNullable<JobReport["observed"]>): Promise<void> {
    const env = await this.store.getEnv(job.env_id!);
    if (!env) return;
    const now = this.now();
    const obs: Observed = { ...env.observed };
    const p: Partial<EnvRow> = {};
    if (patch.handle !== undefined) p.handle = patch.handle;
    // A new host is held from its launch, so the hold runs from here until the first renewal reports.
    if (patch.handle && !env.handle && !obs.hold) obs.hold = { until: now + this.holdMsOf(env), renewing: true };
    if (patch.host) obs.host = patch.host;
    if (patch.syncedTreeId) obs.syncedTreeId = patch.syncedTreeId;
    if (patch.boot) {
      obs.boot = patch.boot;
      await this.store.recordBoot(env.id, patch.boot);
    }
    if (patch.images) {
      obs.images = { ...obs.images, ...patch.images };
      await this.store.recordImages(env.id, patch.images, now);
    }
    if (patch.services) obs.services = patch.services;
    if (patch.data) obs.data = { ...obs.data, ...patch.data };
    if (patch.seededGeneration !== undefined) obs.seededGeneration = patch.seededGeneration;
    if (patch.resources) await this.store.recordResources(env.id, patch.resources, now);
    if (patch.peak) await this.deps.runPeak?.(env, patch.peak);
    const exposed = (x: Observed["summary"]) => JSON.stringify([x?.routes, x?.lifecycle.wakeOnRequest ?? false]);
    if (patch.summary && exposed(patch.summary) !== exposed(obs.summary)) {
      await this.store.setRoutes(env.id, patch.summary.routes.filter((r) => r.hostname).map((r) => ({ name: r.name, hostname: r.hostname!, kind: r.kind })));
      await this.event({ type: "routes", env: env.id, slug: env.slug, routes: patch.summary.routes, wakeOnRequest: patch.summary.lifecycle.wakeOnRequest ?? false });
    }
    if (patch.summary) {
      // The spec's lifecycle replaces the project's defaults once a sync reports it (design §12.1), within this
      // controller's own limits: a shared executor caps it by its tenant defaults, not by the account's plan (#555 6.1).
      const was = obs.summary?.lifecycle;
      const limits = this.deps.config.projects().find((x) => x.name === env.project)?.lifecycle;
      if (limits) patch.summary = { ...patch.summary, lifecycle: capLifecycle(patch.summary.lifecycle, limits) };
      obs.summary = patch.summary;
      const lc = patch.summary.lifecycle;
      if (!was || was.idleTtlMs !== lc.idleTtlMs || was.maxTtlMs !== lc.maxTtlMs) {
        const dl = deadlines(env.created_at, env.last_activity_at, lc);
        p.hard_deadline = dl.hard;
        p.idle_deadline = env.keep ? env.last_activity_at + lc.idleTtlMs : dl.idle;
      }
    }
    p.observed = obs;
    await this.store.updateEnv(env.id, p, now);
  }

  /** Resolves when the job finishes. */
  waitJob(jobId: string, timeoutMs: number): Promise<JobRow> {
    return new Promise((resolve, reject) => {
      const check = async () => {
        const j = await this.store.getJob(jobId);
        if (j && j.state !== "queued" && j.state !== "running") {
          cleanup();
          resolve(j);
        }
      };
      const onJob = (id: string) => id === jobId && check();
      const t = setTimeout(() => {
        cleanup();
        reject(new IpcError("busy", "timed out waiting for the job"));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(t);
        this.off("job", onJob);
      };
      this.on("job", onJob);
      check();
    });
  }
}

/** An env on EC2 builds on its region's builder VM; an env on local Docker on the local builder (design §5.7). */
function builderRegion(env: EnvRow): string {
  const region = env.desired.host.params.region;
  return env.runtime === "ec2" && typeof region === "string" ? region : "local";
}

/** Each built service's image from the last build step, for start to write into the overlay. */
function pinsOf(env: EnvRow): Record<string, ImagePin> {
  const out: Record<string, ImagePin> = {};
  for (const [svc, i] of Object.entries(env.observed.images ?? {})) if (i.image && i.pull) out[svc] = { image: i.image, pull: i.pull };
  return out;
}

/** How many times an image_build job waits for its request to arrive through the relay. */
const REQUEST_WAIT_ATTEMPTS = 10;

function hostOf(params: Record<string, unknown>, sized: { params: Record<string, unknown>; size: HostSize } | undefined): Desired["host"] {
  return sized ? { params: { ...params, ...sized.params }, size: sized.size } : { params };
}

function usageUnit(d: Desired): unknown {
  const t = d.host.params.instance_type;
  const disk = d.host.params.root_gb;
  return typeof t === "string" ? { instanceType: t, ...(typeof disk === "number" ? { rootGb: disk } : {}) } : undefined;
}

/** A new env's lifecycle until its first sync: the defaults, within the operator's limits (design §12.1). */
function defaultLifecycle(p: ProjectSettings): { idleTtlMs: number; maxTtlMs: number } {
  return { idleTtlMs: Math.min(DEFAULT_TTL.idleTtlMs, p.lifecycle.maxIdleTtlMs), maxTtlMs: Math.min(DEFAULT_TTL.maxTtlMs, p.lifecycle.maxTtlMs) };
}



/** env_up's hold may not pass the operator's ceiling, `projects.<p>.lifecycle.max_hold` (design §12.5). */
function checkHold(ms: number, project: string, maxMs: number): void {
  if (!(ms > 0)) throw new IpcError("invalid", "hold must be longer than zero");
  if (ms > maxMs) throw new IpcError("invalid", `policy: a hold of ${durationText(ms)} is longer than projects.${project}.lifecycle.max_hold (${durationText(maxMs)})`);
}

function durationText(ms: number): string {
  const units: [number, string][] = [[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"], [1_000, "s"]];
  const [size, unit] = units.find(([u]) => ms % u === 0) ?? [1, "ms"];
  return `${ms / size}${unit}`;
}

/**
 * The record's public settings after an env_up with this request (design §9.5), or null when they don't change. The
 * token is drawn the first time an env gets public access and kept through off and on; without a request, nothing moves.
 */
export function publicPatch(env: Pick<EnvRow, "public_token" | "public_provider"> | null, pub: UpRequest["public"]): Partial<EnvRow> | null {
  if (!pub) return null;
  const cur = { public_token: env?.public_token ?? null, public_provider: env?.public_provider ?? null };
  const next = pub.on ? { public_token: cur.public_token ?? publicToken(), public_provider: "pixie" } : { ...cur, public_provider: null };
  return next.public_token === cur.public_token && next.public_provider === cur.public_provider ? null : next;
}

/** 10 random characters from [a-z0-9], the hard-to-guess part of a public route's name. */
export function publicToken(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join("");
}

/** Whether two env_up service choices start the same services; absent is every service. */
function sameServices(a: string[] | undefined, b: string[] | undefined): boolean {
  return [...a ?? []].sort().join() === [...b ?? []].sort().join() && !a === !b;
}
