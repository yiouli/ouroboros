/**
 * The image API's request and record (design §5.2, §5.7): what a caller asks the builder for, how a
 * build ended, and the request hash that decides whether two requests are the same build.
 */
import { createHash } from "node:crypto";
import type { Peak } from "./types.js";

/**
 * Where a hosted VM's Docker finds built images: the registry each builder and environment VM runs on its own
 * loopback, storing in its organization's folder of the stack's registry bucket (docs/hosted-envd-service/s3-registry.md).
 * Docker trusts a loopback registry without TLS.
 */
export const REGISTRY_HOST = "127.0.0.1:5000";

export interface InlineFile {
  path: string;
  mode: "100644" | "100755" | "120000";
  sha256: string;
  /** base64; left out when the builder already holds sha256. */
  content?: string;
}

export type ContextSource =
  | { git: { url?: string; commit?: string; tree: string; paths?: string[]; localRepo?: string }; files?: InlineFile[] }
  | { files: InlineFile[] };

export interface ServiceUse {
  name: string;
  /** registry@digest or a local ref, in the caller's prefix. */
  image: string;
  port: number;
  /** The hostname builds use, e.g. host.docker.internal. */
  alias: string;
  /** Persistent, per (project, name). */
  volume?: string;
  ready: { http: string };
  env?: Record<string, string>;
  /** file → content, written to /data/pixie/builds/<token>/inputs/. */
  inputs?: Record<string, string>;
  /** A file under /data/pixie/builds/<token>/, read back, at most 256 KB. */
  report?: string;
}

export interface ReadFile { path: string; maxBytes?: number }

export type BuildOutput = { push: { repo: string; tag: string } } | { discard: true } | { load: { ref: string } };

export interface BuildRequest {
  project: string;
  /** Names the build. Default `${repo}:${tag}` for push and the ref for load. Required for discard. */
  key?: string;
  output: BuildOutput;
  context: ContextSource;
  namedContexts?: Record<string, ContextSource>;
  dockerfile: { context?: string; path: string };
  target?: string;
  /** May contain {{services.<name>.url}}. */
  args?: Record<string, string>;
  requires?: { ref: string; as: string }[];
  network: "none" | "egress";
  services?: ServiceUse[];
  cache?: "use" | "no-cache";
  /** Build even if the output already exists. */
  force?: boolean;
  /** Counted from the build's start, not from queueing. */
  deadlineSeconds: number;
  queueTimeoutSeconds?: number;
  /** Admission, and the build's memory limit. */
  memoryGb?: number;
  readFiles?: ReadFile[];
  /** ref: a secret the operator profile holds for the project. */
  secrets?: { id: string; ref: string }[];
  /** keyRef: an operator-held deploy key, never a developer's agent. */
  ssh?: { id: string; keyRef: string }[];
  /** hostname → address, added with --add-host. */
  extraHosts?: Record<string, string>;
  /** Which builder; "local" for the operator's own Docker. */
  region?: string;
}

export type BuildOutcome = "built" | "failed" | "infrastructure" | "cancelled";
export type Reason =
  | "built" | "present"
  | "step_failed" | "oom_killed" | "deadline"
  | "builder_unavailable" | "daemon_unavailable" | "disk_full" | "base_pull_failed" | "push_failed"
  | "memory_floor" | "service_unavailable" | "host_lost" | "context_unavailable"
  | "caller" | "env_down";

/** Which outcome each reason belongs to (design §5.7's outcomes table). */
export const REASON_OUTCOME: Record<Reason, BuildOutcome> = {
  built: "built", present: "built",
  step_failed: "failed", oom_killed: "failed", deadline: "failed",
  builder_unavailable: "infrastructure", daemon_unavailable: "infrastructure", disk_full: "infrastructure",
  base_pull_failed: "infrastructure", push_failed: "infrastructure", memory_floor: "infrastructure",
  service_unavailable: "infrastructure", host_lost: "infrastructure", context_unavailable: "infrastructure",
  caller: "cancelled", env_down: "cancelled",
};

export type BuildState = "queued" | "running" | "done";

export interface BuildRecord {
  buildId: string;
  key: string;
  state: BuildState;
  outcome?: BuildOutcome;
  reason?: Reason;
  detail?: string;
  /** step_failed: the exit code and the Dockerfile step. */
  exitCode?: number;
  failedStep?: string;
  logTail: string[];
  logBytes: number;
  ref?: string;
  manifestDigest?: string;
  configDigest?: string;
  files?: Record<string, string | null>;
  services?: Record<string, { report: string | null }>;
  /** docker, buildx and runner versions: evidence, not identity. */
  builderVersion: string;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  /** How many times the image_build job ran for this build. */
  attempt: number;
  /** This request joined a build already queued or running. */
  joined: boolean;
}

export interface ResolvedImage {
  repo: string;
  tag: string;
  state: "present" | "absent" | "building";
  buildId?: string;
  ref?: string;
  manifestDigest?: string;
  configDigest?: string;
  files?: Record<string, string | null>;
}

export interface ServiceStatus { project: string; name: string; image: string; state: "running" | "unhealthy" | "stopped"; activeBuilds: number }

export interface BuilderStatus {
  state: "stopped" | "starting" | "running" | "stopping" | "missing";
  instanceId?: string;
  diskUsedPct?: number;
  running: number;
  queued: number;
  services: ServiceStatus[];
}

/** Where a region's builder VM is: kept in the store's builders table, so envd finds it again after a restart. */
export interface BuilderHandle {
  region: string;
  instanceId: string;
  /** The data volume, which outlives the instance and pins its zone. */
  volumeId: string;
  az: string;
  instanceType: string;
  /** builders/<region>/ssh: its key and pinned host key. */
  sshDir: string;
  /** Taken from the executor's pool of stopped VMs, so reached with the pool's keys (GH-983). */
  pooled?: boolean;
}

/** What the runner leaves in builds/<id>/result.json when it ends. */
export interface RunnerResult {
  /** "ok", or what stopped it: "cancelled", "deadline", "context", "push", "service", or the builder's memory floor. */
  status: "ok" | "cancelled" | "deadline" | "context" | "push" | "service" | "memory_floor";
  exitCode: number;
  manifestDigest?: string;
  configDigest?: string;
  ref?: string;
  /** cgroup memory.events oom_kill count, when the builder could read it. */
  oomKill?: number;
  /** On a builder VM: the build slot's memory.peak and the VM's used disk, in bytes. */
  memPeak?: number;
  diskUsed?: number;
  builderVersion: string;
  startedAt: number;
  endedAt: number;
  /** Why a build envd couldn't start ended, kept here too: on a full disk the builder's log can't take it. */
  detail?: string;
}

/** What an image_build job reports when its build ends: the record's fields the control plane keeps. */
export interface BuildEnded {
  outcome: BuildOutcome;
  reason: Reason;
  exitCode?: number;
  failedStep?: string;
  detail?: string;
  ref?: string;
  manifestDigest?: string;
  configDigest?: string;
  files?: Record<string, string | null>;
  startedAt: number;
  endedAt: number;
  /** On a builder VM of its own: what the build used. */
  peak?: Peak;
}

/** The output's default key (design §5.7): the push tag, or the load ref. Discard has none. */
export function defaultKey(output: BuildOutput): string | null {
  if ("push" in output) return `${output.push.repo}:${output.push.tag}`;
  if ("load" in output) return output.load.ref;
  return null;
}

/**
 * The sha256 of the canonical JSON (keys sorted, no whitespace) of the fields that decide the image:
 * the output, the contexts, the Dockerfile, the target, the args, requires, the network, the
 * services' names and images, and cache. Deadlines, memory, readFiles and force don't count, and
 * inline files count by hash, so a request that leaves out content the builder holds is the same.
 */
export function requestHash(req: BuildRequest): string {
  const ctx = (c: ContextSource) => ({
    ...("git" in c ? { git: { url: c.git.url ?? null, commit: c.git.commit ?? null, tree: c.git.tree, paths: c.git.paths ?? null } } : {}),
    files: (c.files ?? []).map((f) => ({ path: f.path, mode: f.mode, sha256: f.sha256 })),
  });
  const deciding = {
    output: req.output,
    context: ctx(req.context),
    namedContexts: Object.fromEntries(Object.entries(req.namedContexts ?? {}).map(([k, v]) => [k, ctx(v)])),
    dockerfile: { context: req.dockerfile.context ?? "", path: req.dockerfile.path },
    target: req.target ?? null,
    args: req.args ?? {},
    requires: req.requires ?? [],
    network: req.network,
    services: (req.services ?? []).map((s) => ({ name: s.name, image: s.image })),
    cache: req.cache ?? "use",
  };
  return createHash("sha256").update(canonicalJson(deciding)).digest("hex");
}

/**
 * A request as the hosted control plane receives it (design §13.1, §14.2): without its content, the inline files'
 * bytes and the build args, and without its git contexts' localRepo paths. The content reaches the account executor
 * through the relay (I5 pushBuildRequest); I12 and I4 carry this form and the request hash computed over the whole.
 */
export function contentFree(req: BuildRequest): BuildRequest {
  const strip = (c: ContextSource): ContextSource => {
    const files = c.files?.map(({ content: _c, ...f }) => f);
    if ("git" in c) {
      const { localRepo: _l, ...git } = c.git;
      return { git, ...(files ? { files } : {}) };
    }
    return { files: files ?? [] };
  };
  const { args: _args, ...rest } = req;
  return { ...rest, context: strip(req.context), ...(req.namedContexts ? { namedContexts: Object.fromEntries(Object.entries(req.namedContexts).map(([k, v]) => [k, strip(v)])) } : {}) };
}

/** Whether a request still carries content the hosted control plane must never receive. */
export function hasContent(req: BuildRequest): boolean {
  const files = [req.context, ...Object.values(req.namedContexts ?? {})].flatMap((c) => c.files ?? []);
  return files.some((f) => f.content !== undefined) || Object.keys(req.args ?? {}).length > 0;
}

/** JSON with object keys sorted at every level and no whitespace. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** The repository of a ref, without its registry host, tag or digest: `localhost:5000/rbb/x:1` → `rbb/x`. */
export function repositoryOf(ref: string): string {
  const name = ref.split("@")[0]!;
  const parts = name.split("/");
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) parts.shift();
  const last = parts.pop()!;
  parts.push(last.split(":")[0]!);
  return parts.join("/");
}

/** `<account>.dkr.ecr.<region>.amazonaws.com` → its account and region; null for any other registry. */
export function ecrRegistry(registry: string | undefined): { account: string; region: string } | null {
  const m = /^([0-9]{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$/.exec(registry ?? "");
  return m ? { account: m[1]!, region: m[2]! } : null;
}

/** Whether a repository falls under one of the prefixes. A prefix ends in `/`. */
export function underPrefixes(repo: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => repo.startsWith(p));
}

/** A build request for the audit log: inline file content left out, since it can be 8 MB. */
export function auditableRequest(req: unknown): unknown {
  const strip = (c: ContextSource) => ({ ...c, ...(c.files ? { files: c.files.map(({ content: _c, ...f }) => f) } : {}) });
  const r = req as BuildRequest;
  if (!r?.context) return req;
  return { ...r, context: strip(r.context), ...(r.namedContexts ? { namedContexts: Object.fromEntries(Object.entries(r.namedContexts).map(([k, v]) => [k, strip(v)])) } : {}) };
}

/** A git object id in full, SHA-1 or SHA-256: an abbreviation could resolve to any object a repository holds. */
export const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Every context of a request, its main one first. */
export function contextsOf(req: BuildRequest): ContextSource[] {
  return [req.context, ...Object.values(req.namedContexts ?? {})];
}

/** The request without its git contexts' localRepo paths, which mean nothing off the machine that wrote them. */
export function withoutLocalRepos(req: BuildRequest): BuildRequest {
  const strip = (c: ContextSource): ContextSource => {
    if (!("git" in c) || c.git.localRepo === undefined) return c;
    const { localRepo: _l, ...git } = c.git;
    return { ...c, git };
  };
  return { ...req, context: strip(req.context), ...(req.namedContexts ? { namedContexts: Object.fromEntries(Object.entries(req.namedContexts).map(([k, v]) => [k, strip(v)])) } : {}) };
}
