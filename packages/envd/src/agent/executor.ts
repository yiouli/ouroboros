/**
 * The executor (design §3.2): claims jobs from a JobSource, runs each as a step against a runtime,
 * and reports progress, observed facts and how it ended. It never touches the control database.
 * It also answers live operations (I5) directly through the runtime.
 */
import {
  StepError, type AgentRpc, type EnvJobKind, type ImageRpc, type JobPayloads, type RpcTarget, type Job, type JobError, type JobEvent, type JobKind, type JobSource,
} from "../protocol/jobs.js";
import type { ScenarioListing } from "../protocol/ipc.js";
import type { EnvDirectory } from "../protocol/live.js";
import type { Clock, ExecRequest, ExecResult, LogLine, LogsRequest, ObservedPatch, RuntimeHandle, Upstream } from "../protocol/types.js";
import { redact, redactValue } from "../protocol/redact.js";
import { secretsKey } from "./tenants.js";
import { canonicalJson, contentFree, requestHash, type BuildRequest } from "../protocol/images.js";
import { summarize, type CompiledEnv } from "@pixie/env-spec";
import type { DataProviders } from "../data/types.js";
import { NeedsHuman, type PluginHost } from "../plugins/api.js";
import type { Runtime, StepContext } from "../runtime/types.js";
import type { ImageApiBuilder } from "./build.js";
import type { LocalImageBuilder } from "./build/local-builder.js";
import type { VmImageBuilder } from "./build/vm-builder.js";
import type { EnvCompiler } from "./compile.js";
import { scenarioHash, type StepInputs, type StepPayloads } from "./inputs.js";
import { imageBuild } from "./steps/image-build.js";
import { STEPS } from "./steps/index.js";

/** Resolves a secret ref (`env:X`, `file:p`, `keychain:n`) to its value, or null when it has none. */
export type SecretResolver = (ref: string) => Promise<string | null>;

/**
 * An HTTP GET through the gateway, returning the status code. `ctx.tenant` is the organization of the job that probes,
 * which an executor that serves several needs to find the environment: a slug is unique only within one.
 */
export type Probe = (url: string, signal: AbortSignal, ctx?: { tenant?: string }) => Promise<number>;

/** The part of the public-tunnel exposer the executor drives (design §9.5). */
export interface PublicNames {
  register(envId: string, names: { route: string; hostname: string }[], upstream: () => Promise<Upstream>): void;
  unregister(envId: string): void;
  setSleeping(envId: string, sleeping: boolean, wakeOnRequest: boolean): void;
}

export interface ExecutorDeps {
  source: JobSource;
  /** Where public routes' names are registered while public access is on (design §9.5). */
  publicExposer?: PublicNames;
  agentId: string;
  /** The record's metadata for an env this executor hasn't run a job for (design §5.4). */
  directory?: EnvDirectory;
  runtimes: Record<string, Runtime>;
  /** Builds an env's images through the image API (I7). */
  builder: ImageApiBuilder;
  data: DataProviders;
  plugins: PluginHost;
  secrets: SecretResolver;
  /**
   * Deletes everything an organization keeps on this executor besides its environments' instances, its builder
   * included, and counts each kind. Only an executor that serves several organizations has it. `ctx` is the purge
   * job's, which waiting for the builder's VM to go heartbeats.
   */
  purgeTenant?: (tenant: string, ctx: StepContext) => Promise<Record<string, number>>;
  /** `relay` on an executor whose projects' secrets are set with `pixie-env secret`, which a missing one's message then names. */
  secretsSetBy?: "profile" | "relay";
  probe: Probe;
  clock: Clock;
  maxParallel?: number;
  /**
   * The operator profile's limits, which the executor holds provisions to on its own count of live
   * hosts, whatever the control plane asked (design §8.5). `machineId` names this executor's hosts.
   */
  limits?: { maxActiveEnvs: number; maxLocalEnvs: number; machineId: string };
  heartbeatMs?: number;
  /** How often a starting host's self-stop timer is checked (default 5 minutes). */
  rearmMs?: number;
  /** How long one claim waits for work. */
  claimWaitMs?: number;
  /** Poll interval for readiness checks. */
  pollMs?: number;
  onError?: (err: unknown) => void;
  /**
   * Called once when the control plane refuses a claim for good (see `refusedForGood`), and again only if the reason
   * changes. The executor then asks again only rarely, instead of passing each refusal to onError.
   */
  onRevoked?: (err: unknown, why: RefusedForGood) => void;
  /** ~/.pixie-env/evidence */
  evidenceDir?: string;
  playwrightImage?: string;
  /** HTTP to env URLs; defaults to the gateway. `ctx.tenant` is as for `probe`. */
  fetch?: (url: string, init?: RequestInit, ctx?: { tenant?: string }) => Promise<Response>;
  runners?: import("@pixie/verify").ScenarioRunner[];
  /** The local builder, which runs image_build jobs and answers the image API's live calls (I7). */
  images?: LocalImageBuilder;
  /**
   * The builder VM of a region, from the operator profile's builders.<region>; null when it has none. With `tenant`,
   * that organization's own builder records, on an executor that serves several.
   */
  builders?: (region: string, tenant?: string, asked?: JobPayloads["image_build"]["builderParams"]) => VmImageBuilder | null;
  /** Refuses, by throwing, a build that would push outside what its organization may: set by an executor that serves several. */
  pushGuard?: (tenant: string | undefined, repo: string) => void;
  /** What each step works from besides its payload (design §5.4): the generation's compile, the checkout, the profile. */
  inputs?: StepInputs;
  /** The executor's spec compiler, which also gives live calls an env's compose args. */
  compiler?: EnvCompiler;
  verifyClock?: import("@pixie/verify").Clock;
  /** Hosted: build requests the relay delivered (I5 pushBuildRequest), for image_build jobs whose payload carries none. */
  buildRequests?: { get(requestHash: string): Promise<import("../protocol/images.js").BuildRequest | null> | import("../protocol/images.js").BuildRequest | null };
  /** Hosted: copies a verify run's result directory to the stack's bucket (ACX-16). */
  evidenceSink?: (runId: string) => Promise<void>;
}

/** What a step gets besides the job: its runtime, the shared services, and a place to put facts. */
export interface StepEnv {
  job: Job<EnvJobKind>;
  runtime: Runtime;
  ctx: StepContext;
  deps: ExecutorDeps;
  /** Facts reported with the result, even when the step fails (e.g. a host created before an error). */
  observe(patch: ObservedPatch): void;
  /** Values to redact from events (resolved secrets). */
  secretValues: Set<string>;
}

export type Step = (env: StepEnv) => Promise<unknown>;

export type RefusedForGood = "disconnected" | "deleted";

/**
 * Whether a failed claim says the control plane will never serve this executor again, and why: `disconnected`, its
 * account was disconnected (403, code `revoked`); `deleted`, no executor holds its certificate any more, as once its
 * account is deleted (401, code `unknown_executor`). A control plane that sent no such code says it in the message.
 * Any other 401, as for a certificate of another CA, is not this. The control plane never brings either back, so
 * asking again each second only fills the journal and loads the control plane (GH-681).
 */
export function refusedForGood(err: unknown): RefusedForGood | null {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  const message = String(e?.message);
  if (e?.status === 403 && (e.code === "revoked" || (e.code === undefined && /account was disconnected|was revoked/.test(message)))) return "disconnected";
  if (e?.status === 401 && (e.code === "unknown_executor" || /certificate isn't any executor's/.test(message))) return "deleted";
  return null;
}

/** A refused-for-good executor's first wait before claiming again, doubled after each refusal up to the longest. */
const REVOKED_FIRST_MS = 60_000;
const REVOKED_LONGEST_MS = 10 * 60_000;

/** How long runOnce lets a job run alone before it counts as waiting on another. */
const BESIDE_AFTER_MS = 25;

/** The steps that bring an env up, which run before the control plane re-arms the host's timer from its idle deadline. */
const STARTING_STEPS = new Set(["sync", "build", "start", "seed"]);

/**
 * Keeps a running host's self-stop timer at least 20 minutes ahead while the executor starts its env, so a slow start
 * isn't cut off by the host's own timer (docs/hosted-envd-service/fast-start.md). It re-arms the timer 30 minutes
 * ahead and never earlier than it is; a host that isn't running, or has no timer armed, is left as it is.
 */
async function keepAhead(runtime: Runtime, h: RuntimeHandle, now: number): Promise<void> {
  const host = await runtime.inspectHost(h);
  if (host.state !== "running" || host.expiryArmedUntil === null || host.expiryArmedUntil >= now + 20 * 60_000) return;
  await runtime.armExpiry(h, now + 30 * 60_000);
}

export class Executor implements AgentRpc, ImageRpc {
  private running = 0;
  private stopped = true;
  private loop: Promise<void> | null = null;
  private readonly inflight = new Set<Promise<void>>();
  /** Jobs runOnce started beside the one it runs. */
  private readonly beside = new Set<Promise<void>>();
  /** Ends the claim loop's current wait early, for stop. */
  private wake: (() => void) | null = null;

  /** Each env's wake-on-request setting, from its last sync, for its public names while it sleeps. */
  private readonly publicWake = new Map<string, boolean>();

  constructor(private readonly deps: ExecutorDeps) {}

  get caps() {
    return { runtimes: Object.keys(this.deps.runtimes), maxParallel: this.deps.maxParallel ?? 4 };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop = this.claimLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.loop;
    await Promise.allSettled([...this.inflight]);
  }

  private async claimLoop(): Promise<void> {
    // While the control plane refuses this executor for good: the next wait, and the reason last reported.
    let revokedWait: number | null = null;
    let reported: RefusedForGood | null = null;
    while (!this.stopped) {
      // With every job slot taken, image builds still run: the image API admits them by the builder's own
      // limits, and the env build steps holding the slots may be waiting on them.
      const full = this.running >= this.caps.maxParallel;
      let job: Job | null = null;
      try {
        job = await this.deps.source.claim(this.deps.agentId, full ? { ...this.caps, runtimes: [] } : this.caps, this.deps.claimWaitMs ?? 1_000);
        revokedWait = null;
        reported = null;
      } catch (err) {
        const why = refusedForGood(err);
        if (why) {
          if (why !== reported) {
            reported = why;
            if (this.deps.onRevoked) this.deps.onRevoked(err, why);
            else this.deps.onError?.(err);
          }
          revokedWait = revokedWait === null ? REVOKED_FIRST_MS : Math.min(revokedWait * 2, REVOKED_LONGEST_MS);
          await this.pause(revokedWait);
        } else {
          this.deps.onError?.(err);
          await this.pause(1_000);
        }
      }
      if (job) this.spawn(job);
    }
  }

  /** Waits `ms`, or until stop. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); resolve(); }
      this.wake = () => { this.wake = null; done(); };
    });
  }

  /** Image builds hold no job slot (see claimLoop). */
  private spawn(job: Job): void {
    const slot = job.kind !== "image_build";
    if (slot) this.running++;
    const p = this.run(job).catch((err) => this.deps.onError?.(err)).finally(() => {
      if (slot) this.running--;
      this.inflight.delete(p);
    });
    this.inflight.add(p);
  }

  /** Claims and runs at most one job to completion. For tests and single-step drivers. */
  /**
   * Runs the next ready job to its end. A job that waits on others, as an environment's build step waits on
   * its image builds, gets them run beside it; drain waits for those too.
   */
  async runOnce(): Promise<Job | null> {
    const job = await this.deps.source.claim(this.deps.agentId, this.caps, 0);
    if (!job) return null;
    let done = false;
    const p = this.run(job).finally(() => void (done = true));
    while (!done) {
      await Promise.race([p, new Promise<void>((r) => setTimeout(r, BESIDE_AFTER_MS))]);
      if (done) break;
      // Only jobs with no runtime, the image builds: another env's steps keep their turn.
      const b = await this.deps.source.claim(this.deps.agentId, { ...this.caps, runtimes: [] }, 0);
      if (b) {
        const q: Promise<void> = this.run(b).finally(() => this.beside.delete(q));
        this.beside.add(q);
      }
    }
    await p;
    return job;
  }

  /** Runs every job that is ready now, one at a time, until none is left. */
  async drain(max = 100): Promise<JobKind[]> {
    const kinds: JobKind[] = [];
    while (kinds.length < max) {
      const job = await this.runOnce();
      if (job) {
        kinds.push(job.kind);
        continue;
      }
      if (!this.beside.size) break;
      await Promise.all(this.beside);
    }
    return kinds;
  }

  async run(job: Job): Promise<void> {
    const abort = new AbortController();
    const events: JobEvent[] = [];
    const observed: ObservedPatch = {};
    const secretValues = new Set<string>();
    const clock = this.deps.clock;
    const flush = async () => {
      const batch = events.splice(0).map((e) => ({ ...e, msg: redact(e.msg, secretValues) }));
      const { cancel } = await this.deps.source.report({ jobId: job.id, agentId: this.deps.agentId, status: "progress", events: batch });
      if (cancel && !abort.signal.aborted) abort.abort(new StepError({ code: "internal", message: "cancelled", retryable: false }));
    };
    const ctx: StepContext = {
      log: (e) => events.push({ at: e.at ?? clock.now(), level: e.level, msg: e.msg, ...(e.data ? { data: e.data } : {}) }),
      signal: abort.signal,
      heartbeat: flush,
      plugins: this.deps.plugins,
      now: () => clock.now(),
    };
    const timer = setInterval(() => void flush().catch(() => {}), this.deps.heartbeatMs ?? 15_000);
    let rearm: ReturnType<typeof setInterval> | undefined;
    // Every job leaves a start and an end in its events, so env_wait's recent events cover each step (design §5.1).
    ctx.log({ level: "info", msg: `${job.kind} started${job.attempt > 1 ? ` (attempt ${job.attempt})` : ""}` });
    const runtime = this.deps.runtimes[(job.payload as { runtime: string }).runtime];
    try {
      if (job.kind === "image_build") {
        let p = job.payload as JobPayloads["image_build"];
        // RLY-15: hosted, the control plane never holds a request's content; it arrives through the relay first.
        if (!p.request) {
          const request = await this.deps.buildRequests?.get(p.requestHash);
          if (!request) throw new StepError({ code: "source_missing", message: `build ${p.buildId}'s request hasn't reached this executor through the relay yet`, retryable: true });
          // The control plane never saw the content: what it queued must be this request, by its hash and its checked
          // fields. `force` says only whether to build, and environments that share a build may differ in it (GH-108).
          const checkable = (r: BuildRequest) => canonicalJson({ ...contentFree(r), force: undefined });
          if (requestHash(request) !== p.requestHash || (p.checked && checkable(request) !== checkable(p.checked))) {
            throw new StepError({ code: "policy", message: `build ${p.buildId}'s request doesn't match what the control plane checked`, retryable: false });
          }
          p = { ...p, request };
        }
        // A build can print what it mounts, so its events and result are redacted of its project's values; a tenant's
        // project is known here by its organization and name, as its secrets are stored (design §14.5).
        for (const v of await this.secretValuesOf(secretsKey(job.tenant, p.request.project))) secretValues.add(v);
        if ("push" in p.request.output) this.deps.pushGuard?.(job.tenant, p.request.output.push.repo);
        const builder = this.builderFor(p.region, job.tenant, p.builderParams);
        const result = await imageBuild(builder, p, ctx);
        clearInterval(timer);
        ctx.log({ level: "info", msg: "image_build done" });
        await this.deps.source.report({
          jobId: job.id, agentId: this.deps.agentId, status: "succeeded", events: events.splice(0).map((e) => ({ ...e, msg: redact(e.msg, secretValues) })), result: redactValue(result, secretValues) as typeof result, observed,
        });
        return;
      }
      if (!runtime) throw new StepError({ code: "policy", message: `runtime ${(job.payload as { runtime: string }).runtime} is not available`, retryable: false });
      const step = STEPS[job.kind as EnvJobKind];
      if (!step) throw new StepError({ code: "internal", message: `no step for ${job.kind}`, retryable: false });
      if (job.kind === "verify") await this.checkServed(job);
      const merge = (p: ObservedPatch) => mergePatch(observed, p);
      // Any step may print a secret, so every env job redacts each of its project's, not only the step that stages them.
      for (const v of await this.secretValuesOf((job.payload as { project?: string }).project)) secretValues.add(v);
      // The payload names only the record's metadata; the step works from what the executor derives from it.
      const input = this.deps.inputs ? await this.deps.inputs.of(job.kind as EnvJobKind, job.envId!, job.generation, job.payload as never) : job.payload;
      const handle = (input as { handle?: RuntimeHandle | null }).handle;
      if (STARTING_STEPS.has(job.kind) && runtime.caps.selfExpiry && handle) {
        const keep = () => void keepAhead(runtime, handle, clock.now()).catch((e: Error) => ctx.log({ level: "warn", msg: `checking the host's self-stop timer failed: ${e.message}` }));
        keep();
        rearm = setInterval(keep, this.deps.rearmMs ?? 5 * 60_000);
      }
      const result = await step({ job: { ...job, payload: input } as unknown as Job<EnvJobKind>, runtime, ctx, deps: this.deps, observe: merge, secretValues });
      // The control plane learns a generation's routes, lifecycle and names from its sync, never the spec itself.
      if (job.kind === "sync") observed.summary = summarize((input as StepPayloads["sync"]).compiled);
      this.followPublic(job, input);
      clearInterval(timer);
      clearInterval(rearm);
      ctx.log({ level: "info", msg: `${job.kind} done` });
      this.remember(job, observed);
      await this.deps.source.report({
        jobId: job.id, agentId: this.deps.agentId, status: "succeeded",
        events: events.splice(0).map((e) => ({ ...e, msg: redact(e.msg, secretValues) })), observed, result,
      });
    } catch (err) {
      clearInterval(timer);
      clearInterval(rearm);
      const error = toJobError(abort.signal.aborted ? abort.signal.reason ?? err : err, secretValues);
      ctx.log({ level: "error", msg: `${job.kind} failed: ${error.message}` });
      await this.deps.source.report({
        jobId: job.id, agentId: this.deps.agentId, status: "failed",
        events: events.splice(0).map((e) => ({ ...e, msg: redact(e.msg, secretValues) })), observed, error,
      });
    }
  }

  private builderFor(region: string, tenant?: string, asked?: JobPayloads["image_build"]["builderParams"]): LocalImageBuilder | VmImageBuilder {
    if (region !== "local") {
      const vm = this.deps.builders?.(region, tenant, asked);
      if (!vm) throw new StepError({ code: "policy", message: `no builder for region ${region}: the operator profile has no builders.${region}`, retryable: false, needsHuman: "write to the service's support with this message" });
      return vm;
    }
    if (!this.deps.images) throw new StepError({ code: "policy", message: "this executor has no local builder", retryable: false });
    return this.deps.images;
  }

  // ---- ImageRpc (I5) ---------------------------------------------------------

  /**
   * The image calls for one organization's builds, on an executor that serves several: each reaches that
   * organization's builder records only, so a build id from another organization finds nothing.
   */
  imagesFor(tenant: string | undefined): ImageRpc {
    const of = (region: string) => this.builderFor(region, tenant);
    return {
      buildContent: (buildId, region = "local") => of(region).content(buildId),
      buildLog: (buildId, req, region = "local") => of(region).log(buildId, req),
      builderStop: async (region) => (region === "local" ? false : (of(region) as VmImageBuilder).stop()),
      imageCheck: (region, images, readFiles) => of(region).check(images, readFiles),
      builderStatus: (region, counts) => of(region).status(counts),
      builderServiceStop: (region, project, name) => {
        const b = of(region);
        return "stopService" in b ? b.stopService(project, name) : b.services.stop(project, name);
      },
    };
  }

  private readonly ownImages = this.imagesFor(undefined);
  buildContent: ImageRpc["buildContent"] = (...a) => this.ownImages.buildContent(...a);
  buildLog: ImageRpc["buildLog"] = (...a) => this.ownImages.buildLog(...a);
  builderStop: ImageRpc["builderStop"] = (...a) => this.ownImages.builderStop(...a);
  imageCheck: ImageRpc["imageCheck"] = (...a) => this.ownImages.imageCheck(...a);
  builderStatus: ImageRpc["builderStatus"] = (...a) => this.ownImages.builderStatus(...a);
  builderServiceStop: ImageRpc["builderServiceStop"] = (...a) => this.ownImages.builderServiceStop(...a);

  // ---- the executor's index (design §5.5) -------------------------------------

  /** Each env's record metadata at the generation it serves, from the jobs this executor ran. */
  private readonly index = new Map<string, RpcTarget>();

  /** A finished env job updates the index: its payload's metadata, the host it observed, and a seed's generation as served. */
  private remember(job: Job, observed: ObservedPatch): void {
    const p = job.payload as Partial<RpcTarget>;
    if (!job.envId || !p.envKey || !p.runtime) return;
    const prev = this.index.get(job.envId);
    const generation = job.kind === "seed" ? job.generation : prev?.generation;
    if (generation === undefined) return;
    const handle = observed.handle !== undefined ? observed.handle : p.handle ?? null;
    this.index.set(job.envId, { ...(prev ?? {}), ...(p as RpcTarget), handle, generation });
  }

  /** Where a live call acts: the index, else the control plane's directory, else what the caller sent. */
  private async targetOf(envId: string, t: RpcTarget): Promise<RpcTarget> {
    const known = this.index.get(envId);
    if (known) return known;
    const [d] = this.deps.directory ? await this.deps.directory.describe([envId]) : [];
    return d?.target ?? t;
  }

  /** A verify job runs only on the generation the env serves (design §5.11): the control plane checked it when it queued the job. */
  private async checkServed(job: Job): Promise<void> {
    const known = this.index.get(job.envId!)?.generation;
    const served = known ?? (this.deps.directory ? (await this.deps.directory.describe([job.envId!]))[0]?.servedGeneration : undefined);
    if (served !== undefined && served !== job.generation) {
      throw new StepError({ code: "policy", message: `behind: the env serves generation ${served}, not ${job.generation}; run env_up, then verify_run again`, retryable: false });
    }
  }

  // ---- AgentRpc (I5) ---------------------------------------------------------

  private target(t: RpcTarget): { rt: Runtime; h: RuntimeHandle } {
    const rt = this.deps.runtimes[t.runtime];
    if (!rt) throw new Error(`runtime ${t.runtime} is not available`);
    if (!t.handle) throw new Error("the env has no host yet");
    return { rt, h: t.handle };
  }

  async exec(envId: string, t: RpcTarget, req: ExecRequest): Promise<ExecResult> {
    t = await this.targetOf(envId, t);
    const { rt, h } = this.target(t);
    return rt.exec(h, await this.compiledOf(envId, t), req);
  }

  async *logs(envId: string, t: RpcTarget, req: LogsRequest): AsyncIterable<LogLine> {
    t = await this.targetOf(envId, t);
    const { rt, h } = this.target(t);
    yield* rt.logs(h, await this.compiledOf(envId, t), req);
  }

  async scenarios(envId: string, t: RpcTarget): Promise<ScenarioListing[]> {
    t = await this.targetOf(envId, t);
    const compiled = await this.compiledOf(envId, t);
    if (!compiled) throw new StepError({ code: "internal", message: "the env has no compile yet", retryable: true });
    const project = this.deps.inputs?.project(t.project);
    const root = this.deps.compiler?.worktreeOf(t.envKey) || project?.repo || "";
    const out: ScenarioListing[] = [];
    for (const [name, sc] of Object.entries(compiled.verify.scenarios)) {
      let approval: ScenarioListing["approval"] = "not-a-gate";
      if (sc.gate) {
        const pinned = project?.gates?.[name]?.specSha256;
        approval = !pinned ? "unapproved" : pinned === (await scenarioHash(this.deps.inputs!.specFs, root, sc)) ? "approved" : "changed";
      }
      out.push({ name, runner: sc.runner, gate: !!sc.gate, approval });
    }
    return out;
  }

  async forward(envId: string, t: RpcTarget, route: string): Promise<Upstream> {
    t = await this.targetOf(envId, t);
    const c = await this.compiledOf(envId, t);
    const r = c?.routes.find((x) => x.name === route);
    if (!c || !r) throw new StepError({ code: "policy", message: `the env has no route ${route}`, retryable: false });
    if (r.kind !== "tcp") throw new StepError({ code: "policy", message: `route ${route} is http: open ${c.urls[route] ?? "its URL"} instead`, retryable: false });
    const { rt, h } = this.target(t);
    if (!rt.forwardService) throw new StepError({ code: "policy", message: `runtime ${t.runtime} can't forward a route`, retryable: false });
    return rt.forwardService(h, c, r.service, r.port);
  }

  async sqlDefaults(envId: string, t: RpcTarget): Promise<{ service?: string; db?: string }> {
    t = await this.targetOf(envId, t);
    const c = await this.compiledOf(envId, t);
    const pg = Object.values(c?.data ?? {}).find((d) => d.provider === "pg-template");
    const service = c?.verify.dbDiff?.service ?? pg?.server;
    const db = c?.verify.dbDiff?.database ?? t.dataOutputs?.[pg?.name ?? ""]?.db;
    return { ...(service ? { service } : {}), ...(db ? { db } : {}) };
  }

  /** The values of a project's secrets and its build key, from the operator profile's refs. */
  /** A project's resolved secret values, which every log, event and audit record is redacted of. */
  secretValues(project: string | undefined): Promise<string[]> {
    return this.secretValuesOf(project);
  }

  private async secretValuesOf(project: string | undefined): Promise<string[]> {
    const p = project ? this.deps.inputs?.project(project) : undefined;
    if (!p) return [];
    const refs = [...Object.values(p.secrets), ...(p.buildSshKey ? [p.buildSshKey] : [])];
    const values = await Promise.all(refs.map((r) => this.deps.secrets(r).catch(() => null)));
    return values.filter((v): v is string => !!v);
  }

  /** The env's compile for the generation it serves, which gives exec and logs its compose args; null before its first sync. */
  private async compiledOf(envId: string, t: RpcTarget): Promise<CompiledEnv | null> {
    if (!this.deps.compiler || !t.source) return null;
    return (await this.deps.compiler.get(envId, t.generation, t).catch(() => null))?.compiled ?? null;
  }

  /**
   * Keeps an env's public names in step with its life (design §9.5): a sync registers the names its compile gave
   * the public routes, or removes them when it gave none; sleep and wake mark them; destroy removes them.
   */
  private followPublic(job: Job, input: unknown): void {
    const x = this.deps.publicExposer;
    const envId = job.envId;
    if (!x || !envId) return;
    if (job.kind === "sync") {
      const compiled = (input as StepPayloads["sync"]).compiled;
      const names = compiled.routes.filter((r) => r.publicHostname).map((r) => ({ route: r.name, hostname: r.publicHostname! }));
      if (!names.length) return x.unregister(envId);
      const target = { ...(job.payload as JobPayloads["sync"]), generation: job.generation };
      this.publicWake.set(envId, compiled.lifecycle.wakeOnRequest);
      x.register(envId, names, () => this.upstream(envId, target));
    } else if (job.kind === "sleep") x.setSleeping(envId, true, this.publicWake.get(envId) ?? false);
    else if (job.kind === "wake") x.setSleeping(envId, false, false);
    else if (job.kind === "destroy") {
      x.unregister(envId);
      this.publicWake.delete(envId);
    }
  }

  async upstream(envId: string, t: RpcTarget): Promise<Upstream> {
    t = await this.targetOf(envId, t);
    const { rt, h } = this.target(t);
    return rt.upstream(h);
  }
}

function mergePatch(into: ObservedPatch, p: ObservedPatch): void {
  for (const [k, v] of Object.entries(p)) {
    if (k === "images" || k === "data") (into as Record<string, unknown>)[k] = { ...((into as Record<string, unknown>)[k] as object), ...(v as object) };
    else if (k === "resources") into.resources = [...(into.resources ?? []), ...(v as NonNullable<ObservedPatch["resources"]>)];
    else (into as Record<string, unknown>)[k] = v;
  }
}

function toJobError(err: unknown, secrets: Set<string>): JobError {
  if (err instanceof StepError) return { ...err.error, message: redact(err.error.message, secrets) };
  if (err instanceof NeedsHuman) return { code: "credentials", message: err.message, retryable: false, needsHuman: err.message };
  const msg = err instanceof Error ? err.message : String(err);
  return { code: "internal", message: redact(msg, secrets), retryable: false };
}
