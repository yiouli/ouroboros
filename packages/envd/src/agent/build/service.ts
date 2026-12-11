/**
 * Build-time services (design §5.7 Network and build-time services): long-lived containers on the
 * builder that builds reach while they run, such as a package proxy. The first build that names one
 * starts it; each build gets a 128-bit token valid only while it runs, its inputs before and its
 * report after; and a new image replaces the old container once no running build uses it.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ServiceStatus, ServiceUse } from "../../protocol/images.js";
import type { HostTransport } from "../../runtime/types.js";

type Run = HostTransport["run"];

export interface BuildServicesOptions {
  readyTimeoutMs?: number;
  /** An HTTP GET of a service's ready endpoint, returning the status. Default: fetch from this machine. */
  probe?: (url: string) => Promise<number>;
  /** Called with each service's published port before a build uses it: the builder VM opens it in its firewall. */
  openPort?: (port: number) => Promise<void>;
}

/** Reports are read back up to this size. */
export const MAX_REPORT_BYTES = 256 * 1024;
/** Service containers on the local builder are capped like every container on this kind of machine. */
export const SERVICE_MEMORY = "256m";

/** One build's use of one service: what it reaches, and what to read back and clean up after. */
export interface ServiceLease { name: string; container: string; token: string; url: string; alias: string; report?: string }

export class BuildServices {
  constructor(private readonly run: Run, private readonly opts: BuildServicesOptions = {}) {}

  /** The container for (project, name, image): one per image, so a new image starts beside the old one. */
  static containerName(project: string, name: string, image: string): string {
    return `pixie-svc-${project}-${name}-${createHash("sha256").update(image).digest("hex").slice(0, 10)}`;
  }

  /**
   * Starts the service if it isn't running, checks its ready endpoint, and opens a token for the
   * build with its inputs written. Throws ServiceError when it can't be started or isn't ready.
   */
  async lease(project: string, use: ServiceUse): Promise<ServiceLease> {
    const container = BuildServices.containerName(project, use.name, use.image);
    const port = await this.once(container, () => this.ensure(project, use, container));
    await this.opts.openPort?.(port);
    await this.ready(use, `http://${await this.gateway()}:${port}${use.ready.http}`);
    const token = randomBytes(16).toString("hex");
    const inputs = Object.entries(use.inputs ?? {});
    for (const [f] of inputs) if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(f)) throw new ServiceError(`service input ${f} must be a plain file name`);
    // The token's directory is put together on the builder, its inputs arriving base64 on stdin, one per line.
    const script = `set -e; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; b="$d/pixie/builds/$2"; mkdir -p "$b/inputs"; : > "$b/active"
      while read -r name data; do printf %s "$data" | base64 -d > "$b/inputs/$name"; done
      docker cp "$d/pixie" "$1:/data/"`;
    const cp = await this.run(["bash", "-c", script, "bash", container, token],
      { stdin: inputs.map(([f, c]) => `${f} ${Buffer.from(c).toString("base64")}\n`).join("") });
    if (cp.code !== 0) throw new ServiceError(`couldn't hand build-time service ${use.name} its token: ${cp.stderr.trim()}`);
    return { name: use.name, container, token, url: `http://${use.alias}:${port}/t/${token}`, alias: use.alias, ...(use.report ? { report: use.report } : {}) };
  }

  /** Starting a service is one at a time per container, so two builds that name it at once share one. */
  private readonly starting = new Map<string, Promise<number>>();
  private async once(container: string, fn: () => Promise<number>): Promise<number> {
    const next = (this.starting.get(container) ?? Promise.resolve(0)).catch(() => 0).then(fn);
    this.starting.set(container, next);
    try {
      return await next;
    } finally {
      if (this.starting.get(container) === next) this.starting.delete(container);
    }
  }

  /** The container's published port, starting the container first when it isn't running. */
  private async ensure(project: string, use: ServiceUse, container: string): Promise<number> {
    const existing = await this.hostPort(container, use.port);
    if (existing !== null) return existing;
    await this.run(["docker", "rm", "-f", container]);
    const env = Object.entries(use.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    // A named volume per (project, volume), or an anonymous one.
    const volume = use.volume ? `pixie-svc-${project}-${use.volume}:/data` : "/data";
    const r = await this.run(["docker", "run", "-d", "--name", container, "--restart", "unless-stopped", "-m", SERVICE_MEMORY,
      "-v", volume, "-p", `${await this.gateway()}::${use.port}`, "--label", `pixie.service=${project}/${use.name}`,
      "--label", `pixie.service-image=${use.image}`, ...env, use.image]);
    if (r.code !== 0) throw new ServiceError(`build-time service ${use.name} didn't start: ${r.stderr.trim()}`);
    const port = await this.hostPort(container, use.port);
    if (port === null) throw new ServiceError(`build-time service ${use.name} publishes no port ${use.port}`);
    return port;
  }

  /** Ends a build's token and reads its report. Never throws: a service gone missing reads as no report. */
  async release(lease: ServiceLease): Promise<{ report: string | null }> {
    const base = `/data/pixie/builds/${lease.token}`;
    let report: string | null = null;
    if (lease.report) {
      const r = await this.run(["sh", "-c", `docker cp "$1" - | tar -xO | head -c ${MAX_REPORT_BYTES}`, "sh", `${lease.container}:${base}/${lease.report}`]);
      report = r.code === 0 && r.stdout ? r.stdout : null;
    }
    await this.inContainer(lease.container, ["rm", "-f", `${base}/active`]);
    return { report };
  }

  /** Stops containers of the service whose image isn't `keep`, once no lease uses them. */
  async retire(project: string, name: string, keep: string, inUse: Set<string>): Promise<void> {
    for (const s of await this.list()) {
      if (s.project !== project || s.name !== name || s.image === keep || inUse.has(s.container)) continue;
      await this.run(["docker", "rm", "-f", s.container]);
    }
  }

  async stop(project: string, name: string): Promise<boolean> {
    const mine = (await this.list()).filter((s) => s.project === project && s.name === name);
    for (const s of mine) await this.run(["docker", "rm", "-f", s.container]);
    return mine.length > 0;
  }

  async list(): Promise<(Omit<ServiceStatus, "activeBuilds"> & { container: string })[]> {
    const r = await this.run(["docker", "ps", "-a", "--filter", "label=pixie.service", "--format",
      '{{.Names}}\t{{.Label "pixie.service"}}\t{{.Label "pixie.service-image"}}\t{{.State}}\t{{.Status}}']);
    if (r.code !== 0) return [];
    return r.stdout.split("\n").filter(Boolean).map((l) => {
      const [container, svc, image, state, status] = l.split("\t") as [string, string, string, string, string];
      const [project, name] = svc.split("/") as [string, string];
      return { container, project, name, image, state: state !== "running" ? "stopped" : /unhealthy/.test(status) ? "unhealthy" : "running" };
    });
  }

  private async ready(use: ServiceUse, url: string): Promise<void> {
    const probe = this.opts.probe ?? (async (u: string) => (await fetch(u, { signal: AbortSignal.timeout(5_000) })).status);
    const until = Date.now() + (this.opts.readyTimeoutMs ?? 60_000);
    let last = "";
    for (;;) {
      try {
        const status = await probe(url);
        if (status >= 200 && status < 300) return;
        last = `HTTP ${status}`;
      } catch (e) {
        last = (e as Error).message;
      }
      if (Date.now() > until) throw new ServiceError(`build-time service ${use.name} failed its ready check ${use.ready.http}: ${last}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  private async hostPort(container: string, port: number): Promise<number | null> {
    const r = await this.run(["docker", "port", container, `${port}/tcp`]);
    const m = r.code === 0 ? /:(\d+)\s*$/m.exec(r.stdout.trim().split("\n")[0] ?? "") : null;
    return m ? Number(m[1]) : null;
  }

  private gatewayIp: string | null = null;
  /** The default bridge's gateway, where services publish and builds reach them as host-gateway. */
  async gateway(): Promise<string> {
    if (!this.gatewayIp) {
      const r = await this.run(["docker", "network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);
      this.gatewayIp = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : "172.17.0.1";
    }
    return this.gatewayIp;
  }

  /** Runs a command in the service's container, or, for an image without a shell, in a helper beside its volumes. */
  private async inContainer(container: string, argv: string[]): Promise<void> {
    const r = await this.run(["docker", "exec", container, ...argv]);
    if (r.code === 0) return;
    await this.run(["docker", "run", "--rm", "-m", "32m", "--network", "none", "--volumes-from", container, "busybox:1.37", ...argv]);
  }
}

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceError";
  }
}

/** Expands {{services.<name>.url}} in build args. An unknown service name is left for the caller to refuse. */
export function expandServiceUrls(args: Record<string, string>, leases: ServiceLease[]): Record<string, string> {
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v.replace(/\{\{services\.([A-Za-z0-9_-]+)\.url\}\}/g, (m, n: string) => leases.find((l) => l.name === n)?.url ?? m)]));
}
