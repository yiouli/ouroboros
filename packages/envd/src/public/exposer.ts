/**
 * The public-tunnel exposer (I9, design §9.5): the public listener on 127.0.0.1 and the provider's client. The
 * listener accepts only the public names registered here, keeps Host as the caller sent it, and tells the env that
 * the provider ended TLS, through X-Forwarded-Proto: https. It reuses the gateway's proxy, sleeping page and wake.
 */
import { LocalGateway } from "../gateway/gateway.js";
import type { Upstream } from "../protocol/types.js";
import type { ProviderState, PublicProvider } from "./providers/types.js";

/** The public listener's default port. */
export const PUBLIC_PORT = 7483;

export interface PublicName { route: string; hostname: string }

export interface PublicExposerOptions {
  port: number;
  provider: PublicProvider;
  activityEveryMs?: number;
  onUpstreamError?: (envId: string, err?: Error) => void;
  now?: () => number;
}

export class PublicExposer {
  readonly kind = "public-tunnel" as const;
  private readonly listener: LocalGateway;
  private readonly names = new Map<string, PublicName[]>();

  constructor(private readonly opts: PublicExposerOptions) {
    this.listener = new LocalGateway({
      port: opts.port, domain: "localhost", exactHosts: true, forwardedProto: "https",
      ...(opts.activityEveryMs !== undefined ? { activityEveryMs: opts.activityEveryMs } : {}),
      ...(opts.onUpstreamError ? { onUpstreamError: opts.onUpstreamError } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
  }

  get provider(): PublicProvider["name"] {
    return this.opts.provider.name;
  }

  get port(): number {
    return this.listener.port;
  }

  async start(): Promise<void> {
    await this.listener.listen();
    await this.opts.provider.start(this.listener.port);
  }

  async stop(): Promise<void> {
    await this.opts.provider.stop();
    await this.listener.close();
  }

  register(envId: string, names: PublicName[], upstream: () => Promise<Upstream>): void {
    this.names.set(envId, names);
    this.listener.register(envId, names.map((n) => ({ envSlug: "", name: n.route, hostname: n.hostname, kind: "http" as const })), upstream);
  }

  unregister(envId: string): void {
    this.names.delete(envId);
    this.listener.unregister(envId);
  }

  /** The envs with names registered, such as the ones a project's switch turning off takes down. */
  registered(): string[] {
    return [...this.names.keys()];
  }

  setSleeping(envId: string, sleeping: boolean, wakeOnRequest: boolean): void {
    this.listener.setSleeping(envId, sleeping, wakeOnRequest);
  }

  addresses(envId: string): Record<string, string> {
    return Object.fromEntries((this.names.get(envId) ?? []).map((n) => [n.route, `https://${n.hostname}`]));
  }

  state(): ProviderState {
    return this.opts.provider.state();
  }

  onState(cb: (s: ProviderState) => void): void {
    this.opts.provider.onState(cb);
  }

  onActivity(cb: (envId: string) => void): void {
    this.listener.onActivity(cb);
  }

  onWakeRequest(cb: (envId: string) => void): void {
    this.listener.onWakeRequest(cb);
  }
}
