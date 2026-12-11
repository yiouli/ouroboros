/**
 * Stack operations shared by every compose-on-a-host runtime (design §5.6). Adapters differ only in
 * their HostProvider: how a host is created, reached (HostTransport) and expired.
 */
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { checkRendered, renderedHostPaths, type CompiledEnv } from "@pixie/env-spec";
import { jobError } from "../protocol/jobs.js";
import { registryCreds, startRegistry, STOP_REGISTRY, type RegistryGrant } from "./ec2/registry-access.js";
import type {
  ExecRequest, ExecResult, HostObservation, HostSpec, LogLine, LogsRequest, Peak, RuntimeHandle, ServiceObservation, SourceSnapshot, Upstream,
} from "../protocol/types.js";
import type { BootOutcome, BootTicket, HostTransport, ResolvedSecrets, Runtime, RuntimeCaps, RuntimeReaper, StackObservation, StepContext } from "./types.js";

export interface HostProvider {
  readonly kind: string;
  readonly caps: RuntimeCaps;
  layout(envId: string, worktree: string): { root: string; compiledDir: string };
  ensureHost(spec: HostSpec, ctx: StepContext): Promise<RuntimeHandle>;
  inspectHost(h: RuntimeHandle): Promise<HostObservation>;
  armExpiry(h: RuntimeHandle, until: number): Promise<number | null>;
  /** Called after the stack is stopped. */
  sleepHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;
  wakeHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;
  destroyHost(h: RuntimeHandle, ctx: StepContext): Promise<void>;
  transport(h: RuntimeHandle): Promise<HostTransport>;
  /** Copies the worktree to the host. Local hosts run compose in place and skip it. */
  syncSource?(h: RuntimeHandle, t: HostTransport, src: SourceSnapshot, ctx: StepContext): Promise<{ bytes: number }>;
  /** Where the edge's published port is reachable from this machine. */
  upstream(h: RuntimeHandle, t: HostTransport, edgeHostPort: number): Promise<Upstream>;
  reaper?: RuntimeReaper;
  liveHosts?(spec: HostSpec, machineId: string): Promise<string[]>;
  /** The most memory and disk the host used since it booted, for a VM (docs/hosted-envd-service/fit-size.md). */
  peak?(h: RuntimeHandle): Promise<Peak>;
}

const MAX_OUTPUT = 1024 * 1024;
const EDGE = "pixie-edge";

/** `docker compose <compiled args> <cmd...>`. */
export function composeArgv(compiled: CompiledEnv, ...cmd: string[]): string[] {
  return ["docker", "compose", ...compiled.composeArgs, ...cmd];
}

/**
 * The detached boot (design §7.4): compose up without building, then the exit code to the marker. On a VM of the
 * env's own, a boot that succeeded then removes, once the marker is written, every image no container uses, such as those a rebuild replaced,
 * which would otherwise fill the VM's disk (docs/hosted-envd-service/fit-size.md). With `registry`, the VM's registry
 * runs for the length of the up, which pulls through it (docs/hosted-envd-service/s3-registry.md).
 */
export function bootScript(compiled: CompiledEnv, markerPath: string, services: string[] = [], prune = false, registry?: RegistryGrant): string {
  const compose = composeArgv(compiled, "up", "-d", "--no-build", "--remove-orphans", ...services).map(shq).join(" ");
  const up = registry ? `{ ${startRegistry(registry)}; } && ${compose}; code=$?; ${STOP_REGISTRY}; (exit $code)` : compose;
  const done = `${shq(`${markerPath}.tmp`)} && mv ${shq(`${markerPath}.tmp`)} ${shq(markerPath)}`;
  return prune ? `${up}; code=$?; echo $code > ${done}; [ $code -ne 0 ] || docker image prune -af >/dev/null 2>&1` : `${up}; echo $? > ${done}`;
}

export function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export class ComposeOnHostRuntime implements Runtime {
  readonly kind: string;
  readonly caps: RuntimeCaps;
  private readonly upstreams = new Map<string, { at: number; up: Upstream }>();

  readonly reaper?: RuntimeReaper;
  readonly liveHosts?: (spec: HostSpec, machineId: string) => Promise<string[]>;
  readonly peak?: (h: RuntimeHandle) => Promise<Peak>;

  constructor(private readonly host: HostProvider, private readonly opts: {
    pollMs?: number; now?: () => number;
    /**
     * Credentials for the registry the host runs for each boot, reaching its organization's images read-only, written
     * before the boot. Null for a host that pulls no built image.
     */
    registry?: (h: RuntimeHandle) => Promise<RegistryGrant | null>;
  } = {}) {
    this.kind = host.kind;
    this.caps = host.caps;
    if (host.reaper) this.reaper = host.reaper;
    if (host.liveHosts) this.liveHosts = (spec, machineId) => host.liveHosts!(spec, machineId);
    if (host.peak) this.peak = (h) => host.peak!(h);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  layout(envId: string, worktree: string) {
    return this.host.layout(envId, worktree);
  }
  ensureHost(spec: HostSpec, ctx: StepContext) {
    return this.host.ensureHost(spec, ctx);
  }
  inspectHost(h: RuntimeHandle) {
    return this.host.inspectHost(h);
  }
  armExpiry(h: RuntimeHandle, until: number) {
    return this.host.armExpiry(h, until);
  }
  transport(h: RuntimeHandle) {
    return this.host.transport(h);
  }

  async sleepHost(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    // A VM whose self-stop timer fired is asleep already, and its containers stopped with it.
    const { state } = await this.host.inspectHost(h);
    if (state !== "stopped" && state !== "stopping") {
      const t = await this.transport(h);
      await mustRun(t, ["docker", "compose", "-p", slugOf(h), "stop"], "compose stop");
    }
    await this.host.sleepHost(h, ctx);
    this.upstreams.delete(h.id);
  }

  wakeHost(h: RuntimeHandle, ctx: StepContext) {
    return this.host.wakeHost(h, ctx);
  }

  async destroyHost(h: RuntimeHandle, ctx: StepContext): Promise<void> {
    this.upstreams.delete(h.id);
    await this.host.destroyHost(h, ctx);
  }

  async syncSource(h: RuntimeHandle, src: SourceSnapshot, ctx: StepContext): Promise<{ treeId: string; bytes: number }> {
    if (!this.host.syncSource) return { treeId: src.treeId, bytes: 0 };
    const t = await this.transport(h);
    const { bytes } = await this.host.syncSource(h, t, src, ctx);
    return { treeId: src.treeId, bytes };
  }

  /** Writes the compiled files and the secrets (0600) under the compiled dir. Stale secrets are removed. */
  async stage(h: RuntimeHandle, compiled: CompiledEnv, secrets: ResolvedSecrets): Promise<void> {
    const t = await this.transport(h);
    const dir = compiledDir(compiled);
    await t.removeDir(posix.join(dir, "secrets"));
    for (const [name, content] of Object.entries(compiled.files)) await t.writeFile(posix.join(dir, name), content, 0o600);
    const envFiles = new Map<string, string[]>();
    for (const s of compiled.secrets) {
      const v = secrets[s.name];
      if (v === undefined) continue;
      await t.writeFile(posix.join(dir, "secrets", s.name), v, 0o600);
      if (s.asEnv) for (const target of s.targets) envFiles.set(target, [...(envFiles.get(target) ?? []), `${s.name}=${envValue(v)}`]);
    }
    // Every as_env target needs its env file to exist, even when an optional secret is absent.
    for (const s of compiled.secrets) if (s.asEnv) for (const target of s.targets) if (!envFiles.has(target)) envFiles.set(target, []);
    for (const [svc, lines] of envFiles) await t.writeFile(posix.join(dir, "secrets", `${svc}.env`), lines.join("\n") + "\n", 0o600);
  }

  async up(h: RuntimeHandle, compiled: CompiledEnv, req: { services?: string[]; generation: number }, _ctx: StepContext): Promise<BootTicket> {
    const t = await this.transport(h);
    await checkWhatRuns(t, compiled);
    const registry = await this.opts.registry?.(h) ?? undefined;
    if (registry) await t.writeFile(registryCreds(registry).path, registryCreds(registry).content, 0o600);
    const bootId = `g${req.generation}-${randomBytes(4).toString("hex")}`;
    const marker = posix.join(compiledDir(compiled), "boot", `${bootId}.done`);
    await t.writeFile(posix.join(compiledDir(compiled), "boot", ".keep"), "");
    const startedAt = this.now();
    await t.detach(bootScript(compiled, marker, req.services, this.caps.isolation === "vm", registry), posix.join(compiledDir(compiled), "boot", `${bootId}.log`));
    this.upstreams.delete(h.id);
    return { bootId, generation: req.generation, startedAt, marker };
  }

  /** Polls the boot marker. A port that answers never counts (design §7.4). */
  async awaitBoot(h: RuntimeHandle, ticket: BootTicket, timeoutMs: number, ctx: StepContext): Promise<BootOutcome> {
    const t = await this.transport(h);
    if (!ticket.marker) throw new Error(`boot ${ticket.bootId} has no marker path`);
    const marker = ticket.marker;
    const logFile = marker.replace(/\.done$/, ".log");
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const r = await t.run(["cat", marker]);
      if (r.code === 0 && r.stdout.trim() !== "") {
        const exitCode = Number(r.stdout.trim());
        const log = exitCode === 0 ? { stdout: "" } : await t.run(["tail", "-n", "40", logFile]);
        return { bootId: ticket.bootId, exitCode: Number.isFinite(exitCode) ? exitCode : 1, logTail: log.stdout.split("\n").filter(Boolean) };
      }
      if (this.now() >= deadline) throw jobError("timeout", `boot ${ticket.bootId} did not finish within ${Math.round(timeoutMs / 60_000)} minutes`, { retryable: false });
      await ctx.heartbeat();
      await sleep(this.opts.pollMs ?? 2_000, ctx.signal);
    }
  }

  async stackStatus(h: RuntimeHandle, compiled: CompiledEnv): Promise<StackObservation> {
    const t = await this.transport(h);
    const ids = await mustRun(t, composeArgv(compiled, "ps", "-a", "-q"), "compose ps");
    const list = ids.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!list.length) return { services: [] };
    const r = await mustRun(t, ["docker", "inspect", ...list], "docker inspect");
    return { services: parseInspect(r.stdout).filter((s) => s.name !== EDGE) };
  }

  async stopStack(h: RuntimeHandle, compiled: CompiledEnv): Promise<void> {
    await mustRun(await this.transport(h), composeArgv(compiled, "stop"), "compose stop");
  }

  async down(h: RuntimeHandle, compiled: CompiledEnv | null, opts: { volumes: boolean | string[] }): Promise<void> {
    const t = await this.transport(h);
    const base = compiled ? composeArgv(compiled) : ["docker", "compose", "-p", slugOf(h)];
    await mustRun(t, [...base, "down", "--remove-orphans", ...(opts.volumes === true ? ["--volumes"] : [])], "compose down");
    if (Array.isArray(opts.volumes)) {
      for (const v of opts.volumes) await t.run(["docker", "volume", "rm", "-f", `${slugOf(h)}_${v}`]);
    }
    this.upstreams.delete(h.id);
  }

  async exec(h: RuntimeHandle, compiled: CompiledEnv | null, req: ExecRequest): Promise<ExecResult> {
    const t = await this.transport(h);
    const base = compiled ? composeArgv(compiled) : ["docker", "compose", "-p", slugOf(h)];
    const argv = [...base, "exec", "-T", ...(req.user ? ["-u", req.user] : []), req.service, ...req.argv];
    const r = await t.run(argv, { ...(req.stdin !== undefined ? { stdin: req.stdin } : {}), timeoutMs: req.timeoutMs ?? 120_000 });
    const truncated = r.truncated || r.stdout.length > MAX_OUTPUT || r.stderr.length > MAX_OUTPUT;
    return { code: r.code, stdout: r.stdout.slice(-MAX_OUTPUT), stderr: r.stderr.slice(-MAX_OUTPUT), truncated };
  }

  async forwardService(h: RuntimeHandle, compiled: CompiledEnv, service: string, port: number): Promise<Upstream> {
    const t = await this.transport(h);
    const id = (await mustRun(t, [...composeArgv(compiled), "ps", "-q", service], "docker compose ps")).stdout.trim().split("\n")[0];
    if (!id) throw jobError("policy", `service ${service} isn't running`, { retryable: false });
    // A tcp route isn't published on the host: reach the container's own address on its network.
    const ip = (await mustRun(t, ["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", id], "docker inspect")).stdout.trim().split(/\s+/)[0];
    if (!ip) throw jobError("internal", `service ${service} has no network address`, { retryable: true });
    return t.forward(port, ip);
  }

  async *logs(h: RuntimeHandle, compiled: CompiledEnv | null, req: LogsRequest): AsyncIterable<LogLine> {
    const t = await this.transport(h);
    const base = compiled ? composeArgv(compiled) : ["docker", "compose", "-p", slugOf(h)];
    const argv = [...base, "logs", "--no-color", "--timestamps", "--no-log-prefix", ...(req.since ? ["--since", new Date(req.since).toISOString()] : []),
      ...(req.tail ? ["--tail", String(req.tail)] : [])];
    const services = req.service ? [req.service] : (await this.stackStatus(h, compiled ?? ({ composeArgs: ["-p", slugOf(h)] } as CompiledEnv))).services.map((s) => s.name);
    for (const svc of services) {
      const r = await t.run([...argv, svc], { timeoutMs: 60_000 });
      for (const line of r.stdout.split("\n")) {
        if (!line) continue;
        const sp = line.indexOf(" ");
        const at = Date.parse(line.slice(0, sp));
        yield { at: Number.isFinite(at) ? at : 0, service: svc, line: Number.isFinite(at) ? line.slice(sp + 1) : line };
      }
    }
  }

  /** The edge's published port, found from its container. Cached; a failed connection should call `forget`. */
  async upstream(h: RuntimeHandle): Promise<Upstream> {
    const cached = this.upstreams.get(h.id);
    if (cached && this.now() - cached.at < 30_000) return cached.up;
    const t = await this.transport(h);
    const r = await mustRun(t, ["docker", "ps", "--filter", `label=com.docker.compose.project=${slugOf(h)}`,
      "--filter", `label=com.docker.compose.service=${EDGE}`, "--format", "{{.Ports}}"], "docker ps");
    const port = parseEdgePort(r.stdout);
    if (!port) throw new Error(`env ${slugOf(h)} has no running edge proxy`);
    const up = await this.host.upstream(h, t, port);
    this.upstreams.set(h.id, { at: this.now(), up });
    return up;
  }

  forget(h: RuntimeHandle): void {
    this.upstreams.delete(h.id);
  }

  async images(h: RuntimeHandle): Promise<Set<string>> {
    const t = await this.transport(h);
    const r = await t.run(["docker", "image", "ls", "--filter", "reference=pixie/*", "--format", "{{.Repository}}:{{.Tag}}"]);
    return new Set(r.code === 0 ? r.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : []);
  }
}

/**
 * The policy lint on what Compose will run (design §14.3): the model rendered on the host, with the environment `up`
 * gets, so interpolation, includes and merges are already applied. A model Compose can't render isn't started either.
 */
async function checkWhatRuns(t: HostTransport, compiled: CompiledEnv): Promise<void> {
  const r = await t.run(composeArgv(compiled, "config", "--format", "json"), { timeoutMs: 60_000 });
  let model: unknown;
  try {
    if (r.code !== 0) throw new Error(r.stderr.trim() || `docker compose config exited ${r.code}`);
    model = JSON.parse(r.stdout);
  } catch (err) {
    throw jobError("policy", `Docker Compose couldn't render the stack, so it can't be checked: ${(err as Error).message}`, { retryable: false });
  }
  const a = compiled.composeArgs;
  const root = a[a.indexOf("--project-directory") + 1] ?? ".";
  const dir = compiledDir(compiled);
  const realPaths = await resolveOnHost(t, renderedHostPaths(model, [root, dir]));
  const refused = checkRendered(model, { project: compiled.project, root, compiledDir: dir, allow: compiled.policy?.allow ?? [], realPaths });
  if (refused.length) {
    throw jobError("policy", `the stack Compose would run reaches its host:\n${refused.map((f) => `${f.path}: ${f.message}`).join("\n")}`, { retryable: false });
  }
}

/** Each path's real path on the host, after symlinks; a path that doesn't resolve stays as it is. */
async function resolveOnHost(t: HostTransport, paths: string[]): Promise<Record<string, string>> {
  // NUL-separated, since a path may hold a newline.
  const r = await t.run(["sh", "-c", 'for p; do r=$(readlink -f -- "$p" 2>/dev/null) || r=$p; printf "%s\\0" "$r"; done', "sh", ...paths], { timeoutMs: 60_000 });
  if (r.code !== 0) throw jobError("policy", `couldn't resolve the stack's host paths, so they can't be checked: ${r.stderr.trim()}`, { retryable: false });
  const lines = r.stdout.split("\0");
  return Object.fromEntries(paths.map((p, i) => [p, lines[i] || p]));
}

/** Compiled dir from the overlay's `-f` path (the compiler puts it last). */
export function compiledDir(compiled: CompiledEnv): string {
  const a = compiled.composeArgs;
  const files = a.flatMap((x, i) => (x === "-f" ? [a[i + 1]!] : []));
  return posix.dirname(files[files.length - 1] ?? ".");
}

function slugOf(h: RuntimeHandle): string {
  return String(h.slug ?? h.id);
}

async function mustRun(t: HostTransport, argv: string[], what: string): Promise<ExecResult> {
  const r = await t.run(argv, { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.stderr.trim().split("\n").slice(-10).join("\n")}`);
  return r;
}

/** The edge's one published port: `127.0.0.1:49153->7480/tcp` → 49153. */
export function parseEdgePort(ports: string): number | null {
  const m = /127\.0\.0\.1:(\d+)->\d+\/tcp/.exec(ports) ?? /(?:0\.0\.0\.0|\[::\]|:::?):?(\d+)->\d+\/tcp/.exec(ports);
  return m ? Number(m[1]) : null;
}

/** `docker inspect` JSON → service observations. */
export function parseInspect(json: string): ServiceObservation[] {
  const arr = JSON.parse(json) as {
    Config?: { Image?: string; Labels?: Record<string, string> };
    State?: { Status?: string; ExitCode?: number; StartedAt?: string; Health?: { Status?: string } };
  }[];
  return arr.map((c) => {
    const status = c.State?.Status ?? "created";
    const state: ServiceObservation["state"] = status === "running" ? "running" : status === "restarting" ? "restarting" : status === "created" ? "created" : "exited";
    const o: ServiceObservation = { name: c.Config?.Labels?.["com.docker.compose.service"] ?? "?", state, image: c.Config?.Image ?? "" };
    const health = c.State?.Health?.Status;
    if (health === "healthy" || health === "unhealthy" || health === "starting") o.health = health;
    if (state === "exited") o.exitCode = c.State?.ExitCode ?? 0;
    const started = Date.parse(c.State?.StartedAt ?? "");
    if (Number.isFinite(started) && started > 0) o.startedAt = started;
    return o;
  });
}

/** A value for a compose env file: one line, quoted when needed. */
function envValue(v: string): string {
  if (/^[A-Za-z0-9_./:@+-]*$/.test(v)) return v;
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}
