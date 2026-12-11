/**
 * One SSH connection per env, carried over AWS Systems Manager (design §9.3). A ControlMaster carries
 * exec, rsync, logs and the single edge forward. The host key is pinned per env, so the connection can
 * only reach the intended instance.
 */
import { readFileSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, posix } from "node:path";
import { jobError } from "../../protocol/jobs.js";
import type { ExecResult, SourceSnapshot, Upstream } from "../../protocol/types.js";
import { shq } from "../compose-stack.js";
import type { HostTransport } from "../types.js";
import { HOST_USER } from "./bootstrap.js";
import { gitSync } from "./git-sync.js";

/** Runs local commands (ssh, rsync, git). LocalTransport in production, a recorder in tests. */
export interface LocalRunner {
  run(argv: string[], opts?: { stdin?: string; timeoutMs?: number; cwd?: string; signal?: AbortSignal }): Promise<ExecResult>;
}

export interface SshTarget {
  instanceId: string;
  region: string;
  /** ~/.pixie-env/envs/<id>/ssh */
  dir: string;
  /** Where the ControlMaster socket goes. A unix socket path is capped at 104–108 bytes, which a deep envd home
   * can exceed, so it defaults to a short directory of its own (controlDir()). */
  controlDir?: string;
}

/** `cm-%C`: ssh expands %C to 40 hex characters. */
const CONTROL_NAME = "cm-%C";
/** The socket's expanded length, plus the ~17-character suffix ssh adds to the temporary socket it renames into place. */
const controlLen = (dir: string) => join(dir, CONTROL_NAME).length - 2 + 40 + 17;
const SUN_PATH_MAX = 104;

/** A short per-user directory: `$XDG_RUNTIME_DIR/pixie-ssh`, else `/tmp/pixie-ssh-<uid>`. */
export function controlDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "pixie-ssh") : `/tmp/pixie-ssh-${process.getuid?.() ?? "u"}`;
}

export const HOST_ALIAS = "pixie-env";

/** Where the ProxyCommand writes its own errors, beside the env's ssh config. */
const PROXY_ERR = "proxy.err";

/** The ssh_config for one env (pure). */
export function sshConfig(t: SshTarget): string {
  const proxy = ["aws", "ssm", "start-session", "--target", "%h", "--document-name", "AWS-StartSSHSession", "--parameters", "portNumber=%p",
    "--region", t.region,
    // Its own stderr, to a file: a ControlMaster that ssh backgrounds no longer has the caller's stderr to write to.
    `2>${shq(join(t.dir, PROXY_ERR))}`].join(" ");
  return [
    `Host ${HOST_ALIAS}`,
    `  HostName ${t.instanceId}`,
    `  User ${HOST_USER}`,
    `  IdentityFile ${join(t.dir, "id_ed25519")}`,
    "  IdentitiesOnly yes",
    `  HostKeyAlias ${t.instanceId}`,
    `  UserKnownHostsFile ${join(t.dir, "known_hosts")}`,
    "  StrictHostKeyChecking yes",
    `  ProxyCommand ${proxy}`,
    "  ControlMaster auto",
    `  ControlPath ${join(t.controlDir ?? t.dir, CONTROL_NAME)}`,
    "  ControlPersist 10m",
    "  ServerAliveInterval 30",
    "  ServerAliveCountMax 4",
    "  ConnectTimeout 60",
    "",
  ].join("\n");
}

/** Writes the per-env ssh config and the pinned known_hosts line. */
export async function writeSshFiles(t: SshTarget, hostKeyPub: string): Promise<string> {
  await mkdir(t.dir, { recursive: true, mode: 0o700 });
  const cfg = join(t.dir, "config");
  await writeFile(cfg, sshConfig(t), { mode: 0o600 });
  await writeFile(join(t.dir, "known_hosts"), `${t.instanceId} ${hostKeyPub.trim().split(" ").slice(0, 2).join(" ")}\n`, { mode: 0o600 });
  return cfg;
}

/**
 * Readies the ControlMaster directory before a VM is launched: refuses one whose socket path would be too long,
 * creates it 0700, and refuses one another user owns or others can enter (it may sit in shared /tmp).
 */
export async function prepareControlDir(dir: string): Promise<void> {
  if (controlLen(dir) >= SUN_PATH_MAX) {
    throw jobError("policy", `ssh ControlPath under ${dir} would exceed the ${SUN_PATH_MAX}-byte socket path limit`, {
      retryable: false, needsHuman: "set XDG_RUNTIME_DIR to a short directory",
    });
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw jobError("policy", `${dir} must be a directory only this user can access`, { retryable: false, needsHuman: `remove ${dir} or set XDG_RUNTIME_DIR` });
  }
}

/** Shell-quoted argv as one remote command line (ssh joins its arguments with spaces). */
export function remoteCommand(argv: string[]): string {
  return argv.map(shq).join(" ");
}

/**
 * ssh's own failures to connect, before any remote command ran: a new SSM session sometimes closes before
 * the SSH banner (once the ControlMaster has gone and the next command opens a fresh one). Retrying these
 * is safe; any other exit 255, or any failure once connected, is returned as is.
 */
const CONNECT_FAILURE = /Connection closed by UNKNOWN port|kex_exchange_identification|ssh_exchange_identification|Connection timed out during banner exchange/;
/** ProxyCommand failures that also close before the banner and aren't retried, as ssh's own stderr shows them
 * without a ControlMaster: any error the AWS CLI reports ("An error occurred (…) when calling …"), and a missing
 * plugin or credentials. With a ControlMaster the ProxyCommand's stderr goes to proxy.err instead, and anything
 * there is a failing ProxyCommand (design §9.3). */
const PERMANENT = /An error occurred \(|SessionManagerPlugin is not found|session-manager-plugin.*not found|aws: (command )?not found|TargetNotConnected|ExpiredToken|Token has expired|Unable to locate credentials|AccessDeniedException|UnauthorizedOperation/;
/** A StartSession the SSM API throttled: it clears on its own, so it is retried like a pre-handshake close (design §9.3). */
const THROTTLED = /ThrottlingException|RequestLimitExceeded|Rate exceeded/;
const CONNECT_RETRY_MS = [2_000, 5_000, 10_000];

export class SshSsmTransport implements HostTransport {
  private readonly cfg: string;

  constructor(
    private readonly target: SshTarget,
    private readonly local: LocalRunner,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.cfg = join(target.dir, "config");
  }

  /** What the ProxyCommand last wrote to its error file, or "" when there is none. */
  private proxyError(): string {
    try {
      return readFileSync(join(this.target.dir, PROXY_ERR), "utf8");
    } catch {
      return "";
    }
  }

  private ssh(extra: string[] = []): string[] {
    return ["ssh", "-F", this.cfg, ...extra, HOST_ALIAS];
  }

  /** The local command that runs `argv` on the host, for a pipe the caller feeds itself, such as a git pack. */
  pipeCommand(argv: string[]): string[] {
    return [...this.ssh(), "--", remoteCommand(argv)];
  }

  async run(argv: string[], opts: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const cmd = [...this.ssh(), "--", remoteCommand(argv)];
    let r = await this.local.run(cmd, opts);
    for (const ms of CONNECT_RETRY_MS) {
      if (opts.signal?.aborted) break;
      // Retried: a close before the handshake the ProxyCommand reported nothing about, and a throttled
      // StartSession. Any other error the ProxyCommand wrote ends the call (design §9.3).
      const proxyError = this.proxyError();
      const throttled = THROTTLED.test(r.stderr) || THROTTLED.test(proxyError);
      if (r.code !== 255 || !(throttled || (CONNECT_FAILURE.test(r.stderr) && !PERMANENT.test(r.stderr) && !proxyError.trim()))) break;
      await this.sleep(ms);
      r = await this.local.run(cmd, opts);
    }
    return r;
  }

  async *stream(argv: string[], _signal: AbortSignal): AsyncIterable<string> {
    const r = await this.run(argv);
    for (const line of r.stdout.split("\n")) if (line) yield line;
  }

  /** Detached under setsid, serialized by flock, surviving SSH disconnects (design §7.4). */
  async detach(script: string, logFile: string): Promise<void> {
    const dir = posix.dirname(logFile);
    const cmd = `mkdir -p ${shq(dir)} && setsid nohup flock ${shq(`${dir}/boot.lock`)} sh -c ${shq(script)} >> ${shq(logFile)} 2>&1 < /dev/null &`;
    const r = await this.run(["sh", "-c", cmd], { timeoutMs: 60_000 });
    if (r.code !== 0) throw jobError("host_lost", `starting the boot failed: ${r.stderr.trim()}`);
  }

  async writeFile(path: string, content: string, mode = 0o600): Promise<void> {
    const cmd = `mkdir -p ${shq(posix.dirname(path))} && umask 077 && cat > ${shq(path)} && chmod ${mode.toString(8)} ${shq(path)}`;
    const r = await this.run(["sh", "-c", cmd], { stdin: content, timeoutMs: 60_000 });
    if (r.code !== 0) throw jobError("host_lost", `writing ${path} failed: ${r.stderr.trim()}`);
  }

  async removeDir(path: string): Promise<void> {
    await this.run(["rm", "-rf", path]);
  }

  /**
   * The worktree's tree as git objects (design §9.4): a pack of only what the VM lacks, checked out with
   * `git read-tree -mu` and checked against the tree id.
   */
  async sync(src: SourceSnapshot, remoteDir: string): Promise<{ bytes: number }> {
    return gitSync({
      local: (argv, o) => this.local.run(argv, o),
      remote: (argv, o) => this.run(argv, o),
      remoteFromFile: (argv, file) => this.local.run(["sh", "-c", 'f=$1; shift; exec "$@" < "$f"', "sh", file, ...this.pipeCommand(argv)], { timeoutMs: 60 * 60_000 }),
    }, src, remoteDir);
  }

  /** One `-L 127.0.0.1:<ephemeral>:<host>:<port>` forward on the ControlMaster. */
  async forward(remotePort: number, remoteHost = "127.0.0.1"): Promise<Upstream> {
    const port = await freePort();
    const r = await this.local.run([...this.ssh(["-O", "forward", "-L", `127.0.0.1:${port}:${remoteHost}:${remotePort}`])], { timeoutMs: 60_000 });
    if (r.code !== 0) throw jobError("host_lost", `ssh forward failed: ${r.stderr.trim()}`, { retryable: true });
    return { host: "127.0.0.1", port };
  }

  async close(): Promise<void> {
    await this.local.run([...this.ssh(["-O", "exit"])], { timeoutMs: 10_000 }).catch(() => {});
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}
