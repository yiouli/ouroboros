/**
 * The local API's side of the gateway (design §5.9): it learns from I12 events when an environment's routes
 * belong on the gateway, registers them when it is seeding or ready, marks them sleeping, and removes them when
 * it is being destroyed. Gateway hits go back to the control plane as activity.
 */
import type { ControlApi, ControlEvent, EnvRecord } from "../protocol/control.js";
import type { AgentRpc } from "../protocol/live.js";
import type { Clock, Exposer, Route } from "../protocol/types.js";

export interface GatewayRoutesDeps {
  control: ControlApi;
  exposer: Exposer;
  rpc: Pick<AgentRpc, "upstream">;
  clock: Clock;
  onError?: (err: unknown) => void;
  /** How long to wait before following the events again after the stream ended; default 2 s, doubling to a minute. */
  retryMs?: number;
}

const RECORD_TTL_MS = 30_000;

export class GatewayRoutes {
  private readonly routes = new Map<string, { routes: Route[]; wakeOnRequest: boolean }>();
  private readonly registered = new Set<string>();
  private readonly abort = new AbortController();
  private cursor = 0;
  private readonly waiters: { cursor: number; resolve: () => void }[] = [];
  /** Each env's record for the gateway's upstream, read once and kept until the env changes or 30 s pass. */
  private readonly records = new Map<string, { at: number; env: Promise<EnvRecord | null> }>();

  constructor(private readonly deps: GatewayRoutesDeps) {
    deps.exposer.onActivity((envId) => void deps.control.activity([envId], deps.clock.now()).catch((err) => deps.onError?.(err)));
  }

  /**
   * Follows the control plane's events from the first, so a restart registers every env's routes again. A stream
   * that ends (the control plane restarted, a session was refused, a link dropped) is followed again after the last
   * event applied, until stop(): otherwise no env that is ready afterwards would be served (#555).
   */
  start(): void {
    const base = this.deps.retryMs ?? 2_000;
    void (async () => {
      let wait = base;
      while (!this.abort.signal.aborted) {
        try {
          for await (const e of this.deps.control.events(this.cursor ? String(this.cursor) : undefined, this.abort.signal)) {
            this.apply(e);
            this.cursor = Number(e.cursor);
            wait = base;
            for (const w of this.waiters.filter((x) => x.cursor <= this.cursor)) {
              this.waiters.splice(this.waiters.indexOf(w), 1);
              w.resolve();
            }
          }
        } catch (err) {
          if (!this.abort.signal.aborted) this.deps.onError?.(err);
        }
        if (this.abort.signal.aborted) break;
        await new Promise((r) => setTimeout(r, wait).unref?.());
        wait = Math.min(wait * 2, 60_000);
      }
    })();
  }

  /** Resolves once the event with this cursor has been applied. */
  until(cursor: string | number): Promise<void> {
    if (Number(cursor) <= this.cursor) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ cursor: Number(cursor), resolve }));
  }

  stop(): void {
    this.abort.abort();
  }

  private apply(e: ControlEvent): void {
    const x = this.deps.exposer;
    this.records.delete(e.env);
    if (e.type === "routes") {
      const routes = e.routes.filter((r) => r.kind === "http" && r.hostname)
        .map((r) => ({ envSlug: e.slug, name: r.name, hostname: r.hostname!, kind: "http" as const }));
      this.routes.set(e.env, { routes, wakeOnRequest: e.wakeOnRequest });
      if (this.registered.has(e.env)) this.register(e.env);
      return;
    }
    if (e.type !== "phase") return;
    if (e.phase === "seeding" || e.phase === "ready") {
      this.register(e.env);
      if (this.registered.has(e.env)) x.setSleeping(e.env, false);
    } else if (e.phase === "sleeping") {
      if (!this.registered.has(e.env)) this.register(e.env);
      if (this.registered.has(e.env)) x.setSleeping(e.env, true, this.routes.get(e.env)!.wakeOnRequest);
    } else if (e.phase === "destroying" || e.phase === "destroyed") {
      if (this.registered.delete(e.env)) x.unregister(e.env);
    }
  }

  private register(envId: string): void {
    const r = this.routes.get(envId);
    if (!r) return;
    // Hosted, a lookup is an I12 call the control plane rate-limits per member: a page's many requests share one.
    const upstream = async () => {
      let r = this.records.get(envId);
      if (!r || this.deps.clock.now() - r.at >= RECORD_TTL_MS) {
        r = { at: this.deps.clock.now(), env: this.deps.control.find(envId) };
        this.records.set(envId, r);
        r.env.catch(() => this.records.get(envId) === r && this.records.delete(envId));
      }
      const env = await r.env;
      if (!env) throw new Error(`no env ${envId}`);
      return this.deps.rpc.upstream(envId, env.target);
    };
    this.deps.exposer.register(envId, r.routes, upstream);
    this.registered.add(envId);
  }
}
