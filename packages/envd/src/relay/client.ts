/**
 * I5 in the relay, envd's side (design §5.5, §13.2): AgentRpc and the hosted calls as streams in one session per
 * executor. It asks I12 for grants (one per environment for its live verbs, one per project for source and images,
 * and an admin's for ssh and forward), sends them with the member's executor ID token when the session opens, and
 * renews both in the open session before they lapse. Each gateway connection is its own stream, through a loopback
 * listener per environment.
 */
import { createServer, type Server } from "node:net";
import type { Readable } from "node:stream";
import type { ControlApi, Resolution } from "../protocol/control.js";
import type { BuildRequest } from "../protocol/images.js";
import { IpcError, type ErrorCode, type StepFn } from "../protocol/ipc.js";
import type { AgentRpc, EvidenceFile, LiveVerb, RpcTarget, SourcePushHeader, SyncPlan } from "../protocol/live.js";
import type { ExecRequest, ExecResult, LogLine, LogsRequest, Upstream } from "../protocol/types.js";
import type { ScenarioListing } from "../protocol/ipc.js";
import { readAll, type RelayStream } from "./mux.js";
import { fingerprint, type KeyPair } from "./noise.js";
import { openSession, RelayRefused, type ClientSession, type Wire } from "./session.js";

const ENV_VERBS: LiveVerb[] = ["exec", "sql", "logs", "upstream", "verifier", "evidence"];
const PROJECT_VERBS: LiveVerb[] = ["source", "images"];
const ADMIN_VERBS: LiveVerb[] = ["ssh", "forward"];
/**
 * `secrets` is asked for in a grant of its own, and only when a secret is set, listed or removed: an executor from
 * before the verb refuses a grant that names it, and with it the session every other call uses.
 */
const SECRETS_VERBS: LiveVerb[] = ["secrets"];
/** A grant within this of its expiry is renewed. */
const RENEW_BEFORE_MS = 3 * 60_000;
/**
 * The grants a session holds at most: every renewal sends them all in one relay message of 64 KiB, and a grant takes
 * up to about 1 KiB. Past it the one used longest ago is dropped, and asked for again when a call needs it.
 */
const MAX_GRANTS = 60;
const CODES: readonly ErrorCode[] = ["unauthorized", "forbidden", "not_found", "invalid", "busy", "internal"];

export interface RelayClientDeps {
  control: Pick<ControlApi, "resolve"> & Required<Pick<ControlApi, "grant">>;
  /** Opens a websocket to an executor through the broker, as the signed-in member. */
  dial(brokerUrl: string, executorId: string): Promise<Wire>;
  key: KeyPair;
  /** The executor key fingerprints this machine accepts: those it pinned the first time the control plane reported them. */
  pinned(): string[];
  /** Told the key the control plane reports for an executor, before a session opens to it; throws to refuse it. */
  sawKey?(executorId: string, fingerprint: string): Promise<void>;
  now(): number;
  /** How long a dial waits out the broker's 503, which it answers while the executor has no link to it. */
  brokerWaitMs?: number;
}

interface GrantAt { index: number; token: string; expiresAt: number; target: { project: string; env?: string }; verbs: LiveVerb[] }
/** `at` is in the order of last use, the latest last. */
interface Grants { at: Map<string, GrantAt>; pending: Map<string, Promise<GrantAt>> }

/** Sends the session its grants, each now at its `index` in what the executor holds. */
function sendGrants(s: ClientSession, grants: Grants): void {
  for (const key of [...grants.at.keys()].slice(0, -MAX_GRANTS)) grants.at.delete(key);
  const held = [...grants.at.values()];
  held.forEach((g, i) => { g.index = i; });
  s.renew({ grants: held.map((g) => g.token) });
}

const toIpc = (e: unknown): IpcError => {
  if (e instanceof IpcError) return e;
  if (e instanceof RelayRefused) return new IpcError("forbidden", e.message);
  const msg = String((e as Error)?.message ?? e);
  const m = /^(\w+): ([\s\S]*)$/.exec(msg);
  return m && CODES.includes(m[1] as ErrorCode) ? new IpcError(m[1] as ErrorCode, m[2]!) : new IpcError("internal", `the relay: ${msg}`);
};

export class RelayClient implements AgentRpc {
  private readonly executors = new Map<string, Promise<Resolution["executor"]>>();
  /** The id of the executor `placed` last named for each project. */
  private readonly at = new Map<string, string>();
  private readonly sessions = new Map<string, Promise<{ s: ClientSession; grants: Grants }>>();
  private readonly listeners = new Map<string, Promise<{ server: Server; port: number }>>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly d: RelayClientDeps) {}

  /** Renews grants and ID tokens in every open session every minute, until stop(). */
  start(everyMs = 60_000): void {
    this.timer = setInterval(() => void this.renewAll().catch(() => {}), everyMs);
    this.timer.unref?.();
  }

  private executor(project: string) {
    let e = this.executors.get(project);
    if (!e) {
      e = this.d.control.resolve({ project }).then((r) => r.executor);
      e.catch(() => this.executors.delete(project));
      this.executors.set(project, e);
    }
    return e;
  }

  /**
   * Told where the control plane runs a project, as each `resolve` answers. When that is another executor than the
   * one held for the project, the held one is dropped: a project can move, as an account does when it connects an
   * AWS account of its own (docs/hosted-envd-service).
   */
  placed(project: string, ex: Resolution["executor"]): void {
    if (this.at.get(project) === ex.id) return;
    this.at.set(project, ex.id);
    this.executors.set(project, Promise.resolve(ex));
  }

  private forget(project: string): void {
    this.executors.delete(project);
    this.at.delete(project);
  }

  private async grant(target: { project: string; env?: string }, verbs: LiveVerb[]) {
    return this.d.control.grant(target, verbs);
  }

  /** The session to a project's executor, opened with the first grant it needs. */
  private async session(project: string, first: { key: string; target: { project: string; env?: string }; verbs: LiveVerb[] }, step: StepFn) {
    step(`asking the control plane where ${project} runs`);
    const ex = await this.executor(project);
    const live = this.sessions.get(ex.id);
    if (live) {
      const got = await live.catch(() => null);
      if (got && !got.s.closed) return got;
      this.sessions.delete(ex.id);
    }
    const opening = (async () => {
      step("asking the control plane for a grant");
      const g = await this.grant(first.target, first.verbs);
      const grants: Grants = { at: new Map([[first.key, { index: 0, token: g.token, expiresAt: g.expiresAt, target: first.target, verbs: first.verbs }]]), pending: new Map() };
      const executorKey = Buffer.from(ex.relayKey, "base64");
      await this.d.sawKey?.(ex.id, fingerprint(executorKey));
      // The grants are the proofs (#572): the executor takes the member from them, so no ID token goes with them.
      const wire = await this.dialWhenLinked(ex.brokerUrl, ex.id, step);
      step("opening the encrypted session with the project's executor");
      const s = await openSession(wire, {
        key: this.d.key, executorKey, pinned: this.d.pinned(), proofs: { grants: [g.token] },
      });
      s.onClose(() => { if (this.sessions.get(ex.id) === opening) this.sessions.delete(ex.id); });
      return { s, grants };
    })();
    this.sessions.set(ex.id, opening);
    opening.catch(() => { if (this.sessions.get(ex.id) === opening) this.sessions.delete(ex.id); });
    return opening;
  }

  /**
   * The broker answers 503 while the executor has no link to it: for up to the link's 30 s backoff after the control
   * plane, which runs the broker, comes back (acceptance check 12 dialled 20 s after check 11's restart, live run 3).
   * A dial waits that out, a minute by default; any other failure, or one past the wait, is the caller's.
   */
  private async dialWhenLinked(brokerUrl: string, executorId: string, step: StepFn): Promise<Wire> {
    const until = this.d.now() + (this.d.brokerWaitMs ?? 60_000);
    step("reaching the project's executor through the broker");
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 10_000)) {
      try {
        return await this.d.dial(brokerUrl, executorId);
      } catch (e) {
        if (!/the broker answered 503\b/.test(String((e as Error)?.message ?? e)) || this.d.now() + wait > until) throw e;
        step("waiting for the broker to link the project's executor (it answers 503 until then)");
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** A stream for this verb, under the grant for its env (or project), asked for when the session lacks one. */
  async stream(verb: LiveVerb, project: string, env: string | null, args: unknown, step: StepFn = () => {}): Promise<RelayStream> {
    const admin = ADMIN_VERBS.includes(verb);
    const own = SECRETS_VERBS.includes(verb);
    const scope = env && !PROJECT_VERBS.includes(verb) && !own ? { project, env } : { project };
    const verbs = own ? SECRETS_VERBS : admin ? ADMIN_VERBS : scope.env ? ENV_VERBS : PROJECT_VERBS;
    const key = `${scope.project}|${scope.env ?? ""}|${own ? "secrets" : admin ? "admin" : ""}`;
    try {
      const { s, grants } = await this.sessionWhereItRuns(project, { key, target: scope, verbs }, step);
      let g = grants.at.get(key);
      // A secrets grant is asked for each call, never kept: a kept one would still name the executor a project has
      // since left, and that executor would go on storing the project's secrets.
      if (!g || own || g.expiresAt - this.d.now() < RENEW_BEFORE_MS) {
        // One request per grant at a time; it joins the session's grants only once it is in hand.
        let p = grants.pending.get(key);
        if (!p) {
          p = (async () => {
            step("asking the control plane for a grant");
            const fresh = await this.grant(scope, verbs);
            const at: GrantAt = { index: 0, token: fresh.token, expiresAt: fresh.expiresAt, target: scope, verbs };
            grants.at.delete(key);
            grants.at.set(key, at);
            sendGrants(s, grants);
            return at;
          })().finally(() => grants.pending.delete(key));
          grants.pending.set(key, p);
        }
        g = await p;
      } else {
        grants.at.delete(key);
        grants.at.set(key, g);
      }
      return s.open({ verb, grant: g.index, env: scope.env ?? null, args: { project, ...(args as object) } });
    } catch (e) {
      throw toIpc(e);
    }
  }

  /** The session to the project's executor. When the one held can't be reached, asks once where the project runs now. */
  private async sessionWhereItRuns(project: string, first: { key: string; target: { project: string; env?: string }; verbs: LiveVerb[] }, step: StepFn) {
    const held = await this.executor(project);
    try {
      return await this.session(project, first, step);
    } catch (e) {
      this.forget(project);
      const now = await this.executor(project).catch(() => held);
      if (now.id === held.id) throw e;
      return this.session(project, first, step);
    }
  }

  /**
   * One JSON call. An executor that answers that the grant is for another executor no longer runs the project: the
   * call asks where it runs now and is made once more, there.
   */
  async call<T>(verb: LiveVerb, project: string, env: string | null, args: unknown, body?: Uint8Array, step: StepFn = () => {}): Promise<T> {
    try {
      return await this.callOnce<T>(verb, project, env, args, body, step);
    } catch (e) {
      if (!(e instanceof IpcError) || !/this grant is for another executor/.test(e.message)) throw e;
      this.forget(project);
      return this.callOnce<T>(verb, project, env, args, body, step);
    }
  }

  /** OPEN with its arguments (and a body), then the executor's `{ result }` or `{ error }`. */
  private async callOnce<T>(verb: LiveVerb, project: string, env: string | null, args: unknown, body: Uint8Array | undefined, step: StepFn): Promise<T> {
    const s = await this.stream(verb, project, env, args, step);
    s.end(body ? Buffer.from(body) : undefined);
    step("waiting for the project's executor to answer");
    let out: { result?: T; error?: { code: string; message: string; needsHuman?: string } };
    try {
      out = JSON.parse((await readAll(s)).toString() || "{}");
    } catch (e) {
      throw toIpc(e);
    }
    if (out.error) throw new IpcError(CODES.includes(out.error.code as ErrorCode) ? (out.error.code as ErrorCode) : "internal", out.error.message, out.error.needsHuman);
    return out.result as T;
  }

  /** Every session's grants and ID token, renewed in place before they lapse (RLY-8). */
  async renewAll(): Promise<void> {
    for (const p of this.sessions.values()) {
      const got = await p.catch(() => null);
      if (!got || got.s.closed) continue;
      const soon = [...got.grants.at.values()].some((g) => g.expiresAt - this.d.now() < RENEW_BEFORE_MS);
      if (!soon) continue;
      for (const g of [...got.grants.at.values()]) {
        const fresh = await this.grant(g.target, g.verbs);
        g.token = fresh.token;
        g.expiresAt = fresh.expiresAt;
      }
      sendGrants(got.s, got.grants);
    }
  }

  exec(envId: string, t: RpcTarget, req: ExecRequest): Promise<ExecResult> { return this.call("exec", t.project, envId, { req }); }
  sqlDefaults(envId: string, t: RpcTarget): Promise<{ service?: string; db?: string }> { return this.call("sql", t.project, envId, {}); }
  scenarios(envId: string, t: RpcTarget): Promise<ScenarioListing[]> { return this.call("verifier", t.project, envId, {}); }
  evidence(envId: string, t: RpcTarget, runId: string): Promise<EvidenceFile[]> { return this.call("evidence", t.project, envId, { runId }); }

  async *logs(envId: string, t: RpcTarget, req: LogsRequest): AsyncIterable<LogLine> {
    const s = await this.stream("logs", t.project, envId, { req });
    s.end();
    let buf = "";
    try {
      for await (const chunk of s.iterator({ destroyOnReturn: true }) as AsyncIterable<Buffer>) {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) { yield JSON.parse(buf.slice(0, nl)) as LogLine; buf = buf.slice(nl + 1); }
      }
    } catch (e) {
      throw toIpc(e);
    }
  }

  /** A loopback port whose every connection is a relay stream of this verb: the gateway's upstream, or a forward. */
  private listen(key: string, open: () => Promise<RelayStream>): Promise<Upstream> {
    let l = this.listeners.get(key);
    if (!l) {
      l = new Promise((resolve, reject) => {
        const server = createServer((sock) => {
          sock.pause();
          open().then((s) => {
            s.on("error", () => sock.destroy());
            sock.on("error", () => s.destroy());
            sock.on("close", () => s.destroy());
            s.on("close", () => sock.destroy());
            sock.pipe(s);
            (s as Readable).pipe(sock);
            sock.resume();
          }, () => sock.destroy());
        });
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
      });
      l.catch(() => this.listeners.delete(key));
      this.listeners.set(key, l);
    }
    return l.then(({ port }) => ({ host: "127.0.0.1", port }));
  }

  upstream(envId: string, t: RpcTarget): Promise<Upstream> {
    return this.listen(`up:${envId}`, () => this.stream("upstream", t.project, envId, {}));
  }

  forward(envId: string, t: RpcTarget, route: string): Promise<Upstream> {
    return this.listen(`fw:${envId}:${route}`, () => this.stream("forward", t.project, envId, { route }));
  }

  /** An SSH session on the env's VM, opened by the executor, as raw bytes (RLY-19). */
  ssh(envId: string, t: RpcTarget, argv: string[]): Promise<RelayStream> {
    return this.stream("ssh", t.project, envId, { argv });
  }

  /** Sets a project's secret on its executor. The value travels as the stream's body, inside the relay's encryption. */
  secretSet(project: string, name: string, value: Uint8Array, step?: StepFn): Promise<{ name: string }> { return this.call("secrets", project, null, { op: "set", name }, value, step); }
  secretList(project: string, step?: StepFn): Promise<{ names: string[] }> { return this.call("secrets", project, null, { op: "list" }, undefined, step); }
  secretRemove(project: string, name: string, step?: StepFn): Promise<{ removed: boolean }> { return this.call("secrets", project, null, { op: "remove", name }, undefined, step); }

  syncPlan(project: string): Promise<SyncPlan> { return this.call("source", project, null, { op: "syncPlan" }); }
  sourceKnown(project: string, candidates: string[]): Promise<string[]> { return this.call("source", project, null, { op: "known", candidates }); }
  /** A bulk transfer: the header (with its inline ignored files) and the pack are the stream's body, never the OPEN frame. */
  pushSource(project: string, header: SourcePushHeader, pack: Uint8Array): Promise<{ stored: true }> {
    return this.call("source", project, null, { op: "push" }, withHeader(header, pack));
  }
  /** A bulk transfer: the request, inline files and all, is the stream's body. */
  pushBuildRequest(project: string, requestHash: string, request: BuildRequest): Promise<{ stored: true }> {
    return this.call("images", project, null, { op: "pushBuildRequest", requestHash }, Buffer.from(JSON.stringify(request)));
  }
  image<T>(project: string, op: string, params: unknown[]): Promise<T> { return this.call("images", project, null, { op, params }); }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const l of this.listeners.values()) (await l.catch(() => null))?.server.close();
    for (const p of this.sessions.values()) (await p.catch(() => null))?.s.close();
  }
}

/** `u32 length | header JSON | rest`: how a push carries a header of any size ahead of its pack (see serve.ts). */
export function withHeader(header: unknown, rest: Uint8Array): Uint8Array {
  const h = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return Buffer.concat([len, h, rest]);
}
