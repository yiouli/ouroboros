/**
 * The `local-compose` host (design §5.6): this machine. Compose runs in the worktree itself, so sync
 * is a no-op; compiled files live under ~/.pixie-env/envs/<id>/compiled.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, open, rm, writeFile, chmod } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { freemem } from "node:os";
import { dirname, join } from "node:path";
import { jobError } from "../../protocol/jobs.js";
import type { ExecResult, HostObservation, HostSpec, RuntimeHandle, Upstream } from "../../protocol/types.js";
import type { HostProvider } from "../compose-stack.js";
import type { HostTransport, RuntimeCaps } from "../types.js";

export const MIN_COMPOSE = [2, 24, 0];

export interface LocalHostOptions {
  /** ~/.pixie-env/envs */
  envsDir: string;
  /** Refuse to start an env when less memory than this is free (limits.local.min_free_mem_gb). */
  minFreeMemGb?: number;
  freeMem?: () => number;
  transport?: HostTransport;
}

export class LocalHost implements HostProvider {
  readonly kind = "local-compose";
  readonly caps: RuntimeCaps = { remote: false, sleep: true, selfExpiry: false, persistentVolumes: true, isolation: "container" };
  private readonly t: HostTransport;
  private checked = false;

  constructor(private readonly opts: LocalHostOptions) {
    this.t = opts.transport ?? new LocalTransport({ explicitEnv: true });
  }

  layout(envId: string, worktree: string) {
    return { root: worktree, compiledDir: join(this.opts.envsDir, envId, "compiled") };
  }

  async ensureHost(spec: HostSpec): Promise<RuntimeHandle> {
    if (!this.checked) {
      await checkDocker(this.t);
      this.checked = true;
    }
    const min = this.opts.minFreeMemGb ?? 0;
    const free = (this.opts.freeMem ?? freemem)() / 1024 ** 3;
    if (min > 0 && free < min) {
      throw jobError("capacity", `only ${free.toFixed(1)} GB of memory is free; local envs need ${min} GB (limits.local.min_free_mem_gb)`, { retryable: true });
    }
    await mkdir(join(this.opts.envsDir, spec.envId, "compiled"), { recursive: true, mode: 0o700 });
    return { kind: this.kind, id: spec.envId, slug: spec.slug, project: spec.project };
  }

  /** Envs with a running container on this machine's Docker, by the label every env's containers carry. */
  async liveHosts(): Promise<string[]> {
    const r = await this.t.run(["docker", "ps", "--filter", "label=pixie.env", "--format", '{{.Label "pixie.env"}}'], { timeoutMs: 15_000 });
    if (r.code !== 0) throw jobError("internal", `docker ps failed: ${r.stderr.trim()}`, { retryable: true });
    return [...new Set(r.stdout.split("\n").map((l) => l.trim()).filter(Boolean))];
  }

  async inspectHost(): Promise<HostObservation> {
    const r = await this.t.run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 });
    return { state: r.code === 0 ? "running" : "missing", bootstrapped: r.code === 0, expiryArmedUntil: null };
  }

  async armExpiry(): Promise<number | null> {
    return null; // The local machine doesn't stop itself; idle TTL and the daemon handle cost.
  }

  async sleepHost(): Promise<void> {}
  async wakeHost(): Promise<void> {}

  async destroyHost(h: RuntimeHandle): Promise<void> {
    await rm(join(this.opts.envsDir, h.id), { recursive: true, force: true });
  }

  async transport(): Promise<HostTransport> {
    return this.t;
  }

  async upstream(_h: RuntimeHandle, _t: HostTransport, edgeHostPort: number): Promise<Upstream> {
    return { host: "127.0.0.1", port: edgeHostPort };
  }
}

/** Docker must answer and Compose must support `!reset` (2.24+). The error names the fix. */
export async function checkDocker(t: HostTransport): Promise<void> {
  const info = await t.run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
  if (info.code !== 0) {
    throw jobError("policy", `Docker is not reachable: ${info.stderr.trim() || "docker info failed"}`, { retryable: false, needsHuman: "start Docker (Docker Desktop, colima or dockerd) and retry" });
  }
  const v = await t.run(["docker", "compose", "version", "--short"], { timeoutMs: 15_000 });
  const ver = v.stdout.trim().replace(/^v/, "").split(/[.-]/).map(Number);
  if (v.code !== 0 || compareVersion(ver, MIN_COMPOSE) < 0) {
    throw jobError("policy", `Docker Compose ${MIN_COMPOSE.join(".")} or later is required, found ${v.stdout.trim() || "none"}`, {
      retryable: false, needsHuman: `install Docker Compose ${MIN_COMPOSE.join(".")}+`,
    });
  }
}

export function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0 && Number.isFinite(d)) return d;
  }
  return 0;
}

/**
 * What a child keeps of envd's environment when it runs untrusted configuration, as Compose does (design §14.3):
 * enough to find programs and reach Docker, nothing that holds a value, such as an `env:` secret or a cloud key.
 */
const EXPLICIT_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_RUNTIME_DIR",
  "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_API_VERSION",
];

/** Child processes on this machine. */
export class LocalTransport implements HostTransport {
  /** With `explicitEnv`, children get only EXPLICIT_ENV from envd's environment, plus what a call passes. */
  constructor(private readonly o: { explicitEnv?: boolean } = {}) {}

  private env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    if (!this.o.explicitEnv) return { ...process.env, ...extra };
    const out: NodeJS.ProcessEnv = {};
    for (const k of EXPLICIT_ENV) if (process.env[k] !== undefined) out[k] = process.env[k];
    return { ...out, ...extra };
  }

  run(argv: string[], opts: { stdin?: string; timeoutMs?: number; cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<ExecResult> {
    return new Promise((resolve) => {
      const child = execFile(argv[0]!, argv.slice(1), {
        timeout: opts.timeoutMs ?? 0, maxBuffer: 64 * 1024 * 1024, cwd: opts.cwd, env: this.env(opts.env), ...(opts.signal ? { signal: opts.signal } : {}),
      }, (err, stdout, stderr) => {
        if (opts.signal?.aborted) return resolve({ code: 130, stdout: String(stdout), stderr: "aborted", truncated: false });
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (err as unknown as { code: number }).code : 127) : 0;
        resolve({ code: err && (err as { killed?: boolean }).killed ? 124 : code, stdout: String(stdout), stderr: String(stderr) || (err && (code === 127 || (err as { killed?: boolean }).killed) ? err.message : ""), truncated: false });
      });
      if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
      else child.stdin?.end();
    });
  }

  async *stream(argv: string[], signal: AbortSignal): AsyncIterable<string> {
    const child = spawn(argv[0]!, argv.slice(1), { signal, stdio: ["ignore", "pipe", "pipe"], env: this.env() });
    child.on("error", () => {});
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += String(chunk);
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        yield buf.slice(0, i);
        buf = buf.slice(i + 1);
      }
    }
    if (buf) yield buf;
  }

  async sync(): Promise<{ bytes: number }> {
    return { bytes: 0 };
  }

  /** Starts `script` in its own session, so it survives envd restarting. */
  async detach(script: string, logFile: string): Promise<void> {
    await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
    const fh = await open(logFile, "a", 0o600);
    const child = spawn("sh", ["-c", script], { detached: true, stdio: ["ignore", fh.fd, fh.fd], env: this.env() });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    child.unref();
    await fh.close();
  }

  async writeFile(path: string, content: string, mode = 0o600): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, content, { mode });
    await chmod(path, mode);
  }

  async removeDir(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  /** Loopback is the host itself; anything else, such as a container's address, gets a TCP relay on an ephemeral port. */
  async forward(remotePort: number, remoteHost = "127.0.0.1"): Promise<Upstream> {
    if (remoteHost === "127.0.0.1") return { host: "127.0.0.1", port: remotePort };
    const server = createServer((c) => {
      const up = connect(remotePort, remoteHost);
      c.pipe(up).pipe(c);
      const end = () => (c.destroy(), up.destroy());
      c.on("error", end);
      up.on("error", end);
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", () => resolve()));
    server.unref();
    return { host: "127.0.0.1", port: (server.address() as { port: number }).port };
  }

  async close(): Promise<void> {}
}
