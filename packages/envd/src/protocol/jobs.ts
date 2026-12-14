/**
 * I4 Jobs (design §5.4): the only way the control plane gets work done. Self-hosted, an in-process queue on
 * the SQLite jobs table; hosted, an HTTPS long-poll the account executor opens. Live operations (I5) are in live.ts.
 */
import type { ImagePin } from "@pixie/env-spec";
import type { BuilderHandle, BuilderStatus, BuildOutput, BuildRecord, BuildRequest, ReadFile, ResolvedImage } from "./images.js";
import type {
  HostSpec, ObservedPatch, RuntimeHandle,
} from "./types.js";

export type JobKind =
  | "provision" | "sync" | "build" | "start" | "seed" | "sleep" | "wake"
  | "destroy" | "extend" | "reset_data" | "verify" | "reap_scan" | "image_build";

export const JOB_KINDS: readonly JobKind[] = [
  "provision", "sync", "build", "start", "seed", "sleep", "wake", "destroy", "extend", "reset_data", "verify", "reap_scan", "image_build",
];

/** The kinds whose subject is an environment. */
export type EnvJobKind = Exclude<JobKind, "image_build">;

/** Secret refs (`env:X`, `keychain:x`, `file:p`), never values. The executor resolves them. */
export type SecretRefs = Record<string, string>;

/**
 * What every environment job names: the record's metadata the executor needs to find, compile and reach the env
 * (design §5.4). Ids, tree ids and settings only, never source, specs or secret values.
 */
export interface EnvPayload {
  runtime: string;
  handle: RuntimeHandle | null;
  project: string;
  /** sha256(project, machine id, worktree, name): the executor's SourceStore finds the env's source by it. */
  envKey: string;
  slug: string;
  /** The tree the record's current generation serves, which the executor compiles from. */
  source: { treeId: string; headSha: string; dirty: boolean } | null;
  /** The developer machine's gateway, which fixes the env's URLs (design §7.3). */
  gateway: { port: number; domain: string };
  /** The data providers' outputs the record holds, which a compile turns into URL tokens (I8 → I3). */
  dataOutputs?: Record<string, Record<string, string>>;
  /** Public routes' token and domain while public access is on (design §9.5): the compile writes the addresses from it. */
  public?: { token: string; domain: string };
  /** The services the env's last env_up asked for, which the compile narrows the spec to (GH-1149). */
  select?: string[];
}

export interface JobPayloads {
  provision: EnvPayload & { host: HostSpec };
  sync: EnvPayload;
  build: EnvPayload & {
    force: string[];
    /** `local`, or the AWS region whose builder VM builds the images and whose registry holds them. */
    builder: { region: string };
    /** The tag each service ran before, which tells a changed digest from a first build. */
    previous: Record<string, string>;
  };
  /** `pins` holds each built service's image, from the build step, which start writes into the overlay. */
  start: EnvPayload & { services?: string[]; warm: boolean; pins?: Record<string, ImagePin> };
  seed: EnvPayload & { bootStartedAt: number | null };
  sleep: EnvPayload;
  /** `restore`, for an env the account sweeper removed: the VM to launch from its snapshot (design §12.5, Restore). */
  wake: EnvPayload & { expiryUntil: number; restore?: HostSpec };
  destroy: EnvPayload;
  extend: EnvPayload & { until: number };
  reset_data: EnvPayload;
  /** `checks`: scenario names, or every gate scenario of the spec. The executor hashes each against the profile's approvals. */
  verify: EnvPayload & {
    runId: string;
    checks: string[] | "gates";
    fingerprint: { headSha: string; treeId: string; dirty: boolean; images: Record<string, string>; data: Record<string, { provider: string; templateVersion: string }> };
  };
  reap_scan: {
    runtime: string;
    project: string;
    machineId: string;
    /** `tenant`, set by an executor that serves several organizations, limits the scan to that organization's resources. */
    scope: { region: string; tenant?: string };
    /** Set on the follow-up job that carries out a plan; absent on a scan. */
    actions?: { stop: string[]; terminate: string[] };
    /** Set on a scan that only renews the builder's hold, for a builder region no project's scan covers. */
    renewOnly?: boolean;
    /**
     * Delete what the scope's organization keeps on this executor besides its instances: its projects' secrets,
     * registry repositories and source. A control plane sends it once an account that is being deleted has no
     * environment left (docs/hosted-envd-service). The answer is `{ purged }`, with a count of each.
     */
    purge?: boolean;
    /**
     * How long each live environment and the builder are still held, in ms. The executor adds them to AWS's
     * time and writes the sums as their pixie:expires tags, and each hold's length as pixie:hold (design §12.5).
     * `builderVolumeId` is the data volume the builders row names; other builder volumes are orphans and aren't renewed.
     */
    holds?: {
      envs: { envId: string; remainingMs: number; holdMs?: number }[];
      builderRemainingMs?: number;
      builderHoldMs?: number;
      builderVolumeId?: string;
    };
  };
  /**
   * One image build (design §5.7). Self-hosted the request travels whole. `builder` is the region's
   * builder VM as the store last recorded it; the executor finds it by its tags when it is absent.
   */
  image_build: {
    buildId: string; requestHash: string; region: string;
    /** Self-hosted, the whole request. Hosted, null: the executor holds it by its hash, from the relay (design §13.1). */
    request: BuildRequest;
    /** Hosted: the content-free request the control plane checked, which the executor matches its own copy against. */
    checked?: BuildRequest;
    secrets: SecretRefs; sshKeys: SecretRefs; builder?: BuilderHandle | null;
    /** The builder the job's organization may have, which an executor that serves several holds to its profile's list. */
    /** data_gb and keep_data sized a builder kept between builds; each build's VM ignores them and takes root_gb (GH-983). */
    builderParams?: { instance_type?: string; root_gb?: number; data_gb?: number; keep_data?: boolean; keep_hours?: number; parallel_builds?: number };
  };
}

/** The pixie:expires a reap scan's renewal wrote, from AWS's own clock (design §12.5). */
export interface HoldRenewal { envs: { envId: string; until: number }[]; builderUntil?: number }

export interface JobSpec<K extends JobKind = JobKind> {
  kind: K;
  /** What the job acts on: an environment, or an image build. */
  subject: { kind: "env" | "image"; id: string };
  /** subject.id for environment jobs, null for image_build. */
  envId: K extends "image_build" ? null : string;
  /** Generation this job serves. Results for an older generation are recorded but never advance the phase. */
  generation: number;
  /** Everything the executor needs. The executor never reads the control database. */
  payload: JobPayloads[K];
  /** `${subject.id}:${kind}:${generation}`. For image_build, generation is the build's attempt. */
  idempotencyKey: string;
}

export interface Job<K extends JobKind = JobKind> extends JobSpec<K> {
  id: string;
  attempt: number;
  leaseExpiresAt: number;
  /**
   * The organization the job is for, when the executor that claimed it serves several. Such an executor names it
   * again on the I4 calls it makes for the job; an executor that serves one organization never sees it.
   */
  tenant?: string;
}

export interface JobEvent { at: number; level: "info" | "warn" | "error"; msg: string; data?: Record<string, unknown> }

export type JobErrorCode = "capacity" | "credentials" | "policy" | "timeout" | "boot_failed" | "build_failed" | "image_gone" | "host_lost" | "source_missing" | "internal";

export interface JobError {
  code: JobErrorCode;
  message: string;
  retryable: boolean;
  /** Set when only a person can fix it, e.g. "run: aws sso login --profile X". Shown to agents verbatim. */
  needsHuman?: string;
}

export interface JobReport {
  jobId: string;
  agentId: string;
  status: "progress" | "succeeded" | "failed";
  events?: JobEvent[];
  observed?: ObservedPatch;
  result?: unknown;
  error?: JobError;
}

/** Executor side of I4. */
export interface JobSource {
  claim(agentId: string, caps: AgentCaps, waitMs: number): Promise<Job | null>;
  /** Doubles as a heartbeat that extends the lease. `cancel: true` asks the executor to stop at its next checkpoint. */
  report(r: JobReport): Promise<{ cancel: boolean }>;
}

/**
 * The I4 protocol version this release speaks (design §13.1). The hosted control plane is upgraded centrally and serves
 * executors one version behind its own, so every hosted I4 message carries the executor's version.
 */
export const I4_PROTOCOL = 3;

/** `protocol`: the executor's I4_PROTOCOL; in process it is always this release's. */
export interface AgentCaps { runtimes: string[]; maxParallel: number; protocol?: number }

/** I5's image API calls (design §5.5): what only the executor, which reaches the builder, can answer. */
export interface ImageRpc {
  /** A build's content fields, which the control plane's record omits (section 8.6). `region` names its builder. */
  buildContent(buildId: string, region?: string): Promise<Partial<BuildRecord>>;
  buildLog(buildId: string, req: { fromByte?: number; maxBytes?: number; gzip?: boolean }, region?: string): Promise<{ data: string; nextByte: number; done: boolean }>;
  /** Whether each recorded output still holds its digest, and files read back from it. */
  imageCheck(region: string, images: { output: BuildOutput; manifestDigest: string; requestHash: string }[], readFiles?: ReadFile[]):
    Promise<{ present: boolean; files?: Record<string, string | null> }[]>;
  builderStatus(region: string, counts: { running: number; queued: number }): Promise<BuilderStatus>;
  builderServiceStop(region: string, project: string, name: string): Promise<boolean>;
  /** Stops the region's builder VM at once. The local builder has none to stop. */
  builderStop(region: string): Promise<boolean>;
}

/**
 * Executor side of I4, for an environment's build step (design §5.4): the image_builds records image.resolve,
 * image.build and image.wait use (I7), with the environment recorded as a waiter. Self-hosted, in-process
 * calls into the control plane.
 */
export interface ImageRecords {
  resolve(envId: string, images: { repo: string; tag: string }[]): Promise<ResolvedImage[]>;
  /** Joins a live build of the same tag, whatever its request hash: a tag is the digest of the service's inputs. */
  request(envId: string, generation: number, req: BuildRequest): Promise<BuildRecord>;
  wait(buildId: string, timeoutSeconds: number): Promise<BuildRecord>;
  /** Called by the destroy step (env_down): drops the env as a waiter, of one build or of all; the last waiter's release cancels it. */
  release(envId: string, buildId?: string): Promise<void>;
}

export type { AgentRpc, RpcTarget } from "./live.js";

/** A thrown JobError, so steps can fail with a code. */
export class StepError extends Error {
  constructor(readonly error: JobError) {
    super(error.message);
    this.name = "StepError";
  }
}

export function jobError(code: JobErrorCode, message: string, opts: { retryable?: boolean; needsHuman?: string } = {}): StepError {
  const e: JobError = { code, message, retryable: opts.retryable ?? (code === "capacity" || code === "host_lost" || code === "timeout") };
  if (opts.needsHuman) e.needsHuman = opts.needsHuman;
  return new StepError(e);
}

export function idempotencyKey(envId: string, kind: JobKind, generation: number): string {
  return `${envId}:${kind}:${generation}`;
}
