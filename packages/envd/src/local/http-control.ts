/**
 * I12 over HTTPS (design §5.12, §13.5): the ControlApi envd's local API calls in the `client` role, answered by the
 * hosted control plane. Each method is POST /v1/<method> with its arguments as JSON and the member's session as
 * Authorization: Bearer; events come over wss /v1/events?since=<cursor>.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import WebSocket from "ws";
import { heartbeat } from "../relay/ws.js";
import type { AdminCall, AuditEntry, ControlApi, ControlEvent, EnvRecord, HostedAdminCall, LockAsk, LockTurn, ProgressFn, Resolution, UpRequest, VerifyView } from "../protocol/control.js";
import { IpcError, type ErrorCode, type Method, type ScenarioListing } from "../protocol/ipc.js";
import type { LiveGrant, LiveVerb } from "../protocol/live.js";
import type { TokenScope } from "../protocol/tokens.js";
import type { EnvStatus, Phase } from "../protocol/types.js";

export interface HttpControlDeps {
  /** The hosted control plane, e.g. https://acme.envd.example. */
  url: string;
  /** The member's current session token, from POST /v1/session. */
  session: () => string | Promise<string>;
  /** A CA to trust beyond the system's, for a staging control plane. */
  ca?: string;
  /** How often the event stream pings the control plane; one ping unanswered by the next ends the stream. */
  pingMs?: number;
}

/**
 * The event stream's ping interval. A link the network dropped without closing it, such as a home router that
 * forgot an idle connection, is found within two of these and followed again (GH-875); the pings also keep such a
 * router from forgetting it.
 */
export const EVENTS_PING_MS = 30_000;

const CODES: readonly ErrorCode[] = ["unauthorized", "forbidden", "not_found", "invalid", "busy", "internal"];
const LOGIN = "run: pixie-env login";
/** The longest one I12 wait call is held: the hosted control plane caps it at 5 minutes. */
export const WAIT_SLICE_MS = 4 * 60_000;

export class HttpControl implements ControlApi {
  constructor(private readonly d: HttpControlDeps) {}

  /** POST /v1/<method>: the result, or the control plane's error as an IpcError. */
  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const token = await this.d.session();
    const data = JSON.stringify({ args });
    const url = new URL(`/v1/${method}`, this.d.url);
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(url, {
        method: "POST", ...(this.d.ca ? { ca: this.d.ca } : {}),
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), authorization: `Bearer ${token}` },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      });
      req.on("error", (e) => reject(new IpcError("internal", `the control plane at ${url.origin} is unreachable: ${e.message}`)));
      req.end(data);
    });
    let parsed: { result?: T; error?: { code?: string; message?: string; needsHuman?: string } };
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new IpcError("internal", `the control plane answered ${status} without JSON`);
    }
    if (status === 200) return parsed.result as T;
    const e = parsed.error ?? {};
    const code: ErrorCode = status === 429 ? "busy" : CODES.includes(e.code as ErrorCode) ? (e.code as ErrorCode) : "internal";
    throw new IpcError(code, e.message ?? `the control plane answered ${status}`, e.needsHuman ?? (code === "unauthorized" ? LOGIN : undefined));
  }

  find(env: string) { return this.call<EnvRecord | null>("find", env); }
  findByKey(envKey: string) { return this.call<EnvRecord | null>("findByKey", envKey); }
  list() { return this.call<EnvRecord[]>("list"); }
  up(principal: string, req: UpRequest) { return this.call<EnvStatus>("up", principal, req); }
  status(env: string, worktreeTreeId?: string) { return this.call<EnvStatus>("status", env, worktreeTreeId); }
  /**
   * Until the env reaches `until`, fails, or `timeoutMs` passes. The control plane holds one wait call at most
   * WAIT_SLICE_MS, so a longer wait, such as `pixie-env up --wait 2400` on a cold builder, is several calls.
   * Progress arrives as events hosted; the callback is in-process only.
   */
  async wait(env: string, until: Phase, timeoutMs: number, _progress?: ProgressFn, served?: number) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const events: { at: number; msg: string }[] = [];
    for (;;) {
      const slice = Math.min(Math.max(0, deadline - Date.now()), WAIT_SLICE_MS);
      const r = await this.call<EnvStatus & { events: { at: number; msg: string }[] }>("wait", env, until, slice, null, served);
      events.push(...(r.events ?? []));
      const reached = r.phase === until && (served === undefined || r.servedGeneration >= served);
      if (reached || r.phase === "failed" || (r.phase === "destroyed" && until !== "destroyed") || Date.now() >= deadline) return { ...r, events };
    }
  }
  down(env: string) { return this.call<EnvStatus>("down", env); }
  sleep(env: string) { return this.call<EnvStatus>("sleep", env); }
  extend(env: string, hours?: number) { return this.call<EnvStatus>("extend", env, hours); }
  rebuild(env: string, services: string[]) { return this.call<EnvStatus>("rebuild", env, services); }
  resetData(env: string) { return this.call<unknown>("resetData", env); }
  verify(req: Parameters<ControlApi["verify"]>[0]) { return this.call<VerifyView>("verify", req); }
  verifyRun(runId: string) { return this.call<{ runId: string; envId: string; verdicts: Record<string, string> } | null>("verifyRun", runId); }
  scenarios(env: string) { return this.call<ScenarioListing[]>("scenarios", env); }
  activity(envIds: string[], at: number) { return this.call<void>("activity", envIds, at); }
  checkIn(at: number) { return this.call<void>("checkIn", at); }
  resolve(req: { project?: string; repoRemote?: string }) { return this.call<Resolution>("resolve", req); }
  /** The scope is the session's: the control plane decides what this member's image calls may do. */
  image(_scope: TokenScope, method: Method, params: unknown) { return this.call<unknown>("image", null, method, params); }
  admin(call: AdminCall | HostedAdminCall) { return this.call<unknown>("admin", call); }
  /** I12 grant: a ten-minute grant for relay streams, for this session's member and machine (design §13.2). */
  grant(target: { project: string; env?: string }, verbs: LiveVerb[]) { return this.call<LiveGrant>("grant", target, verbs); }
  audit(entry: AuditEntry) { return this.call<void>("audit", entry); }
  lock(ask: LockAsk) { return this.call<LockTurn>("lock", ask); }
  unlock(ask: Omit<LockAsk, "machine">) { return this.call<void>("unlock", ask); }

  /** wss /v1/events?since=<cursor>: every event after `since`, then each one as it happens, until `signal` aborts. */
  async *events(since?: string, signal?: AbortSignal): AsyncIterable<ControlEvent> {
    const url = new URL(`/v1/events${since ? `?since=${encodeURIComponent(since)}` : ""}`, this.d.url.replace(/^http/, "ws"));
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${await this.d.session()}` }, ...(this.d.ca ? { ca: this.d.ca } : {}) });
    const queue: ControlEvent[] = [];
    let wake: (() => void) | null = null;
    let ended: Error | null | undefined;
    const notify = () => { wake?.(); wake = null; };
    ws.on("message", (m) => { queue.push(JSON.parse(String(m)) as ControlEvent); notify(); });
    ws.on("close", () => { ended ??= null; notify(); });
    ws.on("error", (e) => { ended = new IpcError("internal", `the control plane's event stream failed: ${e.message}`); notify(); });
    heartbeat(ws, this.d.pingMs ?? EVENTS_PING_MS, () => { ended = new IpcError("internal", "the control plane's event stream stopped answering pings"); });
    const onAbort = () => ws.close();
    signal?.addEventListener("abort", onAbort);
    try {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (ended !== undefined || signal?.aborted) break;
        await new Promise<void>((r) => (wake = r));
      }
      if (ended && !signal?.aborted) throw ended;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      ws.close();
    }
  }
}

/** HOLD-10: hosted, the client role checks in every 10 minutes, so its environments' holds keep moving (design §12.5). */
export const CHECK_IN_MS = 10 * 60_000;

/** Checks in now and every `everyMs`; a failed check-in is reported and the next one tried. Returns a stop function. */
export function startCheckIns(control: Pick<ControlApi, "checkIn">, now: () => number, onError: (err: unknown) => void = () => {}, everyMs = CHECK_IN_MS): () => void {
  const once = () => void control.checkIn(now()).catch(onError);
  once();
  const t = setInterval(once, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
