/**
 * The relay's websockets (design §13.5): envd dials `wss://<broker>/v1/session/<executor-id>` as the signed-in
 * member; the executor keeps `wss://<broker>/v1/executor` open with its enrollment certificate and, for each
 * `{ type: "session", sessionId }` the broker sends, dials `wss://<broker>/v1/data/<session-id>` and serves it.
 */
import WebSocket, { createWebSocketStream } from "ws";
import type { Duplex } from "node:stream";
import type { Wire } from "./session.js";

/** How often each end pings a relay websocket: well under an AWS NAT gateway's 350 s idle timeout. */
const PING_MS = 60_000;

/**
 * Pings `ws` every `pingMs` until it closes, and ends it when a ping goes unanswered. A NAT drops a connection idle
 * for minutes without telling either end (the executor reaches the broker through an AWS NAT gateway, 350 s); the
 * pings keep the path open, and a path that died anyway is closed here instead of taking the next call with it.
 * `onDead` runs just before such a close, so the caller can tell it from one the other end made.
 */
export function heartbeat(ws: WebSocket, pingMs: number, onDead?: () => void): void {
  let answered = true;
  const beat = setInterval(() => {
    if (!answered) { onDead?.(); ws.terminate(); return; }
    answered = false;
    if (ws.readyState === ws.OPEN) ws.ping();
  }, pingMs);
  beat.unref?.();
  ws.on("pong", () => { answered = true; });
  ws.on("close", () => clearInterval(beat));
}

/**
 * A relay session's websocket as a message wire. A session stays open for minutes after its last stream (IDLE_MS),
 * so its websocket is kept alive with pings (GH-601).
 */
export function wsWire(ws: WebSocket, o: { pingMs?: number } = {}): Wire {
  heartbeat(ws, o.pingMs ?? PING_MS);
  return {
    send: (b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); },
    onMessage: (fn) => void ws.on("message", (m: Buffer) => fn(new Uint8Array(m.buffer, m.byteOffset, m.byteLength))),
    onClose: (fn) => void ws.on("close", fn),
    close: () => ws.close(),
  };
}

/** TLS for a staging broker's CA, and the executor's client certificate. */
export interface WsTls { ca?: string; cert?: string; key?: string }

/**
 * Opens a websocket. `onOpen` runs inside the open event, before any message can be emitted: a peer that sends at once
 * can have its first message arrive with the handshake, and a listener attached after the promise resolves misses it.
 */
function open(url: string, o: WsTls & { headers?: Record<string, string> }, onOpen?: (ws: WebSocket) => void): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ...(o.headers ? { headers: o.headers } : {}), ...(o.ca ? { ca: o.ca } : {}), ...(o.cert ? { cert: o.cert, key: o.key } : {}), maxPayload: 1 << 20 });
    ws.once("open", () => { onOpen?.(ws); resolve(ws); });
    ws.once("unexpected-response", (_req, res) => { reject(Object.assign(new Error(`the broker answered ${res.statusCode}`), { status: res.statusCode })); ws.terminate(); });
    ws.once("error", reject);
  });
}

/** envd's websocket to an executor, through the broker, as the member whose session token this is. */
export async function dialSession(brokerUrl: string, executorId: string, session: string, tls: WsTls = {}): Promise<Wire> {
  return wsWire(await open(`${brokerUrl.replace(/\/+$/, "")}/v1/session/${executorId}`, { ...tls, headers: { authorization: `Bearer ${session}` } }));
}

/**
 * The executor's side: its control websocket, reopened with backoff while the link runs, and a data websocket
 * per announced session, handed to `serve`.
 */
export class ExecutorLink {
  private ws: WebSocket | null = null;
  private stopped = false;
  private delay = 1000;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: {
    brokerUrl: string; tls: WsTls & { cert: string; key: string }; serve: (wire: Wire, machine: string) => void; onError?: (e: unknown) => void;
    /** Takes a public connection the ingress passed on (design §9.5): its bytes, still encrypted, and the name it asked for. */
    servePublic?: (stream: Duplex, name: string) => void;
  }) {}

  /** Resolves once the control websocket first opens. */
  start(): Promise<void> {
    return new Promise((resolve) => this.connect(resolve));
  }

  private connect(opened?: () => void): void {
    if (this.stopped) return;
    open(`${this.base()}/v1/executor`, this.d.tls).then((ws) => {
      this.ws = ws;
      this.delay = 1000;
      opened?.();
      // Without pings a NAT would drop the link unseen, and the broker would have no link to send a member through;
      // one unanswered ends the socket so it reopens.
      heartbeat(ws, PING_MS);
      ws.on("message", (m) => {
        let msg: { type?: string; sessionId?: string; machine?: string; name?: string };
        try { msg = JSON.parse(String(m)); } catch { return; }
        if (!/^[0-9a-f-]{36}$/.test(msg.sessionId ?? "")) return;
        if (msg.type === "public") {
          const serve = this.d.servePublic;
          if (!serve || typeof msg.name !== "string") return;
          open(`${this.base()}/v1/data/${msg.sessionId}`, this.d.tls, (data) => serve(createWebSocketStream(data), msg.name!)).catch((e) => this.d.onError?.(e));
          return;
        }
        if (msg.type !== "session") return;
        open(`${this.base()}/v1/data/${msg.sessionId}`, this.d.tls).then((data) => this.d.serve(wsWire(data), String(msg.machine ?? "")), (e) => this.d.onError?.(e));
      });
      ws.on("close", () => { this.ws = null; this.retry(opened); });
      ws.on("error", (e) => this.d.onError?.(e));
    }, (e) => {
      this.d.onError?.(e);
      this.retry(opened);
    });
  }

  private retry(opened?: () => void): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.connect(opened), this.delay);
    this.delay = Math.min(this.delay * 2, 30_000);
  }

  private base(): string { return this.d.brokerUrl.replace(/\/+$/, ""); }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }
}

/**
 * A self-hosted machine's link to pixie.ai for public addresses (design §9.5): `/v1/public/<connector-id>` as the
 * member whose public sign-in this is, reopened with backoff, and for each `{ type: "public", sessionId, name }` the
 * broker sends, the data websocket dialed with the same session and handed to `servePublic`. A 402 from the broker
 * means the member's plan has no public addresses: `onPlan` hears it, and the link keeps retrying slowly.
 */
export class ConnectorLink {
  private ws: WebSocket | null = null;
  private stopped = false;
  private delay = 1000;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: {
    brokerUrl: string; connectorId: string; session: () => Promise<string>; ca?: string;
    servePublic: (stream: Duplex, name: string) => void;
    onState?: (s: { connected: boolean; error?: string; plan?: boolean }) => void;
    onError?: (e: unknown) => void;
  }) {}

  start(): void { this.connect(); }

  private headers = async () => ({ authorization: `Bearer ${await this.d.session()}` });

  private connect(): void {
    if (this.stopped) return;
    // The listener attaches inside the open event: the broker can announce a connection the moment the link opens.
    void this.headers().then((headers) => open(`${this.base()}/v1/public/${this.d.connectorId}`, { headers, ...(this.d.ca ? { ca: this.d.ca } : {}) }, (ws) => this.attach(ws))).then(() => {}, (e: Error & { status?: number }) => {
      const plan = e.status === 402;
      this.d.onState?.({ connected: false, error: plan ? "pixie.ai public addresses need a paid plan" : e.message, ...(plan ? { plan: true } : {}) });
      this.d.onError?.(e);
      this.retry(plan ? 300_000 : undefined);
    });
  }

  private attach(ws: WebSocket): void {
    {
      this.ws = ws;
      this.delay = 1000;
      this.d.onState?.({ connected: true });
      heartbeat(ws, PING_MS);
      ws.on("message", (m) => {
        let msg: { type?: string; sessionId?: string; name?: string };
        try { msg = JSON.parse(String(m)); } catch { return; }
        if (msg.type !== "public" || !/^[0-9a-f-]{36}$/.test(msg.sessionId ?? "") || typeof msg.name !== "string") return;
        void this.headers().then((h) => open(`${this.base()}/v1/data/${msg.sessionId}`, { headers: h, ...(this.d.ca ? { ca: this.d.ca } : {}) },
          (data) => this.d.servePublic(createWebSocketStream(data), msg.name!))).catch((e) => this.d.onError?.(e));
      });
      ws.on("close", () => { this.ws = null; this.d.onState?.({ connected: false, error: "the link to pixie.ai closed; reconnecting" }); this.retry(); });
      ws.on("error", (e) => this.d.onError?.(e));
    }
  }

  private retry(wait?: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.connect(), wait ?? this.delay);
    this.delay = Math.min(this.delay * 2, 30_000);
  }

  private base(): string { return this.d.brokerUrl.replace(/\/+$/, ""); }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }
}
