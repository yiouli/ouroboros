/**
 * The built-in gateway (design §9.1, ADR 0002): one reverse proxy on 127.0.0.1 that routes
 * `http://<route>.<slug>.localhost:<port>` to each env's edge by the Host header, keeping Host
 * unchanged. It also implements the Exposer interface (I9) the controller drives.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Exposer, Route, Upstream } from "../protocol/types.js";
import { hostAliases } from "@pixie/env-spec";
import { allowedHost, hostnameOf } from "./routes.js";

interface EnvEntry {
  routes: Route[];
  upstream: () => Promise<Upstream>;
  sleeping: boolean;
  wakeOnRequest: boolean;
  lastActivity: number;
}

export interface GatewayOptions {
  port: number;
  domain: string;
  /** Activity callbacks fire at most once per env per this interval. */
  activityEveryMs?: number;
  /** Called when a cached upstream refused a connection, so the runtime can drop its cache. */
  onUpstreamError?: (envId: string, err?: Error) => void;
  now?: () => number;
  /**
   * Accept only the exact host names registered, with no `.localhost` or domain aliases (the public listener,
   * design §9.5). Unset, the gateway accepts only `*.localhost` and its domain.
   */
  exactHosts?: boolean;
  /** The scheme sent in X-Forwarded-Proto: `http` for the gateway, `https` for public names a provider ended TLS for. */
  forwardedProto?: "http" | "https";
}

export class LocalGateway implements Exposer {
  readonly kind = "local-gateway" as const;
  private readonly envs = new Map<string, EnvEntry>();
  private readonly byHost = new Map<string, string>();
  private readonly activity: ((envId: string) => void)[] = [];
  private readonly wake: ((envId: string) => void)[] = [];
  private server: Server | null = null;
  /** Upgraded connections; http's closeAllConnections() doesn't track them. */
  private readonly tunnels = new Set<Socket>();

  constructor(private readonly opts: GatewayOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  // ---- Exposer ---------------------------------------------------------------

  register(envId: string, routes: Route[], upstream: () => Promise<Upstream>): void {
    this.unregister(envId);
    const prev = this.envs.get(envId);
    this.envs.set(envId, { routes, upstream, sleeping: prev?.sleeping ?? false, wakeOnRequest: prev?.wakeOnRequest ?? false, lastActivity: 0 });
    for (const r of routes) if (r.kind !== "tcp") for (const h of this.hostsOf(r.hostname)) this.byHost.set(h, envId);
  }

  unregister(envId: string): void {
    const e = this.envs.get(envId);
    if (!e) return;
    for (const r of e.routes) for (const h of this.hostsOf(r.hostname)) if (this.byHost.get(h) === envId) this.byHost.delete(h);
    this.envs.delete(envId);
  }

  private hostsOf(hostname: string): string[] {
    return this.opts.exactHosts ? [hostname.toLowerCase()] : hostAliases(hostname, this.opts.domain);
  }

  setSleeping(envId: string, sleeping: boolean, wakeOnRequest = false): void {
    const e = this.envs.get(envId);
    if (!e) return;
    e.sleeping = sleeping;
    e.wakeOnRequest = wakeOnRequest;
  }

  urls(envId: string): Record<string, string> {
    const e = this.envs.get(envId);
    return Object.fromEntries((e?.routes ?? []).map((r) => [r.name, `http://${r.hostname}:${this.port}`]));
  }

  onActivity(cb: (envId: string) => void): void {
    this.activity.push(cb);
  }

  onWakeRequest(cb: (envId: string) => void): void {
    this.wake.push(cb);
  }

  // ---- server ----------------------------------------------------------------

  get port(): number {
    const a = this.server?.address();
    return a && typeof a === "object" ? a.port : this.opts.port;
  }

  async listen(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res));
    server.on("upgrade", (req, socket: Socket, head) => void this.upgrade(req, socket, head));
    server.on("clientError", (_err, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port, "127.0.0.1", () => resolve());
    });
    this.server = server;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections?.();
    for (const t of this.tunnels) t.destroy();
    this.tunnels.clear();
    await new Promise<void>((r) => s.close(() => r()));
  }

  /** Resolves a request's Host to an env, or explains why not. */
  private route(hostHeader: string | undefined): { envId: string; entry: EnvEntry } | { status: number; message: string } {
    const host = hostnameOf(hostHeader);
    const refused = { status: 421, message: `pixie gateway: refusing host ${hostHeader ?? "(none)"}` };
    if (!host || (!this.opts.exactHosts && !allowedHost(host, this.opts.domain))) return refused;
    const envId = this.byHost.get(host);
    if (this.opts.exactHosts && !envId) return refused;
    const entry = envId ? this.envs.get(envId) : undefined;
    if (!envId || !entry) return { status: 404, message: `pixie gateway: no environment serves ${host}. Run env_up, or check the route name with env_status.` };
    if (entry.sleeping) {
      if (entry.wakeOnRequest) {
        for (const cb of this.wake) cb(envId);
        return { status: 503, message: `pixie gateway: ${host} is waking up. Retry in a minute.` };
      }
      return { status: 503, message: `pixie gateway: the environment for ${host} is asleep. Run env_up to wake it.` };
    }
    this.touch(envId, entry);
    return { envId, entry };
  }

  private touch(envId: string, e: EnvEntry): void {
    const now = this.now();
    if (now - e.lastActivity < (this.opts.activityEveryMs ?? 60_000)) return;
    e.lastActivity = now;
    for (const cb of this.activity) cb(envId);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const r = this.route(req.headers.host);
    if ("status" in r) return reply(res, r.status, r.message);
    let up: Upstream;
    try {
      up = await r.entry.upstream();
    } catch (err) {
      return reply(res, 502, `pixie gateway: the environment is not reachable: ${(err as Error).message}`);
    }
    const headers = { ...req.headers, "x-forwarded-for": req.socket.remoteAddress ?? "127.0.0.1", "x-forwarded-proto": this.opts.forwardedProto ?? "http", "x-forwarded-host": req.headers.host ?? "" };
    const out = httpRequest({ host: up.host, port: up.port, method: req.method, path: req.url, headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, upRes.headers);
      upRes.pipe(res);
    });
    out.on("error", (err) => {
      this.opts.onUpstreamError?.(r.envId, err);
      if (!res.headersSent) reply(res, 502, `pixie gateway: upstream error: ${err.message}`);
      else res.destroy();
    });
    req.on("aborted", () => out.destroy());
    req.pipe(out);
  }

  /** Websocket (and any other) upgrades are piped through as raw bytes. */
  private async upgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    socket.on("error", () => {});
    this.tunnels.add(socket);
    socket.on("close", () => this.tunnels.delete(socket));
    const r = this.route(req.headers.host);
    if ("status" in r) {
      socket.end(`HTTP/1.1 ${r.status} ${r.status === 404 ? "Not Found" : "Unavailable"}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      return;
    }
    let up: Upstream;
    try {
      up = await r.entry.upstream();
    } catch {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const upstream = connect(up.port, up.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (this.opts.forwardedProto && req.rawHeaders[i]!.toLowerCase() === "x-forwarded-proto") continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      if (this.opts.forwardedProto) lines.push(`X-Forwarded-Proto: ${this.opts.forwardedProto}`);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    this.tunnels.add(upstream);
    upstream.on("close", () => this.tunnels.delete(upstream));
    upstream.on("error", () => {
      this.opts.onUpstreamError?.(r.envId);
      socket.destroy();
    });
    socket.on("close", () => upstream.destroy());
  }
}

function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(message + "\n");
}
