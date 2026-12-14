/**
 * I12, the Control API (design §5.12): what the local API asks of the control plane. Metadata only: before it
 * calls, the local API has turned the worktree into a project, an env key and a tree id. Self-hosted these are
 * in-process calls; in the hosted mode, HTTPS to the hosted control plane.
 */
import type { Claims } from "@pixie/env-spec";
import type { CompiledSummary, EnvStatus, Phase } from "./types.js";
import type { JobEvent, JobKind } from "./jobs.js";
import type { Method, ScenarioListing } from "./ipc.js";
import type { LiveGrant, LiveVerb, RpcTarget } from "./live.js";
import type { TokenScope } from "./tokens.js";

export interface UpRequest {
  project: string;
  /** sha256(project, machine id, realpath(worktree), name). The control plane never sees the path. */
  envKey: string;
  /** The slug a new env gets: slug(name ?? branch) plus 4 hex of the env key, fixed at creation. */
  slug: string;
  name?: string;
  branch: string;
  /** Resolved by the local API from the request, the profile and the spec; the control plane re-checks it against the profile. */
  runtime: string;
  source: { treeId: string; headSha: string; dirty: boolean };
  /** The spec's digest, which with the tree id tells a changed generation from an unchanged one. */
  specDigest: string;
  /** env_up's hold; capped by projects.<p>.lifecycle.max_hold. */
  holdMs?: number;
  /** The agent's request for public access (design §9.5); absent keeps what the env had. */
  public?: { on: boolean };
  /** The VMs the worktree's spec claims for the env and its builds; a hosted service sizes a new env and its builds by them. */
  claims?: Claims;
  /** The services `pixie-env up --services` asked for; absent starts them all (GH-1149). */
  services?: string[];
}

/** Phase changes, routes and job progress, from a cursor: the store's event id as a decimal string. */
export type ControlEvent =
  | { cursor: string; type: "phase"; env: string; phase: Phase; generation: number; servedGeneration: number }
  | { cursor: string; type: "routes"; env: string; slug: string; routes: CompiledSummary["routes"]; wakeOnRequest: boolean }
  | { cursor: string; type: "job"; env: string; jobId: string; kind: JobKind; event: JobEvent };

/** A ControlEvent before the store gives it its cursor. */
export type ControlEventData = ControlEvent extends infer E ? (E extends ControlEvent ? Omit<E, "cursor"> : never) : never;

/** Which project and executor serve a repository (design §5.12). Self-hosted, the operator config and the local executor. */
export interface Resolution { project: string; executor: { id: string; relayKey: string; brokerUrl: string } }

/**
 * What the I2 handler needs of the local API, which alone reads the worktree (design §4.3): turning a worktree into
 * an up request, the tree a worktree holds now, gate hashes and evidence files.
 */
export interface LocalOps {
  /** Resolves the project, checks the spec, fingerprints the worktree and registers it with the executor. `hold` is env_up's, such as 2h. */
  prepareUp(req: { worktree?: string; name?: string; project?: string; runtime?: string; hold?: string; services?: string[] }): Promise<UpRequest>;
  /** The env key of a worktree's env, if this machine has one. */
  envKeyFor(cwd: string, name?: string): Promise<string | undefined>;
  /** The worktree an env key belongs to, for env_status. */
  worktreeOf(envKey: string): string | undefined;
  /** The tree id the env's worktree holds now, or null when it can't be read. */
  currentTree(envKey: string, shipIgnored: string[]): Promise<string | null>;
  /** The hash `pixie-env verify approve` pins, read from a worktree or the project's repo. */
  gateHash(project: string, scenario: string, worktree?: string): Promise<string>;
  /** A verify run's manifest from its result directory, or null when there is none. */
  evidenceManifest(runId: string): unknown;
  /** Hosted: copies a run's result files from the executor into the result directory, before they are read (RLY-13). */
  fetchEvidence?(runId: string, env: EnvRecord): Promise<void>;
  /** A verify run's result directory. */
  bundlePath(runId: string): string;
  /** A project's secret values, resolved from the operator profile's refs on this machine, for redaction only. */
  secretValues(project: string): Promise<string[]>;
}

/** What the local API knows of an env's record: enough to check a token's scope and to aim an I5 call. */
export interface EnvRecord {
  id: string; slug: string; project: string; principal: string; envKey: string; phase: Phase;
  /** The spec's ship_ignored paths from the latest sync, which the local API fingerprints the worktree with. */
  shipIgnored: string[];
  target: RpcTarget;
}

/** A finished verify run as the control plane keeps it (design §5.11): its id and each check's verdict. */
export interface VerifyView { runId: string; verdicts: Record<string, string>; statuses: string[] }

export type ProgressFn = (phase: Phase, message: string) => void;

/** Everything else an operator or the CLI does through the control plane. */
export type AdminCall =
  | { op: "release"; principal: string }
  | { op: "usage"; sinceMs: number }
  | { op: "audit"; env?: string; limit?: number }
  | { op: "reap" }
  | { op: "retry"; env: string }
  | { op: "keep"; env: string; keep: boolean };

/** The account calls only the hosted control plane answers (design §5.12, docs/hosted-envd-service). */
export type HostedAdminCall =
  | { op: "machineRegister"; relayKey: string };

/** One call the local API made, with its arguments already redacted. */
export interface AuditEntry { at: number; actor: string; action: string; envId: string | null; detail?: unknown }

/**
 * I12 (design §5.12): every request that creates, changes or reads an environment's record. Metadata only: the
 * local API has turned the worktree into a project, an env key and a tree id before it calls. Self-hosted, an
 * in-process object; in the hosted mode, HTTPS to the hosted control plane.
 */
/**
 * `pixie-env lock`: runs take turns on a shared resource through a lease in the store. A holder renews its turn
 * every LOCK_RENEW_MS; a turn or a waiting ask not renewed for LOCK_TTL_MS is dropped, so a crashed run's turn ends.
 */
export const LOCK_TTL_MS = 30_000;
export const LOCK_RENEW_MS = 10_000;

/** One project's lock as one holder's ask sees it: whether it holds the turn, who does, and how many asked first. */
export interface LockTurn { held: boolean; holder: { machine: string; since: number } | null; ahead: number }

export interface LockAsk { project: string; name: string; holder: string; machine: string }

export interface ControlApi {
  /** An env by id or slug, or null. */
  find(env: string): Promise<EnvRecord | null>;
  /** The live env of an env key, or null. */
  findByKey(envKey: string): Promise<EnvRecord | null>;
  list(): Promise<EnvRecord[]>;
  up(principal: string, req: UpRequest): Promise<EnvStatus>;
  /** `worktreeTreeId`: the tree the worktree holds now, against which `behind` is set. */
  status(env: string, worktreeTreeId?: string): Promise<EnvStatus>;
  /** Until the env reaches `until` (and serves at least generation `served`), fails, or the timeout passes. */
  wait(env: string, until: Phase, timeoutMs: number, progress?: ProgressFn, served?: number): Promise<EnvStatus & { events: { at: number; msg: string }[] }>;
  down(env: string): Promise<EnvStatus>;
  sleep(env: string): Promise<EnvStatus>;
  extend(env: string, hours?: number): Promise<EnvStatus>;
  rebuild(env: string, services: string[]): Promise<EnvStatus>;
  /** Resolves with the data state once the reset_data job ends. */
  resetData(env: string): Promise<unknown>;
  /** Queues a verify job (I11), refused while the env doesn't serve `treeId`; resolves when the job ends. */
  verify(req: { env: string; treeId: string | null; scenario?: string; gates?: boolean; all?: boolean; report?: boolean }): Promise<VerifyView>;
  /** A verify run the control plane recorded: which env it ran on and its verdicts. */
  verifyRun(runId: string): Promise<{ runId: string; envId: string; verdicts: Record<string, string> } | null>;
  /** verify_list: the checks' runners and approvals, which the executor's compile holds. */
  scenarios(env: string): Promise<ScenarioListing[]>;
  /** Tool calls and gateway hits. Extends idle deadlines. */
  activity(envIds: string[], at: number): Promise<void>;
  /** Phase changes, routes and job progress: every event after `since`, then each one as it happens, until `signal` aborts. */
  events(since?: string, signal?: AbortSignal): AsyncIterable<ControlEvent>;
  /** Which project a repository belongs to, and the executor that serves it; asked before an up. Self-hosted, the operator config and this envd. */
  resolve(req: { project?: string; repoRemote?: string }): Promise<Resolution>;
  /** The image API's records (design §5.2), for a caller with this scope. */
  image(scope: TokenScope, method: Method, params: unknown, progress: (message: string) => void): Promise<unknown>;
  /** This machine is alive: every 10 minutes hosted, so its environments' holds keep moving (design §12.5). */
  checkIn(at: number): Promise<void>;
  admin(call: AdminCall | HostedAdminCall): Promise<unknown>;
  audit(entry: AuditEntry): Promise<void>;
  /** Asks for a project's lock, or renews the holder's ask or turn; the turn goes to the oldest ask when nobody holds it. */
  lock(ask: LockAsk): Promise<LockTurn>;
  /** Gives the holder's turn or ask back. */
  unlock(ask: Omit<LockAsk, "machine">): Promise<void>;
  /**
   * Hosted only: a grant for relay streams on a project, or one of its environments, with these verbs, for the
   * session's member and machine (design §13.2). Self-hosted there is no relay and no grant.
   */
  grant?(target: { project: string; env?: string }, verbs: LiveVerb[]): Promise<LiveGrant>;
}
