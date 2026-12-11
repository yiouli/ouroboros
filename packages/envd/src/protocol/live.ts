/**
 * I5, live operations (design §5.5): requests that need an answer now and don't change an environment's phase.
 * Self-hosted they are in-process calls into the executor; in the hosted mode, streams in the relay.
 */
import type { ScenarioListing } from "./ipc.js";
import type { EnvPayload } from "./jobs.js";
import type { BuildRequest } from "./images.js";
import type { ExecRequest, ExecResult, LogLine, LogsRequest, Upstream } from "./types.js";

/**
 * What a relay stream may do (design §5.12, §13.2): each grant lists verbs, and the executor checks a stream's verb
 * against the grant it names. `ssh` and `forward` are an admin's (design §11.1).
 */
export type LiveVerb = "exec" | "sql" | "logs" | "upstream" | "source" | "verifier" | "evidence" | "images" | "ssh" | "forward" | "secrets";
export const LIVE_VERBS: readonly LiveVerb[] = ["exec", "sql", "logs", "upstream", "source", "verifier", "evidence", "images", "ssh", "forward", "secrets"];

/**
 * A call on a project's secrets, on an executor that serves several organizations (docs/hosted-envd-service). It is
 * a `secrets` stream's OPEN arguments beside the project. A value being set is the stream's body and never an
 * argument: arguments are written to the executor's audit, and a body is not.
 */
export type SecretsCall = { op: "set"; name: string } | { op: "list" } | { op: "remove"; name: string };

/** I12 grant's answer: a compact JWS the executor verifies with the control plane's grant key, valid 10 minutes. */
export interface LiveGrant { token: string; principal: string; project: string; env?: string; verbs: LiveVerb[]; expiresAt: number }

/** Which env an I5 call acts on: the record's metadata, from which the executor finds its runtime, host and compile. */
export interface RpcTarget extends EnvPayload { generation: number }

/** I5: requests that need an answer now and don't change an env's phase. */
export interface AgentRpc {
  exec(envId: string, target: RpcTarget, req: ExecRequest): Promise<ExecResult>;
  logs(envId: string, target: RpcTarget, req: LogsRequest): AsyncIterable<LogLine>;
  /** Where this env's edge proxy is reachable from this machine. Opens the SSH tunnel for VM envs if needed. */
  upstream(envId: string, target: RpcTarget): Promise<Upstream>;
  /** verify_list: the spec's scenarios with their runners and each gate's approval, which only the executor's compile holds. */
  scenarios(envId: string, target: RpcTarget): Promise<ScenarioListing[]>;
  /** A tcp route on a loopback port of this machine, reaching the route's service inside the stack. */
  forward(envId: string, target: RpcTarget, route: string): Promise<Upstream>;
  /** The database service and name env_sql uses when the call names none: the spec's db_diff, else its pg-template server. */
  sqlDefaults(envId: string, target: RpcTarget): Promise<{ service?: string; db?: string }>;
}

/** A readable directory holding exactly one tree of a project, for the executor to compile and sync from. */
export interface SourceCheckout { dir: string; treeId: string }

/**
 * Where the executor reads an environment's source (design §5.5). Self-hosted, the local API registers each env
 * key's worktree in process, so no payload or record carries a path; hosted, checkouts come from the object cache.
 */
export interface SourceStore {
  /** Self-hosted only: the worktree of an env key. Keyed by env key, because two worktrees can hold the same tree. */
  register?(envKey: string, worktree: string, shipIgnored?: string[]): void;
  /** The registered worktree, after checking it still hashes to `treeId`. Throws a `source_missing` StepError. */
  checkout(project: string, envKey: string, treeId: string): Promise<SourceCheckout>;
}

/** What the control plane answers about an environment, so the executor can serve live calls on one it hasn't run a job for. */
export interface EnvDescription {
  envId: string;
  generation: number;
  /** The generation the env serves, which a verify job must be for (design §5.11). */
  servedGeneration: number;
  /** The record's metadata an I5 call acts on, at the served generation. */
  target: RpcTarget;
}

/** I4's directory (design §5.4): the record's metadata for the environments the executor serves live calls on. */
export interface EnvDirectory {
  /** `tenant` names the organization to look in, for an executor that serves several and has no job of the environment's to tell by. */
  describe(envIds: string[], tenant?: string): Promise<EnvDescription[]>;
}

/** What the local API fingerprints a project's worktree with before its first push (design §5.5 syncPlan). */
export interface SyncPlan {
  shipIgnored: string[];
  exclude: string[];
  runtimes: { default?: string; allowed: string[] };
  /** The digest of the profile's external spec, when the project has one; else the client digests the repository's own. */
  specDigest: string | null;
}

/** A shipped ignored file, inline in a source push: base64 content. */
export interface IgnoredFile { path: string; mode: number; content: string }

/** I5 pushSource's header; the pack travels as the stream's body (design §5.5, §9.4). */
export interface SourcePushHeader {
  /** The git tree plus the shipped ignored files: what the executor checks the push against before acknowledging. */
  treeId: string;
  /** The plain git tree the pack completes. */
  gitTree: string;
  ignored: IgnoredFile[];
}

/** A verify run's result file, base64, as I5 evidence returns it. */
export interface EvidenceFile { path: string; content: string }

/** What the account executor serves over the relay besides AgentRpc and the image API's calls (design §5.5). */
export interface HostedRpc {
  syncPlan(project: string): Promise<SyncPlan>;
  /** Which of these trees the executor already holds for the project. */
  sourceKnown(project: string, candidates: string[]): Promise<string[]>;
  pushSource(project: string, push: SourcePushHeader, pack: Uint8Array): Promise<{ stored: true }>;
  /** A run's result files, for the environment the run belongs to. */
  evidence(envId: string, runId: string): Promise<EvidenceFile[]>;
  /** A build request's content, keyed by its hash, before I12 queues the build (RLY-15). */
  pushBuildRequest(requestHash: string, req: BuildRequest): Promise<{ stored: true }>;
}
