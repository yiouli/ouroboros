/**
 * The control plane's store (design §4.3, §8.6): its records and the asynchronous interface the controller reads
 * and writes them through. store-sqlite.ts implements it in process self-hosted; the hosted mode's Postgres store
 * implements it over the network. test/store-contract.ts holds every implementation to the same behavior.
 */
import type { Job, JobError, JobEvent, JobKind, JobSpec } from "../protocol/jobs.js";
import type { BuilderHandle, BuildOutcome, BuildRequest, BuildState, Reason } from "../protocol/images.js";
import type { ControlEvent, ControlEventData, LockTurn } from "../protocol/control.js";
import type { TokenScope } from "../protocol/tokens.js";
import type { CompiledSummary, HostSize, ObservedPatch, Phase, RuntimeHandle, SourceFingerprint } from "../protocol/types.js";

/** What the control plane wants an env to be. Stored as envs.desired_json. */
export interface Desired {
  /** The worktree fingerprint for the current generation. */
  source: SourceFingerprint | null;
  /** The spec digest env_up saw, which with the tree id tells a changed generation from an unchanged one. */
  specDigest: string | null;
  /** Services `env_rebuild` asked to force-build in this generation. */
  forceBuild: string[];
  /** The services env_up asked for; absent runs them all (GH-1149). */
  services?: string[];
  /** Set by env_down; cleared never (destroy is terminal). */
  destroy: boolean;
  /** Set by env_sleep, cleared by env_up. */
  sleep: boolean;
  /** Operator-config facts the executor needs (runtime params, credentials). */
  host: { params: Record<string, unknown>; size?: HostSize };
}

/** Facts reported by the executor. Stored as envs.observed_json. */
export interface Observed {
  host?: ObservedPatch["host"];
  syncedTreeId?: string;
  /** Tree and generation actually serving, set when the env becomes ready. */
  servedTreeId?: string;
  boot?: ObservedPatch["boot"];
  images?: ObservedPatch["images"];
  services?: ObservedPatch["services"];
  data?: ObservedPatch["data"];
  seededGeneration?: number;
  /** The last pixie:expires a reap scan wrote, and whether the latest renewal failed (design §12.5). */
  hold?: { until: number; renewing: boolean };
  /** The latest sync's CompiledSummary: all the control plane keeps of a compile (design §5.3). */
  summary?: CompiledSummary;
}

export interface EnvRow {
  id: string;
  slug: string;
  /** sha256(project, machine id, worktree, name) (design §8.1). */
  env_key: string;
  project_id: string;
  project: string;
  name: string | null;
  worktree: string | null;
  branch: string | null;
  owner: string;
  principal: string;
  runtime: string;
  phase: Phase;
  generation: number;
  served_generation: number;
  desired: Desired;
  observed: Observed;
  handle: RuntimeHandle | null;
  failed_step: JobKind | null;
  last_error: JobError | null;
  keep: boolean;
  created_at: number;
  updated_at: number;
  last_activity_at: number;
  idle_deadline: number | null;
  hard_deadline: number | null;
  /** env_up's hold; null for the 2-hour default (design §12.5). */
  hold_ms: number | null;
  /** The token of the env's public names, kept once drawn, and its provider while it has public access, else null (design §9.5). */
  public_token: string | null;
  public_provider: string | null;
}

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobRow {
  id: string;
  subject_kind: "env" | "image";
  subject_id: string;
  /** Null for image_build, whose subject is a build. */
  env_id: string | null;
  kind: JobKind;
  generation: number;
  state: JobState;
  payload: unknown;
  result: unknown;
  error: JobError | null;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  not_before: number | null;
  cancel_requested: boolean;
  idempotency_key: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

/** One image build (design §8.6). `request` holds the request's content, which never leaves this machine. */
export interface BuildRow {
  id: string;
  key: string;
  request_hash: string;
  project: string;
  principal: string;
  state: BuildState;
  outcome: BuildOutcome | null;
  reason: Reason | null;
  detail: string | null;
  /** The runner the step looks for when it reattaches. */
  unit: string | null;
  builder_region: string;
  repo: string | null;
  tag: string | null;
  manifest_digest: string | null;
  config_digest: string | null;
  files: Record<string, string | null> | null;
  services: Record<string, { report: string | null }> | null;
  attempt: number;
  /** Principals and environments waiting on the build. */
  waiters: string[];
  deadline_s: number;
  memory_gb: number | null;
  request: BuildRequest | null;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
}

export type NewBuildRow = Pick<BuildRow, "id" | "key" | "request_hash" | "project" | "principal" | "builder_region" | "repo" | "tag" | "deadline_s" | "memory_gb" | "request" | "queued_at" | "waiters">
  & Partial<Pick<BuildRow, "state" | "outcome" | "reason" | "detail" | "manifest_digest" | "config_digest" | "ended_at">>;

/** A region's builder VM (design §8.6): lets envd find it and its data volume again after a restart. */
export interface BuilderRow {
  machine_id: string;
  region: string;
  instance_id: string;
  volume_id: string;
  az: string;
  handle: BuilderHandle;
  /** When envd last heard back from a job on it; feeds the builder's own no-contact stop. */
  last_contact: number | null;
}

export interface TokenRow { id: string; principal: string; scope: TokenScope; created_at: number; expires_at: number | null; revoked_at: number | null }
export interface AuditRow { id: number; at: number; actor: string; action: string; env_id: string | null; detail: unknown }
export interface UsageRow { id: number; env_id: string; project: string; runtime: string; phase: Phase; unit: unknown; started_at: number; ended_at: number | null }

export type NewEnvRow = {
  id: string; slug: string; envKey: string; projectId: string; name: string | null; worktree: string | null; branch: string | null;
  owner: string; principal: string; runtime: string; desired: Desired; now: number; idleDeadline: number | null; hardDeadline: number | null;
  holdMs?: number | null;
};

/** Each check's verdict, and whether it is a gate: all the control plane keeps of a verify run's result (design §5.11). */
export type Verdicts = Record<string, { verdict: string; gate: boolean | "unapproved" }>;

/** One verify run (design §8.6 verify_runs): its id, the generation and tree it ran on, and the verdicts. */
export interface VerifyRunRow { runId: string; envId: string; generation: number; treeId: string; verdicts: Verdicts; startedAt: number; finishedAt: number }

export type LastVerifyRun = Omit<VerifyRunRow, "envId">;

type Route = { name: string; hostname: string; kind: string };
type Resource = NonNullable<ObservedPatch["resources"]>[number];

/** Every operation resolves asynchronously, so a store across the network can implement it (design §8.6). */
export interface Store {
  /** Runs `fn` in one transaction, with `s` the store inside it; a nested call joins the outer one. */
  tx<T>(fn: (s: Store) => Promise<T>): Promise<T>;
  // projects and envs
  upsertProject(name: string, p: { repo?: string; specPath?: string; configDigest?: string }, now: number): Promise<string>;
  insertEnv(e: NewEnvRow): Promise<void>;
  getEnv(idOrSlug: string): Promise<EnvRow | undefined>;
  findEnvByKey(projectId: string, envKey: string): Promise<EnvRow | undefined>;
  listEnvs(opts?: { includeDestroyed?: boolean }): Promise<EnvRow[]>;
  updateEnv(id: string, patch: Partial<Omit<EnvRow, "id" | "project">>, now: number): Promise<void>;
  countHoldingEnvs(except: string, runtimes?: string[]): Promise<number>;
  // jobs (I4)
  /** Null when another mutating job is queued or running for the env, or the idempotency key is taken. */
  enqueue<K extends JobKind>(spec: JobSpec<K>, opts: { maxAttempts: number; notBefore?: number; now: number }): Promise<string | null>;
  getJob(id: string): Promise<JobRow | undefined>;
  activeJob(envId: string): Promise<JobRow | undefined>;
  jobsFor(envId: string, states: JobState[]): Promise<JobRow[]>;
  lastFinishedJob(envId: string): Promise<JobRow | undefined>;
  runningSlotJobs(): Promise<number>;
  runningCount(kind: JobKind): Promise<number>;
  /** Queued jobs whose not_before has passed, oldest first. */
  claimable(now: number, limit: number): Promise<JobRow[]>;
  /** Keeps a queued job back until `until`. */
  holdJob(jobId: string, until: number): Promise<void>;
  /** Leases a job that is still queued; null when another claimer took it first. */
  leaseJob(jobId: string, agentId: string, now: number, leaseMs: number): Promise<Job | null>;
  extendLease(jobId: string, agentId: string, until: number): Promise<boolean>;
  finishJob(jobId: string, state: "succeeded" | "failed" | "cancelled", now: number, result?: unknown, error?: JobError): Promise<void>;
  requeue(jobId: string, notBefore: number | null, error?: JobError): Promise<void>;
  requestCancel(jobId: string): Promise<void>;
  expiredLeases(now: number): Promise<JobRow[]>;
  setJobResult(jobId: string, result: unknown): Promise<void>;
  addJobEvents(jobId: string, events: JobEvent[]): Promise<void>;
  recentEnvEvents(envId: string, limit?: number): Promise<JobEvent[]>;
  jobEvents(jobId: string, limit?: number): Promise<JobEvent[]>;
  // I12 events: the id the store gives each one is its cursor
  appendEvent(e: ControlEventData, at: number): Promise<string>;
  /** Up to `limit` events after `cursor`, oldest first; every event when `cursor` is unset. */
  eventsSince(cursor: string | undefined, limit: number): Promise<ControlEvent[]>;
  // what the executor observed
  recordBoot(envId: string, b: NonNullable<ObservedPatch["boot"]>): Promise<void>;
  recordImages(envId: string, images: NonNullable<ObservedPatch["images"]>, now: number): Promise<void>;
  setRoutes(envId: string, routes: Route[]): Promise<void>;
  routes(envId?: string): Promise<(Route & { env_id: string })[]>;
  recordResources(envId: string | null, rs: Resource[], now: number): Promise<void>;
  resourceFirstSeen(provider: string, kind: string, externalId: string): Promise<number | undefined>;
  liveResources(): Promise<{ env_id: string | null; provider: string; kind: string; external_id: string }[]>;
  // image builds (I7) and builders
  insertOrJoinBuild(b: NewBuildRow): Promise<{ row: BuildRow; joined: boolean; mismatch: boolean }>;
  getBuild(id: string): Promise<BuildRow | undefined>;
  updateBuild(id: string, patch: Partial<Omit<BuildRow, "id">>): Promise<void>;
  listBuilds(filter?: { project?: string; state?: BuildState; sinceMs?: number }): Promise<BuildRow[]>;
  builtTag(project: string, repo: string, tag: string): Promise<BuildRow | undefined>;
  buildJob(buildId: string): Promise<JobRow | undefined>;
  putBuilder(machineId: string, h: BuilderHandle, now: number): Promise<void>;
  touchBuilder(machineId: string, region: string, now: number): Promise<void>;
  getBuilder(machineId: string, region: string): Promise<BuilderRow | undefined>;
  listBuilders(machineId?: string): Promise<BuilderRow[]>;
  // tokens, verify runs, usage and audit
  insertToken(hash: string, scope: TokenScope, now: number, expiresAt: number | null): Promise<string>;
  tokenByHash(hash: string): Promise<TokenRow | undefined>;
  revokeTokenByHash(hash: string, now: number): Promise<void>;
  revokeTokens(principal: string, now: number): Promise<void>;
  recordVerifyRun(r: VerifyRunRow): Promise<void>;
  countPassingVerifyRuns(since: number): Promise<number>;
  lastVerifyRun(envId: string): Promise<LastVerifyRun | null>;
  getVerifyRun(runId: string): Promise<VerifyRunRow | null>;
  usageTransition(env: { id: string; project: string; runtime: string }, phase: Phase | null, now: number, unit?: unknown): Promise<void>;
  usageSince(since: number): Promise<UsageRow[]>;
  addAudit(a: { at: number; actor: string; action: string; envId?: string | null; detail?: unknown }): Promise<void>;
  audit(opts?: { limit?: number; envId?: string }): Promise<AuditRow[]>;
  pruneAudit(before: number): Promise<void>;
  // pixie-env lock: one transaction drops asks not renewed within ttlMs, adds or renews this one, and grants the turn
  askLock(project: string, name: string, holder: string, machine: string, now: number, ttlMs: number): Promise<LockTurn>;
  releaseLock(project: string, name: string, holder: string): Promise<void>;
}

/** The same operations answered at once, as an in-process store such as SQLite's implements them. */
export type Synced<S> = { [K in Exclude<keyof S, "tx">]: S[K] extends (...a: infer A) => Promise<infer R> ? (...a: A) => R : never };
