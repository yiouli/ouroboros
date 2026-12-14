/**
 * I2 Daemon IPC (design §5.2): newline-delimited JSON over the Unix socket `~/.pixie-env/envd.sock`
 * (mode 0600). Every connection starts with `hello` carrying a token; each request names one method.
 */
import { createConnection, type Socket } from "node:net";
import type { EnvStatus, ExecResult, LogLine, Phase } from "./types.js";
import type { BuilderStatus, BuildRecord, BuildRequest, BuildState, ReadFile, ResolvedImage } from "./images.js";
import type { TokenScope } from "./tokens.js";
import type { LockTurn } from "./control.js";

/** The longest the local API waits in one env.up, and in one env.wait; a longer wait is refused, and the CLI waits on. */
export const UP_WAIT_MAX_S = 600;
export const WAIT_MAX_S = 3600;

export type ClientKind = "mcp" | "cli" | "hook" | "relay";

export interface Hello { type: "hello"; token: string; client: ClientKind; version: 1 }

export type Method =
  | "env.up" | "env.wait" | "env.status" | "env.logs" | "env.exec" | "env.sql" | "env.rebuild"
  | "env.resetData" | "env.sleep" | "env.down" | "env.extend" | "env.list" | "env.forward" | "verifier.run"
  | "verifier.list" | "verifier.evidence"
  | "admin.tokenMint" | "admin.release" | "admin.verifyApprove" | "admin.publicLogin" | "admin.usage" | "admin.audit" | "admin.reap" | "admin.retry" | "admin.keep"
  | "image.resolve" | "image.build" | "image.wait" | "image.status" | "image.logs" | "image.cancel" | "image.list"
  | "builder.status" | "admin.builderStop" | "admin.builderServiceStop" | "admin.imageAdopt"
  | "secret.set" | "secret.list" | "secret.remove" | "lock.ask" | "lock.release";

/** The image API's methods (design §5.2). A token reaches them only with an `images` scope, or as an admin. */
export const IMAGE_METHODS: readonly Method[] = [
  "image.resolve", "image.build", "image.wait", "image.status", "image.logs", "image.cancel", "image.list", "builder.status",
];

/** Parameters per method. `env` is an env id or slug. */
export interface Params {
  /** hold: a duration such as 2h or 3d, how long the env outlives its machine's last renewal (design §12.5). */
  "env.up": { worktree?: string; name?: string; project?: string; runtime?: string; waitSeconds?: number; hold?: string; public?: boolean; services?: string[] };
  "env.wait": { env: string; until: "ready" | "sleeping" | "destroyed"; timeoutSeconds: number };
  "env.status": { env?: string; worktree?: string };
  "env.logs": { env: string; service?: string; since?: number; tail?: number; grep?: string };
  "env.exec": { env: string; service: string; argv: string[]; timeoutSeconds?: number };
  /** A hosted service's project secrets. The project is named, or is the worktree's. `value` is base64 of its bytes. */
  "secret.set": { project?: string; worktree?: string; name: string; value: string };
  "secret.list": { project?: string; worktree?: string };
  "secret.remove": { project?: string; worktree?: string; name: string };
  /** pixie-env lock: a turn on the project's lock `name` for one run, `holder`; the project is named, or the worktree's. */
  "lock.ask": { project?: string; worktree?: string; name: string; holder: string; machine: string };
  "lock.release": { project?: string; worktree?: string; name: string; holder: string };
  "env.sql": { env: string; service?: string; db?: string; query: string; write?: boolean };
  "env.rebuild": { env: string; services: string[] };
  "env.resetData": { env: string };
  "env.sleep": { env: string };
  "env.down": { env: string };
  "env.extend": { env: string; hours?: number };
  /** `pixie-env forward`: a tcp route on an ephemeral loopback port of this machine (design §11.1). */
  "env.forward": { env: string; route: string };
  "env.list": Record<string, never>;
  "verifier.run": { env: string; scenario?: string; gates?: boolean; all?: boolean; report?: boolean };
  /** The env's verify scenarios, each with its runner and gate approval. */
  "verifier.list": { env: string };
  /** A summary of one evidence bundle's manifest, by the runId verify_run returned. */
  "verifier.evidence": { run_id: string };
  "admin.tokenMint": { scope: TokenScope; ttlHours?: number };
  "admin.release": { principal: string };
  "admin.verifyApprove": { project: string; scenario: string; worktree?: string };
  /** Loads the pixie.ai connector `pixie-env public login` just wrote, and starts the pixie client at once (design §9.5). */
  "admin.publicLogin": Record<string, never>;
  "admin.usage": { sinceMs?: number };
  "admin.audit": { limit?: number; env?: string };
  "admin.reap": Record<string, never>;
  "admin.retry": { env: string };
  /** Keep an env past its max_ttl (design §12.1). Only an operator's admin token may. */
  "admin.keep": { env: string; keep: boolean };
  /** Which tags exist. `ref` and the digests are set when `state` is "present"; files are read back from the image. */
  "image.resolve": { project: string; images: { repo: string; tag: string }[]; readFiles?: ReadFile[] };
  /** Returns at once, or after waitSeconds. A request with a live build's key and request hash joins it. */
  /** `requestHash`, hosted only: the hash of the whole request, which arrives content-free (design §13.1, contentFree). */
  "image.build": BuildRequest & { waitSeconds?: number; requestHash?: string };
  /** Sends Progress frames carrying the build's last log line. */
  "image.wait": { buildId: string; timeoutSeconds: number };
  "image.status": { buildId: string };
  "image.logs": { buildId: string; fromByte?: number; maxBytes?: number; gzip?: boolean };
  "image.cancel": { buildId: string };
  "image.list": { project?: string; state?: BuildState; sinceMs?: number };
  "builder.status": { region?: string };
  /** Admin: stop the builder now, or one build-time service; import a digest pushed before the builder existed. */
  "admin.builderStop": { region?: string };
  "admin.builderServiceStop": { region?: string; project: string; name: string };
  "admin.imageAdopt": { project: string; repo: string; tag: string; manifestDigest: string };
}

export interface Results {
  "env.up": EnvStatus;
  "env.wait": EnvStatus & { events: { at: number; msg: string }[] };
  "env.status": EnvStatus;
  "env.logs": { lines: LogLine[] };
  "env.exec": ExecResult;
  "secret.set": { project: string; name: string };
  "secret.list": { project: string; names: string[] };
  "secret.remove": { project: string; name: string; removed: boolean };
  "lock.ask": LockTurn & { project: string };
  "lock.release": { project: string };
  "env.sql": { columns: string[]; rows: string[][]; truncated: boolean };
  "env.rebuild": EnvStatus;
  "env.resetData": unknown;
  "env.sleep": EnvStatus;
  "env.down": EnvStatus;
  "env.extend": EnvStatus;
  "env.forward": { route: string; host: "127.0.0.1"; port: number };
  "env.list": EnvStatus[];
  "verifier.run": VerifyRunResult;
  "verifier.list": { scenarios: ScenarioListing[] };
  "verifier.evidence": EvidenceSummary;
  "admin.tokenMint": { token: string; id: string; expiresAt: number | null };
  "admin.release": { slept: string[] };
  "admin.verifyApprove": { specSha256: string };
  "admin.publicLogin": { connector: string; domain: string };
  "admin.usage": unknown;
  "admin.audit": unknown[];
  "admin.reap": unknown;
  "admin.retry": EnvStatus;
  "admin.keep": EnvStatus;
  "image.resolve": { images: ResolvedImage[] };
  "image.build": BuildRecord;
  "image.wait": BuildRecord;
  "image.status": BuildRecord;
  /** data is base64 when gzip is set. */
  "image.logs": { data: string; nextByte: number; done: boolean };
  "image.cancel": BuildRecord;
  "image.list": BuildRecord[];
  "builder.status": BuilderStatus;
  "admin.builderStop": { stopped: boolean };
  "admin.builderServiceStop": { stopped: boolean };
  "admin.imageAdopt": ResolvedImage;
}

/**
 * One verify scenario as verify_list reports it. `gate` is the spec's own flag; `approval` says
 * whether a gate's pinned hash matches its current spec: a gate counts only when approved.
 */
export interface ScenarioListing {
  name: string;
  runner: string;
  gate: boolean;
  approval: "approved" | "unapproved" | "changed" | "not-a-gate";
}

/** What evidence_get returns: the bundle's manifest without its per-attempt detail. */
export interface EvidenceSummary {
  runId: string;
  verdict: string;
  env: { id: string; slug: string; project: string; runtime: string };
  headSha: string | null;
  dirty: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  bundlePath: string;
  scenarios: { name: string; verdict: string; gate: boolean | "unapproved"; attempts: number; failedAssertion?: string }[];
}

/** What verify_run returns to the agent (design §11.5). Paths are absolute. */
export interface VerifyRunResult {
  runId: string;
  verdict: "pass" | "fail" | "flaky" | "error";
  bundlePath: string;
  scenarios: {
    name: string;
    verdict: "pass" | "fail" | "flaky" | "error";
    gate: boolean | "unapproved";
    attempts: number;
    failedAssertion?: string;
    artifacts: string[];
    dbDiff?: string;
  }[];
  statuses: string[];
}

export interface Request<M extends Method = Method> { type: "req"; id: number; method: M; params: Params[M] }

export type ErrorCode = "unauthorized" | "forbidden" | "not_found" | "invalid" | "busy" | "internal";

/**
 * How long envd lets a `secret.*` call wait on the hosted service before it fails, saying what it was waiting on
 * (GH-3): under a caller's 60 s limit, and above the slow answers the hosted service gives while its executor links
 * to the broker.
 */
export const SECRET_CALL_MS = 45_000;

/** Told each step a relayed call takes, such as "asking the control plane for a grant". */
export type StepFn = (step: string) => void;

/** `p`'s outcome, or a rejection with `late()` once `ms` pass first. The work behind `p` goes on; its outcome is dropped. */
export function within<T>(p: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), ms); });
  return Promise.race([p, expired]).finally(() => clearTimeout(timer));
}

export interface Response { type: "res"; id: number; ok: true; result: unknown }
export interface ErrorResponse {
  type: "res"; id: number; ok: false;
  error: { code: ErrorCode; message: string; needsHuman?: string };
}
/** Pushed while a request waits, e.g. env.up with waitSeconds. Becomes an MCP progress notification. */
export interface Progress { type: "progress"; id: number; phase: Phase; message: string }
export interface HelloOk { type: "hello_ok"; principal: string }

export type ClientMessage = Hello | Request;
export type ServerMessage = HelloOk | Response | ErrorResponse | Progress;

/** An API error with an IPC code. */
export class IpcError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly needsHuman?: string) {
    super(message);
    this.name = "IpcError";
  }
}

/** Splits a socket's data into JSON messages. */
export function onMessages<T>(socket: Socket, handler: (msg: T) => void, onBad?: (line: string) => void): void {
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: T;
      try {
        msg = JSON.parse(line) as T;
      } catch {
        onBad?.(line);
        continue;
      }
      handler(msg);
    }
    if (buf.length > 8 * 1024 * 1024) {
      onBad?.("message too large");
      socket.destroy();
    }
  });
}

export function send(socket: Socket, msg: ClientMessage | ServerMessage): void {
  if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
}

/** A connected, authenticated client of envd. Used by the CLI, the MCP server, hooks and slack-relay. */
export class EnvdClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; onProgress?: (p: Progress) => void }>();

  private constructor(private readonly socket: Socket, readonly principal: string) {
    onMessages<ServerMessage>(socket, (msg) => {
      if (msg.type === "progress") return this.pending.get(msg.id)?.onProgress?.(msg);
      if (msg.type !== "res") return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new IpcError(msg.error.code, msg.error.message, msg.error.needsHuman));
    });
    socket.on("close", () => {
      for (const p of this.pending.values()) p.reject(new IpcError("internal", "envd closed the connection"));
      this.pending.clear();
    });
  }

  static connect(socketPath: string, token: string, client: ClientKind): Promise<EnvdClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path: socketPath });
      socket.once("error", reject);
      socket.on("connect", () => send(socket, { type: "hello", token, client, version: 1 }));
      let greeted = false;
      const onFirst = (chunk: Buffer | string) => {
        if (greeted) return;
        const line = String(chunk).split("\n")[0]!;
        greeted = true;
        socket.off("data", onFirst);
        let msg: ServerMessage;
        try {
          msg = JSON.parse(line) as ServerMessage;
        } catch {
          socket.destroy();
          return reject(new IpcError("internal", "bad reply to hello"));
        }
        if (msg.type === "hello_ok") {
          socket.off("error", reject);
          resolve(new EnvdClient(socket, msg.principal));
        } else {
          socket.destroy();
          reject(msg.type === "res" && !msg.ok ? new IpcError(msg.error.code, msg.error.message) : new IpcError("internal", "unexpected reply to hello"));
        }
      };
      socket.on("data", onFirst);
    });
  }

  call<M extends Method>(method: M, params: Params[M], onProgress?: (p: Progress) => void): Promise<Results[M]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      send(this.socket, { type: "req", id, method, params });
    });
  }

  close(): void {
    this.socket.end();
  }
}

/** The evidence manifest fields the control plane reads (design §11.3). */
export type Verdict = "pass" | "fail" | "flaky" | "error";

export interface VerifyManifestLike {
  runId: string;
  verdict: Verdict;
  fingerprint: { treeId: string; headSha: string; dirty: boolean };
  scenarios: { name: string; gate: boolean | "unapproved"; verdict: Verdict; attempts: { verdict: string; failedAssertion?: string; artifacts: string[] }[]; dbDiff?: string }[];
  startedAt: number;
  finishedAt: number;
}
