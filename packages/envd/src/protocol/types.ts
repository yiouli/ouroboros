/** Types shared across the control-plane/executor seam and the IPC surface. Exported as @pixie/envd/protocol. */
import type { Claims, CompiledEnv, CompiledSummary, ImagePin, RuntimeKind } from "@pixie/env-spec";
import type { BuilderHandle } from "./images.js";

export type Phase =
  | "requested" | "provisioning" | "syncing" | "building" | "starting" | "seeding" | "ready"
  | "sleeping" | "waking" | "destroying" | "destroyed" | "failed";

export const LIVE_PHASES: readonly Phase[] = ["requested", "provisioning", "syncing", "building", "starting", "seeding", "ready", "waking"];

/** Stored as JSON in envs.handle. Runtime-specific fields ride along. */
export interface RuntimeHandle { kind: string; id: string; [k: string]: unknown }

export interface HostObservation {
  state: "pending" | "running" | "stopping" | "stopped" | "terminated" | "missing";
  bootstrapped: boolean;
  /** null means no expiry timer is set: the executor refuses to build or start. */
  expiryArmedUntil: number | null;
}

export interface ServiceObservation {
  name: string;
  state: "running" | "exited" | "restarting" | "created";
  health?: "healthy" | "unhealthy" | "starting";
  exitCode?: number;
  startedAt?: number;
  image: string;
}

export interface DataState { provider: string; templateVersion: string; seededAt: number; outputs: Record<string, string> }

/** Runtime facts an executor reports. The control plane merges them into envs.observed. */
/**
 * The most memory and disk a VM used while it ran, in GB, and whether the kernel killed a process for memory: what a
 * hosted service compares a claim with (docs/hosted-envd-service/fit-size.md).
 */
export interface Peak { memoryGb: number; diskGb: number; oom: boolean }

export interface ObservedPatch {
  handle?: RuntimeHandle | null;
  host?: HostObservation;
  /** Tree id present on the host (after sync). */
  syncedTreeId?: string;
  boot?: { bootId: string; generation: number; exitCode: number; startedAt: number; finishedAt: number };
  /**
   * Per built service: its digest-tagged ref and the digest, and from the build step the pinned image, how the
   * host gets it, why the plan built it or not, and the build that made it (design §5.7).
   */
  images?: Record<string, { imageRef: string; imageId: string; image?: string; pull?: "missing" | "never"; reason?: string; buildId?: string }>;
  services?: ServiceObservation[];
  data?: Record<string, DataState>;
  /** Generation whose data and after_up markers exist. */
  seededGeneration?: number;
  resources?: { provider: string; kind: string; externalId: string; region?: string; tags?: Record<string, string>; deleted?: boolean }[];
  /** The builder VM an image_build job ran on, for the store's builders table. */
  builder?: BuilderHandle;
  /** From a sync: the generation's CompiledSummary, all the control plane keeps of its compile (design §5.3). */
  summary?: CompiledSummary;
  /** From a sleep: what the VM used since it booted. */
  peak?: Peak;
}

export interface ExecRequest { service: string; argv: string[]; user?: string; stdin?: string; timeoutMs?: number }
export interface ExecResult { code: number; stdout: string; stderr: string; truncated: boolean }
export interface LogsRequest { service?: string; since?: number; tail?: number; follow?: boolean }
export interface LogLine { at: number; service: string; line: string }
export interface Upstream { host: "127.0.0.1"; port: number }

/** What a fingerprint of a worktree says about its code (design §7.1). */
export interface SourceFingerprint {
  treeId: string;
  headSha: string;
  dirty: boolean;
  branch: string;
  /** The worktree's tree without the shipped ignored files: what a hosted source push packs (design §9.4). */
  gitTree?: string;
}

/** What the executor needs to put a worktree's code on a host. */
export interface SourceSnapshot {
  worktree: string;
  treeId: string;
  headSha: string;
  dirty: boolean;
  exclude: string[];
  /** Allowlisted gitignored files, e.g. apps/api/.env. */
  shipIgnored: string[];
}

export interface HostSpec {
  envId: string;
  /** Also the compose project name (`-p`). */
  slug: string;
  project: string;
  owner: string;
  resources: { cpus?: number; memoryGb?: number; diskGb?: number };
  expiry: { idleUntil: number; hardUntil: number };
  /** The hold's length. The host writes pixie:expires as its launch time plus this, by AWS's clock, for the
   *  account sweeper (design §12.5), so a provision that waited in the queue still launches held in full. */
  holdMs: number;
  /** A snapshot the account sweeper took of the env's disk: the new VM's root is made from it (design §12.5, Restore). */
  restoreFrom?: string;
  tags: Record<string, string>;
  /** Runtime-specific; from operator config only, never the spec. */
  params: Record<string, unknown>;
  /** Provider idempotency (EC2 ClientToken). */
  generation: number;
}

/** What `env.status` and `env.up` return. */
/** One public route in a status: its address, or why it has none (design §9.5). */
export interface PublicRouteStatus { route: string; address: string | null; reason?: "public_off" | "no_provider" | "plan" | "not_signed_in" | "provider_error"; hint?: string }

export interface EnvStatus {
  id: string;
  slug: string;
  /** sha256(project, machine id, worktree, name): the local API finds the env's worktree by it. */
  envKey: string;
  project: string;
  name: string | null;
  worktree: string | null;
  branch: string | null;
  runtime: string;
  phase: Phase;
  generation: number;
  servedGeneration: number;
  urls: Record<string, string>;
  /** Tree the env serves, and the worktree's tree now. */
  servedTreeId: string | null;
  worktreeTreeId: string | null;
  /** The worktree has code the env isn't serving. verify_run refuses while set. */
  behind: boolean;
  services: ServiceObservation[];
  deadlines: { idle: number | null; hard: number | null };
  keep: boolean;
  /**
   * How long the env outlives its machine's last renewal, and until when it is held (design §12.5).
   * renewing turns false while renewals fail; the account sweeper deletes the env once `until` passes.
   */
  hold: { ms: number; until: number; renewing: boolean };
  /**
   * The account sweeper of the env's region, from the latest reap scan (design §12.5): ok is false when it
   * isn't installed or hasn't succeeded within SWEEPER_STALE_MS. Absent until a scan has read it.
   */
  sweeper?: { region: string; lastRunAt: number | null; ok: boolean };
  /** Set while the env sleeps on the snapshot the account sweeper took of its disk: env_up restores it until then. */
  restorableUntil?: number;
  /** Something the control plane wants the person to know with this answer, such as a limit that is near. */
  notice?: string;
  /** The size the hosted service runs the env's VM at. */
  size?: HostSize;
  /**
   * The last build step's result per built service: the image it runs (registry@digest, or the local builder's ref),
   * why the plan built it (`present` when it didn't), and the image API build that made it (design §5.7).
   */
  build?: { services: Record<string, { image: string; reason: string; buildId?: string }> };
  /** Why the env is waiting, e.g. "waiting for a build slot". */
  waiting?: string;
  lastError?: JobErrorInfo;
  needsHuman?: string;
  jobId?: string;
  /**
   * The spec's public routes and their internet addresses (design §9.5). A route with no address says why, and what
   * the developer can do. Absent for a project with no public route, and before the first sync.
   */
  publicRoutes?: PublicRouteStatus[];
  failedStep?: string;
  /** The latest verify_run against this env. */
  /** bundlePath: the run's result directory, which the local API adds; the control plane keeps only the run id and verdicts. */
  verified?: { runId: string; treeId: string; verdict: string; gatesPassed: boolean; at: number; bundlePath?: string };
}

export interface JobErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
  needsHuman?: string;
}

export type { CompiledEnv, CompiledSummary, ImagePin, RuntimeKind };

/** I9 Exposer (design §5.9): makes `http://<route>.<slug>.localhost:7480` reach the right env. */
export interface Route { envSlug: string; name: string; hostname: string; kind: "http" | "ws" | "tcp" }

export interface Exposer {
  readonly kind: "local-gateway" | "public-tunnel";
  register(envId: string, routes: Route[], upstream: () => Promise<Upstream>): void;
  unregister(envId: string): void;
  /** Sleeping envs keep their hostnames but answer with a 503 page, or wake if the project allows it. */
  setSleeping(envId: string, sleeping: boolean, wakeOnRequest?: boolean): void;
  urls(envId: string): Record<string, string>;
  onActivity(cb: (envId: string) => void): void;
  /** Called by the gateway for a sleeping env that may wake on request. */
  onWakeRequest?(cb: (envId: string) => void): void;
}

/** A clock that tests can drive. */
export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      const t = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error("aborted"));
      }, { once: true });
    }),
};

/** A region's account sweeper, from /pixie/sweeper/last-run (design §12.5). found is false with none installed. */
export interface SweeperState {
  found: boolean;
  /** When its last run succeeded; null before its first. */
  lastRunAt: number | null;
}

/** envd reports a sweeper whose last success is older than this. */
export const SWEEPER_STALE_MS = 60 * 60_000;

export function sweeperOk(s: SweeperState, now: number): boolean {
  return s.found && s.lastRunAt !== null && now - s.lastRunAt <= SWEEPER_STALE_MS;
}

/**
 * A hosted env's VM: its instance type and disk, picked when the env was made as the cheapest that covers the spec's
 * runner claim, and the claims it was made with (docs/hosted-envd-service/fit-size.md). A size recorded before
 * claims names a size and no disk.
 */
export interface HostSize { name: string; diskGb?: number; claims?: Claims }
