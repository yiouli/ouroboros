/** The `pixie-env` CLI: the same verbs as the MCP tools, plus admin commands (design §12.1). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir, loadConfig, parseClientConfig } from "./config.js";
import { statePaths } from "./paths.js";
import { EnvdClient, IpcError, SECRET_CALL_MS, UP_WAIT_MAX_S, WAIT_MAX_S, within, type Method, type Params } from "./protocol/ipc.js";
import type { EnvStatus } from "./protocol/types.js";
import type { Footprint, PolicyFeature } from "@pixie/env-spec";
import { bundledVersion } from "./version.js";

export const USAGE = `usage: pixie-env <command> [args]

  --version                        the envd version

  up [--name N] [--runtime R] [--project P] [--wait SECONDS] [--hold 3d] [--services A,B]
                                   bring up the env for this worktree; --services starts only those
                                   services and what they depend on
  status [ENV]                     phase, services, urls and whether the env is behind
  wait ENV [--until ready|sleeping|destroyed] [--timeout S]
  ls [--json]                      envs this token can see (also: list); --json prints them as one JSON array
  logs ENV [--service S] [--tail N] [--grep TEXT]
  exec ENV SERVICE -- ARGV...
  sql ENV [--service S] [--db D] [--write] -- QUERY   read-only unless --write
  rebuild ENV SERVICE...
  reset-data ENV
  sleep ENV | extend ENV [--hours H]
  down ENV [--wait SECONDS]        destroy the env; --wait waits until it is destroyed
  verify ENV [SCENARIO] [--gates] [--all] [--no-report]   run scenarios and print verdicts and evidence paths
  lock NAME [--wait SECONDS] [--project P] -- CMD...
                                   run CMD once this run has the turn on the project's lock NAME, a resource
                                   runs can't each have their own of; others wait (default 1800 s, then exit 75).
                                   Hosted, runs on every machine of the account take turns; on local Docker,
                                   this machine's runs. A crashed run's turn ends within 30 s

scheduled suites:
  run --name N [--ephemeral] [--ref SHA] [--wait S] [--no-reset] [--no-report] -- CMD...
                                   bring an env up, run CMD with ENV_URL_* set, collect evidence,
                                   then destroy (--ephemeral) or sleep the env, even on SIGTERM

setup:
  mcp-config [--principal P] [--ttl HOURS] [--ephemeral]
                                   print an .mcp.json entry for the MCP endpoint, and hooks; --principal
                                   mints a scoped token; with --ephemeral, the session's end puts that
                                   token's envs to sleep
  mcp-headers                                print the MCP endpoint's Authorization header as JSON (a headersHelper)
  lint [--project P]
                                   check the spec env_up would use for this worktree, without the daemon
  doctor                                     check Docker, Compose, the state dir and envd

hosted (a service that runs the environments for you):
  connect ADDRESS [--ca FILE]      point this machine at a hosted envd service, which says how to sign in to it;
                                   repos a local project names keep running on this machine
  login [--no-browser]             sign in with your account there; --no-browser prints a link and takes the code it shows

  logout                           forget this machine's tokens
  disconnect                       stop using the hosted service: remove its settings from the config
  secret set NAME [--project P]    set a secret of the worktree's project on a hosted service; it asks for the
                                   value without showing it. From a script, pipe it in instead:
                                   printf %s "$VALUE" | pixie-env secret set NAME
  secret list [--project P]        the names of the project's secrets, never their values
  secret rm NAME [--project P]

hosted, for an account:
  account status --stack NAME --region R [--aws-profile P]   the executor key your own AWS account's stack published,
                                   read with your AWS credentials, to check against the one this machine pinned

admin:
  retry ENV                        resume a failed env from its failed step
  keep ENV [--off]                 hold an env past its max_ttl, or release it
  ssh ENV [-- CMD...]              open an SSH session on a hosted environment's VM, through the service
  forward ENV ROUTE                a tcp route, such as a database, on a loopback port of this machine
  install-service                  run envd as a user service (systemd or launchd), started at login
  verify approve SCENARIO --project P [--worktree DIR]   pin a gate scenario's spec hash
  public login --control URL [--no-browser] [--ca FILE]   sign this self-hosted machine in to pixie.ai for public addresses alone
  token mint --principal P [--project P] [--envs own|all|ID,...] [--verbs agent|admin|m1,m2] [--ttl HOURS]
  audit [--env ENV] [--limit N]
  usage [--since 7d|12h]
  release PRINCIPAL

The token comes from PIXIE_ENV_TOKEN, else ~/.pixie-env/cli.token.`;

interface Parsed { args: string[]; flags: Record<string, string>; rest: string[] }

export function parseArgs(argv: string[]): Parsed {
  const out: Parsed = { args: [], flags: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      out.rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) out.flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) out.flags[k] = argv[++i]!;
      else out.flags[k] = "true";
    } else out.args.push(a);
  }
  return out;
}

/** Maps a command line to one IPC call. Exported for tests. */
export function toCall(argv: string[], cwd: string): { method: Method; params: Params[Method]; waitSeconds?: number } {
  const [cmd, ...more] = argv;
  const p = parseArgs(more);
  const env = p.args[0];
  const need = (v: string | undefined, what: string): string => {
    if (!v) throw new Error(`missing ${what}\n\n${USAGE}`);
    return v;
  };
  const num = (k: string) => (p.flags[k] !== undefined ? Number(p.flags[k]) : undefined);
  const call = <M extends Method>(method: M, params: Params[M]) => ({ method, params: params as Params[Method] });
  switch (cmd) {
    case "up":
      return call("env.up", { worktree: cwd, ...(p.flags.name ? { name: p.flags.name } : {}), ...(p.flags.runtime ? { runtime: p.flags.runtime } : {}),
        ...(p.flags.project ? { project: p.flags.project } : {}), ...(p.flags.wait ? { waitSeconds: Number(p.flags.wait) } : {}),
        ...(p.flags.hold ? { hold: p.flags.hold } : {}), ...(p.flags.services ? { services: p.flags.services.split(",").filter(Boolean) } : {}) });
    case "status":
      return call("env.status", env ? { env } : { worktree: cwd });
    case "wait":
      return call("env.wait", { env: need(env, "ENV"), until: (p.flags.until ?? "ready") as "ready", timeoutSeconds: num("timeout") ?? 600 });
    case "list":
    case "ls":
      return call("env.list", {});
    case "logs":
      return call("env.logs", { env: need(env, "ENV"), ...(p.flags.service ? { service: p.flags.service } : {}), ...(num("tail") ? { tail: num("tail")! } : {}),
        ...(p.flags.grep ? { grep: p.flags.grep } : {}) });
    case "exec":
      if (!p.rest.length) throw new Error(`exec needs -- ARGV\n\n${USAGE}`);
      return call("env.exec", { env: need(env, "ENV"), service: need(p.args[1], "SERVICE"), argv: p.rest });
    case "sql":
      if (!p.rest.length) throw new Error(`sql needs -- QUERY\n\n${USAGE}`);
      return call("env.sql", { env: need(env, "ENV"), query: p.rest.join(" "), ...(p.flags.service ? { service: p.flags.service } : {}),
        ...(p.flags.db ? { db: p.flags.db } : {}), ...(p.flags.write === "true" ? { write: true } : {}) });
    case "rebuild":
      return call("env.rebuild", { env: need(env, "ENV"), services: p.args.slice(1) });
    case "reset-data":
      return call("env.resetData", { env: need(env, "ENV") });
    case "sleep":
      return call("env.sleep", { env: need(env, "ENV") });
    case "down":
      // --wait is the CLI's own: it waits out the destroy in env.wait calls (callWaiting), as up --wait does.
      return { ...call("env.down", { env: need(env, "ENV") }), ...(p.flags.wait ? { waitSeconds: Number(p.flags.wait) } : {}) };
    case "extend":
      return call("env.extend", { env: need(env, "ENV"), ...(num("hours") ? { hours: num("hours")! } : {}) });
    case "forward":
      return call("env.forward", { env: need(env, "ENV"), route: need(p.args[1], "ROUTE") });
    case "verify":
      if (p.args[0] === "approve") {
        return call("admin.verifyApprove", { scenario: need(p.args[1], "SCENARIO"), project: need(p.flags.project, "--project"), ...(p.flags.worktree ? { worktree: p.flags.worktree } : {}) });
      }
      return call("verifier.run", { env: need(env, "ENV"), ...(p.args[1] ? { scenario: p.args[1] } : {}), ...(p.flags.gates ? { gates: true } : {}),
        ...(p.flags.all ? { all: true } : {}), ...(p.flags["no-report"] ? { report: false } : {}) });
    case "retry":
      return call("admin.retry", { env: need(env, "ENV") });
    case "public":
      if (p.args[0] !== "login") throw new Error(`public takes login\n\n${USAGE}`);
      return call("admin.publicLogin", {});
    case "keep":
      return call("admin.keep", { env: need(env, "ENV"), keep: !p.flags.off });
    case "audit":
      return call("admin.audit", { ...(p.flags.env ? { env: p.flags.env } : {}), ...(num("limit") ? { limit: num("limit")! } : {}) });
    case "usage":
      return call("admin.usage", { sinceMs: sinceMs(p.flags.since ?? "7d") });
    case "release":
      return call("admin.release", { principal: need(env, "PRINCIPAL") });
    case "token": {
      if (p.args[0] !== "mint") throw new Error(USAGE);
      const envs = p.flags.envs ?? "own";
      const verbs = p.flags.verbs ?? "agent";
      return call("admin.tokenMint", {
        scope: {
          principal: need(p.flags.principal, "--principal"),
          ...(p.flags.project ? { project: p.flags.project } : {}),
          envs: envs === "own" || envs === "all" ? envs : envs.split(","),
          verbs: verbs === "agent" || verbs === "admin" ? verbs : (verbs.split(",") as Method[]),
        },
        ...(num("ttl") ? { ttlHours: num("ttl")! } : {}),
      });
    }
    default:
      throw new Error(USAGE);
  }
}

/** `--since` as a duration (`7d`, `12h`) or a bare number of days. */
function sinceMs(v: string): number {
  const m = /^(\d+(?:\.\d+)?)([dh]?)$/.exec(v.trim());
  if (!m) throw new Error(`--since takes a duration such as 7d or 12h, not ${v}`);
  return Number(m[1]) * (m[2] === "h" ? 3_600_000 : 86_400_000);
}

/** Scripts rely on the exit code: a failed env, or a wait that ended short of its target, is a failure. */
/**
 * One CLI call, with `up --wait N` and `wait --timeout N` honoured whatever N is: the local API waits at most
 * UP_WAIT_MAX_S in env.up and WAIT_MAX_S in env.wait, so the rest is waited out in env.wait calls until the phase, a
 * failure or N seconds. Before, a longer --wait returned after 600 s without a word.
 */
export async function callWaiting(
  client: { call(method: Method, params: Params[Method], progress?: (p: { phase: string; message: string }) => void): Promise<unknown> },
  call: { method: Method; params: Params[Method]; waitSeconds?: number }, progress: (p: { phase: string; message: string }) => void, now: () => number = Date.now,
): Promise<unknown> {
  const started = now();
  const isUp = call.method === "env.up";
  const isDown = call.method === "env.down";
  const total = isUp ? (call.params as Params["env.up"]).waitSeconds : isDown ? call.waitSeconds
    : call.method === "env.wait" ? (call.params as Params["env.wait"]).timeoutSeconds : undefined;
  const until = isUp ? "ready" : isDown ? "destroyed" : call.method === "env.wait" ? (call.params as Params["env.wait"]).until : undefined;
  if (!total || !until) return client.call(call.method, call.params, progress);
  const first = isUp ? { ...(call.params as Params["env.up"]), waitSeconds: Math.min(total, UP_WAIT_MAX_S) }
    : isDown ? call.params : { ...(call.params as Params["env.wait"]), timeoutSeconds: Math.min(total, WAIT_MAX_S) };
  let st = (await client.call(call.method, first as Params[Method], progress)) as EnvStatus;
  for (;;) {
    const left = Math.floor(total - (now() - started) / 1000);
    if (st.phase === until || st.phase === "failed" || left <= 0) return st;
    st = (await client.call("env.wait", { env: st.id, until, timeoutSeconds: Math.min(left, WAIT_MAX_S) } as Params[Method], progress)) as EnvStatus;
  }
}

export function statusExitCode(call: { method: Method; params: Params[Method]; waitSeconds?: number }, s: EnvStatus): number {
  if (s.phase === "failed") return 1;
  if (call.method === "env.wait" && s.phase !== (call.params as Params["env.wait"]).until) return 1;
  if (call.method === "env.up" && (call.params as Params["env.up"]).waitSeconds && s.phase !== "ready") return 1;
  if (call.method === "env.down" && call.waitSeconds && s.phase !== "destroyed") return 1;
  return 0;
}

/** A claim as status and lint print it, such as "2 vCPUs, 6 GB memory, 30 GB disk". */
function footprintText(f: Footprint): string {
  return [f.cpus !== undefined ? `${f.cpus} vCPUs` : "", f.memoryGb !== undefined ? `${f.memoryGb} GB memory` : "", f.diskGb !== undefined ? `${f.diskGb} GB disk` : ""].filter(Boolean).join(", ");
}

export function formatStatus(s: EnvStatus): string {
  const lines = [`${s.slug}  ${s.phase}${s.behind ? " (behind)" : ""}  gen ${s.servedGeneration}/${s.generation}  ${s.runtime}`];
  if (s.size) {
    const disk = s.size.diskGb !== undefined ? `, ${s.size.diskGb} GB disk` : "";
    const runner = s.size.claims?.runner;
    lines.push(`  size ${s.size.name}${disk}${runner ? ` (claimed ${footprintText(runner)})` : s.size.diskGb !== undefined ? " (no claim)" : ""}`);
  }
  for (const [r, u] of Object.entries(s.urls)) lines.push(`  ${r.padEnd(8)} ${u}`);
  for (const svc of s.services) lines.push(`  · ${svc.name} ${svc.state}${svc.health ? ` (${svc.health})` : ""}`);
  if (s.waiting) lines.push(`  waiting: ${s.waiting}`);
  if (s.notice) lines.push(`  notice: ${s.notice}`);
  if (s.lastError) lines.push(`  error (${s.failedStep ?? "?"}): ${s.lastError.message}`);
  if (s.needsHuman) lines.push(`  needs a person: ${s.needsHuman}`);
  return lines.join("\n");
}

/** HES-R28: status's last line, naming the account this machine is signed in to; none when it isn't signed in to one. */
export function accountLine(stateDir: string): string | undefined {
  try {
    const { email, org } = parseClientConfig(readFileSync(join(stateDir, "config.yaml"), "utf8")).control;
    return email ? `  account: ${email} (${org})` : undefined;
  } catch {
    // A machine with no config, or one not connected to a hosted service, has no account to name.
    return undefined;
  }
}

export interface CliIo {
  out(s: string): void;
  err(s: string): void;
  /** A session's raw bytes, for ssh: the process's own stdin and stdout by default. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
  stdout?: NodeJS.WritableStream;
  /** Where `secret set` writes its prompt: the process's stderr by default. */
  stderr?: NodeJS.WritableStream;
}

const stdio: CliIo = { out: (s) => void process.stdout.write(s + "\n"), err: (s) => void process.stderr.write(s + "\n") };

export async function runCli(argv: string[], io: CliIo = stdio): Promise<number> {
  if (!argv.length || argv[0] === "help" || argv[0] === "--help") {
    io.out(USAGE);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "version") {
    io.out(bundledVersion ?? (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
    return 0;
  }
  if (argv[0] === "lint") return lint(parseArgs(argv.slice(1)), io);
  if (argv[0] === "doctor") return doctor(io);
  if (argv[0] === "mcp-config") return mcpConfig(parseArgs(argv.slice(1)), io);
  if (argv[0] === "mcp-headers") return mcpHeaders(io);
  if (argv[0] === "run") return runCommand(parseArgs(argv.slice(1)), io);
  if (argv[0] === "ssh") return sshCommand(parseArgs(argv.slice(1)), io);
  if (argv[0] === "install-service") return installService(parseArgs(argv.slice(1)), io);
  if (argv[0] === "connect" || argv[0] === "login" || argv[0] === "logout" || argv[0] === "disconnect") return hostedSignIn(argv[0], parseArgs(argv.slice(1)), io);
  if (argv[0] === "secret") return secretCommand(parseArgs(argv.slice(1)), io);
  if (argv[0] === "lock") return lockCommand(parseArgs(argv.slice(1)), io);
  // The sign-in runs here at the terminal; the daemon call below then starts the pixie client from it.
  if (argv[0] === "public" && argv[1] === "login") {
    const code = await publicSignIn(parseArgs(argv.slice(2)), io);
    if (code !== 0) return code;
  }
  if (argv[0] === "account") {
    const { adminCommand, adminDeps } = await import("./cli-admin.js");
    return adminCommand(argv, io, await adminDeps());
  }
  let call;
  // `ls --json` (GH-972): the env.list result as it is, for programs such as ob's service updater.
  const json = ["ls", "list"].includes(argv[0]!) && argv.includes("--json");
  try {
    call = toCall(json ? argv.filter((a) => a !== "--json") : argv, process.cwd());
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const paths = statePaths(defaultStateDir());
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err(`no token: set PIXIE_ENV_TOKEN or start envd once to create ${paths.cliToken}`);
    return 2;
  }
  const client = await connect(paths.socket, token, io);
  if (!client) return 1;
  try {
    const res = await callWaiting(client, call, (pr) => io.err(`… ${pr.phase}: ${pr.message}`));
    const isStatus = (x: unknown): x is EnvStatus => !!x && typeof x === "object" && "phase" in x && "slug" in x;
    if (isStatus(res)) {
      const account = accountLine(defaultStateDir());
      io.out(account ? `${formatStatus(res)}\n${account}` : formatStatus(res));
      return statusExitCode(call, res);
    } else if (call.method === "env.list") io.out(json ? JSON.stringify(res) : (res as EnvStatus[]).map(formatStatus).join("\n") || "no envs");
    else if (call.method === "env.exec") {
      const r = res as { code: number; stdout: string; stderr: string };
      if (r.stdout) io.out(r.stdout.replace(/\n$/, ""));
      if (r.stderr) io.err(r.stderr.replace(/\n$/, ""));
      return r.code;
    } else io.out(JSON.stringify(res, null, 2));
    return 0;
  } catch (e) {
    const err = e as IpcError;
    io.err(`${err.code ?? "error"}: ${err.message}${err.needsHuman ? `\nneeds a person: ${err.needsHuman}` : ""}`);
    return 1;
  } finally {
    client.close();
  }
}

/**
 * Reads one line from a terminal with echo off, after writing `prompt` to `out`: the value never shows on screen and
 * never lands in a command line or shell history. Enter ends it, backspace drops a character, Ctrl-C cancels and
 * Ctrl-D on an empty line answers nothing.
 */
export function readHidden(prompt: string, stdin: NonNullable<CliIo["stdin"]>, out: NodeJS.WritableStream): Promise<string> {
  out.write(prompt);
  stdin.setRawMode?.(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (then: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      out.write("\n");
      then();
    };
    const onData = (chunk: Buffer | string) => {
      // A terminal in bracketed-paste mode wraps a paste in ESC[200~ ... ESC[201~; those marks are no part of the value.
      for (const ch of chunk.toString().replace(/\u001b\[20[01]~/g, "")) {
        if (ch === "\r" || ch === "\n") return finish(() => resolve(value));
        if (ch === "\u0003") return finish(() => reject(new Error("cancelled; no secret set")));
        if (ch === "\u0004") {
          if (!value) return finish(() => resolve(""));
        } else if (ch === "\u007f" || ch === "\b") value = [...value].slice(0, -1).join("");
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** A `secret set` value: asked for with a hidden prompt on a terminal, or read whole from a pipe. */
export async function readSecretValue(name: string, io: CliIo): Promise<Buffer> {
  const stdin = io.stdin ?? process.stdin;
  if (stdin.isTTY) {
    const value = await readHidden(`${name}: `, stdin, io.stderr ?? process.stderr);
    if (!value) throw new Error(`no value given; ${name} is not set`);
    return Buffer.from(value);
  }
  const chunks: Buffer[] = [];
  for await (const c of stdin as AsyncIterable<Buffer | string>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/**
 * What `pixie-env secret` asks envd for. A value comes from a hidden prompt or stdin and never from an argument, which a shell keeps in
 * its history and `ps` shows; one trailing newline is dropped, as `echo` adds one.
 */
export function secretCall(p: Parsed, cwd: string, value: Buffer | null): { method: Method; params: Params[Method] } {
  const [op, name] = p.args;
  const where = p.flags.project ? { project: p.flags.project } : { worktree: cwd };
  const need = (): string => {
    if (!name) throw new Error(`missing NAME\n\n${USAGE}`);
    return name;
  };
  if (op === "list") return { method: "secret.list", params: where };
  if (op === "rm" || op === "remove") return { method: "secret.remove", params: { ...where, name: need() } };
  if (op === "set") {
    const n = need();
    const bytes = value ?? Buffer.alloc(0);
    const trimmed = bytes.length && bytes[bytes.length - 1] === 0x0a ? bytes.subarray(0, bytes.length - (bytes.length > 1 && bytes[bytes.length - 2] === 0x0d ? 2 : 1)) : bytes;
    if (!trimmed.length) throw new Error(`no value on stdin; run pixie-env secret set ${n} in a terminal to be asked for it, or pipe it in`);
    return { method: "secret.set", params: { ...where, name: n, value: trimmed.toString("base64") } };
  }
  throw new Error(`secret takes set, list or rm\n\n${USAGE}`);
}

/**
 * How long `pixie-env secret` waits on envd: past envd's own limit on the hosted service, so envd's answer, which
 * says what it was waiting on, comes first, and an envd that never answers still can't hang the command (GH-3).
 */
export const ENVD_WAIT_MS = SECRET_CALL_MS + 10_000;

async function secretCommand(p: Parsed, io: CliIo): Promise<number> {
  // Everything that can fail before the call is checked before a value is asked for, so nobody types a secret
  // only to see it refused: the arguments, the token and reaching envd.
  let call;
  try {
    call = secretCall(p, process.cwd(), Buffer.from(" "));
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const paths = statePaths(defaultStateDir());
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err(`no token: set PIXIE_ENV_TOKEN or start envd once to create ${paths.cliToken}`);
    return 2;
  }
  const late = () => new Error(`envd didn't answer within ${ENVD_WAIT_MS / 1000} s; its log is ${paths.log}`);
  const client = await within(connect(paths.socket, token, io), ENVD_WAIT_MS, late).catch((e: Error) => (io.err(e.message), null));
  if (!client) return 1;
  if (call.method === "secret.set") {
    try {
      call = secretCall(p, process.cwd(), await readSecretValue(p.args[1]!, io));
    } catch (e) {
      client.close();
      io.err((e as Error).message);
      return 2;
    }
  }
  try {
    const res = (await within(callWaiting(client, call, () => {}), ENVD_WAIT_MS, late)) as { project: string; name?: string; names?: string[]; removed?: boolean };
    if (call.method === "secret.list") io.out(res.names!.length ? res.names!.join("\n") : `no secrets in ${res.project}`);
    else if (call.method === "secret.remove") io.out(res.removed ? `removed ${res.name} from ${res.project}` : `${res.project} has no secret ${res.name}`);
    else io.out(`set ${res.name} in ${res.project}; environments get it from their next pixie-env up`);
    return 0;
  } catch (e) {
    const err = e as IpcError;
    io.err(`${err.code ?? "error"}: ${err.message}${err.needsHuman ? `\nneeds a person: ${err.needsHuman}` : ""}`);
    return 1;
  } finally {
    client.close();
  }
}

/** Connects to envd, or says why it can't (instead of a stack trace) and returns null. */
async function lockCommand(p: Parsed, io: CliIo): Promise<number> {
  const name = p.args[0];
  const wait = Number(p.flags.wait ?? 1800);
  if (!name || !p.rest.length || !(wait >= 0)) {
    io.err(`lock needs NAME and -- CMD\n\n${USAGE}`);
    return 2;
  }
  const { spawn } = await import("node:child_process");
  const { randomUUID } = await import("node:crypto");
  const { constants, hostname } = await import("node:os");
  const { runLocked } = await import("./lock.js");
  const paths = statePaths(defaultStateDir());
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err(`no token: set PIXIE_ENV_TOKEN or start envd once to create ${paths.cliToken}`);
    return 2;
  }
  const client = await connect(paths.socket, token, io);
  if (!client) return 1;
  const where = { ...(p.flags.project ? { project: p.flags.project } : { worktree: process.cwd() }), name, holder: randomUUID() };
  try {
    return await runLocked({
      ask: () => client.call("lock.ask", { ...where, machine: hostname() }),
      release: async () => { await client.call("lock.release", where); },
      spawn: (argv) => {
        const child = spawn(argv[0]!, argv.slice(1), { stdio: "inherit" });
        const done = new Promise<number>((resolve) => {
          child.on("error", (e) => { io.err(`lock ${name}: ${e.message}`); resolve(127); });
          child.on("close", (code, sig) => resolve(code ?? 128 + (sig ? constants.signals[sig] : 0)));
        });
        return { done, kill: (sig) => void child.kill(sig) };
      },
      onSignal: (h) => {
        process.on("SIGTERM", h);
        process.on("SIGINT", h);
        return () => { process.off("SIGTERM", h); process.off("SIGINT", h); };
      },
      every: (ms, fn) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
      log: (m) => io.err(m),
    }, { name, argv: p.rest, waitMs: wait * 1000 });
  } catch (e) {
    const err = e as IpcError;
    io.err(`${err.code ?? "error"}: ${err.message}${err.needsHuman ? `\nneeds a person: ${err.needsHuman}` : ""}`);
    return 1;
  } finally {
    client.close();
  }
}

async function connect(socket: string, token: string, io: CliIo): Promise<EnvdClient | null> {
  try {
    return await EnvdClient.connect(socket, token, "cli");
  } catch (e) {
    io.err(`cannot reach envd at ${socket}: ${(e as Error).message}`);
    return null;
  }
}

function readToken(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function lint(p: Parsed, io: CliIo): Promise<number> {
  const { loadSpec, check, claimsOf, estimateEnv } = await import("@pixie/env-spec");
  const { GitWorkspace } = await import("./agent/source.js");
  const ws = new GitWorkspace();
  try {
    const root = await ws.topLevel(process.cwd());
    // The spec env_up would use: the operator profile's projects.<p>.spec wins over the repo's (design §7.1).
    const project = await operatorProject(root, p.flags.project, ws, (r) => loadSpec({ repoRoot: r }, ws.specFs));
    const spec = await loadSpec({ repoRoot: root, ...(project?.spec ? { externalSpec: project.spec } : {}) }, ws.specFs);
    const findings = check(spec, { allow: project?.allow ?? [] });
    for (const f of findings) io.out(`${f.level.padEnd(7)} ${f.path}: ${f.message} [${f.rule}]`);
    io.out(`${spec.specPath}: ${findings.filter((f) => f.level === "error").length} errors, ${findings.filter((f) => f.level === "warning").length} warnings`);
    if (findings.some((f) => f.level === "error")) return 1;
    // What a hosted service sizes the env's VM by (docs/hosted-envd-service/auto-env-size.md).
    const fp = await ws.fingerprint(root, spec.xenv.sync.shipIgnored);
    const est = await estimateEnv(spec, ws.specFs, await ws.files(root, fp.treeId));
    for (const [name, s] of Object.entries(est.services)) io.out(`image   ${name}: about ${s.imageMb} MB${s.built ? "" : " (pulled)"}`);
    io.out(`need    ${est.need.memoryGb} GB memory, ${est.need.diskGb} GB disk`);
    for (const [name, b] of Object.entries(est.need.builds ?? {})) io.out(`build   ${name}: ${b.memoryGb} GB memory, ${b.diskGb} GB disk`);
    const claims = claimsOf(spec.xenv);
    io.out(`claim   runner: ${claims.runner ? footprintText(claims.runner) : "none"}`);
    for (const [name, f] of Object.entries(claims.builds ?? {})) io.out(`claim   build ${name}: ${footprintText(f)}`);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  }
}

/**
 * The operator profile's project for this worktree, resolved as env_up resolves it: --project, else the
 * project whose repo is this worktree's main repo, else the project the repo's own spec names.
 */
async function operatorProject(root: string, named: string | undefined, ws: { mainRepo(w: string): Promise<string>; realpath(p: string): Promise<string> },
  repoSpec: (root: string) => Promise<{ xenv: { project: string } }>): Promise<{ spec?: string; allow: readonly PolicyFeature[] } | undefined> {
  const { loadConfig } = await import("./config.js");
  const projects = Object.values(loadConfig().projects);
  if (named) return projects.find((x) => x.name === named);
  const main = await ws.mainRepo(root).catch(() => root);
  for (const x of projects) if (x.repo && (await ws.realpath(x.repo).catch(() => x.repo)) === main) return x;
  const own = await repoSpec(root).catch(() => null);
  return own ? projects.find((x) => x.name === own.xenv.project) : undefined;
}

async function doctor(io: CliIo): Promise<number> {
  const { statSync } = await import("node:fs");
  const { LocalTransport, checkDocker } = await import("./runtime/local/local-host.js");
  const { loadConfig } = await import("./config.js");
  const dir = defaultStateDir();
  const paths = statePaths(dir);
  let bad = 0;
  const check = async (name: string, fn: () => Promise<string | void> | string | void) => {
    try {
      const note = await fn();
      io.out(`ok    ${name}${note ? `: ${note}` : ""}`);
    } catch (e) {
      bad++;
      const err = e as { error?: { message: string; needsHuman?: string } } & Error;
      io.out(`FAIL  ${name}: ${err.error?.message ?? err.message}${err.error?.needsHuman ? ` (fix: ${err.error.needsHuman})` : ""}`);
    }
  };
  await check("state dir", () => {
    const mode = statSync(dir).mode & 0o777;
    if (mode & 0o077) throw new Error(`${dir} is ${mode.toString(8)}; run chmod 700 ${dir}`);
    return dir;
  });
  await check("config", () => `${Object.keys(loadConfig(dir).projects).length} projects`);
  await check("docker and compose 2.24+", () => checkDocker(new LocalTransport()));
  await check("envd", async () => {
    const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
    if (!token) throw new Error("no CLI token yet; start envd");
    const c = await EnvdClient.connect(paths.socket, token, "cli");
    try {
      await c.call("env.list", {});
    } finally {
      c.close();
    }
    return paths.socket;
  });
  return bad ? 1 : 0;
}

/** Mints a scoped agent token and prints the .mcp.json entry and hook settings that use it (design §12.2). */
/**
 * Claude Code's headersHelper for the MCP endpoint (design section 5.1): the session's scoped
 * PIXIE_ENV_TOKEN when it has one, otherwise the agent token envd writes to mcp.token at start.
 */
function mcpHeaders(io: CliIo): number {
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(statePaths(defaultStateDir()).mcpToken);
  if (!token) {
    io.err("no MCP token: start envd first");
    return 2;
  }
  io.out(JSON.stringify({ Authorization: `Bearer ${token}` }));
  return 0;
}

/**
 * An .mcp.json entry for the shared MCP endpoint and the hook settings (design section 11.3). With
 * --principal it mints a token scoped to that principal and puts it in a static header; otherwise
 * the entry asks `pixie-env mcp-headers` for the machine's agent token on each connection.
 */
async function mcpConfig(p: Parsed, io: CliIo): Promise<number> {
  const stateDir = defaultStateDir();
  const paths = statePaths(stateDir);
  const url = `http://127.0.0.1:${loadConfig(stateDir).mcp.port}/mcp`;
  // Hooks act with the session's token too: without it they fall back to the admin CLI token.
  // --ephemeral: the principal lives as long as the session, so SessionEnd sleeps its envs (design §11.3).
  const ephemeral = p.flags.ephemeral === "true";
  const print = (server: Record<string, unknown>, token?: string) => {
    const hookCommand = (event: string) => `${token ? `PIXIE_ENV_TOKEN=${token}${ephemeral && event === "session-end" ? " PIXIE_ENV_EPHEMERAL=1" : ""} ` : ""}pixie-env-hook ${event}`;
    const hook = (event: string) => [{ hooks: [{ type: "command", command: hookCommand(event) }] }];
    io.out(JSON.stringify({
      mcpServers: { "pixie-env": { type: "http", url, ...server } },
      hooks: {
        SessionStart: hook("session-start"),
        PostToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: hookCommand("post-tool-use") }] }],
        SessionEnd: hook("session-end"),
      },
    }, null, 2));
  };
  // An ephemeral session needs a principal of its own, so --ephemeral mints one like --principal.
  if (!p.flags.principal && !ephemeral) {
    print({ headersHelper: "pixie-env mcp-headers" });
    return 0;
  }
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err("no token: start envd first");
    return 2;
  }
  const client = await connect(paths.socket, token, io);
  if (!client) return 1;
  try {
    const principal = p.flags.principal ?? `session:${process.env.USER ?? "agent"}-${Date.now().toString(36)}`;
    const minted = await client.call("admin.tokenMint", { scope: { principal, envs: "own", verbs: "agent" }, ttlHours: Number(p.flags.ttl ?? 72) });
    print({ headers: { Authorization: `Bearer ${minted.token}` } }, minted.token);
    io.err(`token for ${principal} expires ${minted.expiresAt ? new Date(minted.expiresAt).toISOString() : "never"}; the server and hooks act with it`);
    return 0;
  } finally {
    client.close();
  }
}

async function runCommand(p: Parsed, io: CliIo): Promise<number> {
  if (!p.flags.name || !p.rest.length) {
    io.err(`run needs --name and -- CMD\n\n${USAGE}`);
    return 2;
  }
  const { spawn, execFile } = await import("node:child_process");
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { runSuite } = await import("./run.js");
  const paths = statePaths(defaultStateDir());
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err("no token: start envd first");
    return 2;
  }
  const client = await connect(paths.socket, token, io);
  if (!client) return 1;
  const git = (args: string[], cwd: string) => new Promise<string>((resolve, reject) =>
    execFile("git", args, { cwd }, (err, out, errOut) => (err ? reject(new Error(String(errOut).trim() || err.message)) : resolve(String(out)))));
  try {
    const r = await runSuite({
      call: (m, params) => client.call(m, params, (pr) => io.err(`… ${pr.phase}: ${pr.message}`)),
      spawn: (argv, env, cwd, signal) => new Promise((resolve) => {
        const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, ...env }, signal, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.on("data", (d) => { output += d; process.stdout.write(d); });
        child.stderr.on("data", (d) => { output += d; process.stderr.write(d); });
        child.on("error", (e) => { output += `\n${e.message}`; });
        child.on("close", (c) => resolve({ code: c ?? 1, output }));
      }),
      git,
      onSignal: (h) => {
        const f = (sig: NodeJS.Signals) => h(sig);
        process.on("SIGTERM", f);
        process.on("SIGINT", f);
        return () => { process.off("SIGTERM", f); process.off("SIGINT", f); };
      },
      writeEvidence: async (runId, files) => {
        const dir = join(paths.evidence, runId);
        for (const [rel, content] of Object.entries(files)) {
          await mkdir(dirname(join(dir, rel)), { recursive: true, mode: 0o700 });
          await writeFile(join(dir, rel), content, { mode: 0o600 });
        }
        return dir;
      },
      reportStatus: async (worktree, sha, context, state, description) => {
        const repo = (await git(["remote", "get-url", "origin"], worktree)).trim().replace(/^.*github\.com[:/]/, "").replace(/\.git$/, "");
        await new Promise<void>((resolve, reject) => execFile("gh", ["api", "--method", "POST", `repos/${repo}/statuses/${sha}`, "-f", `state=${state}`,
          "-f", `context=${context}`, "-f", `description=${description.slice(0, 140)}`], (err, _o, e) => (err ? reject(new Error(String(e))) : resolve())));
        return `${repo}@${sha.slice(0, 12)}:${context}`;
      },
      log: (m) => io.err(m),
      now: () => Date.now(),
      tmpdir: () => mkdtemp(join(tmpdir(), "pixie-run-")),
    }, {
      worktree: process.cwd(), name: p.flags.name, ephemeral: p.flags.ephemeral === "true", argv: p.rest,
      ...(p.flags.ref ? { ref: p.flags.ref } : {}),
      ...(p.flags.wait ? { waitSeconds: Number(p.flags.wait) } : {}), resetData: p.flags["no-reset"] !== "true", report: p.flags["no-report"] !== "true",
    });
    io.err(`run ${p.flags.name}: exit ${r.code}; env ${r.phase || "not created"}${r.bundlePath ? `; evidence ${r.bundlePath}` : ""}${r.status ? `; status ${r.status}` : ""}`);
    return r.code;
  } finally {
    client.close();
  }
}

/** Writes the systemd user unit (Linux) or launchd agent (macOS) that keeps envd running (T13). */
async function installService(p: Parsed, io: CliIo): Promise<number> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { serviceUnit } = await import("./service.js");
  const envd = p.flags.envd ?? fileURLToPath(new URL("./bin/envd.js", import.meta.url));
  const platform = (p.flags.platform ?? process.platform) as NodeJS.Platform;
  const unit = serviceUnit(platform, { node: process.execPath, envd, stateDir: defaultStateDir(), home: homedir(), ...(process.env.PATH ? { path: [...new Set(process.env.PATH.split(":").filter(Boolean))].join(":") } : {}) });
  const target = platform === "darwin" ? join(homedir(), "Library/LaunchAgents", unit.name) : join(homedir(), ".config/systemd/user", unit.name);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, unit.content, { mode: 0o644 });
  io.out(`wrote ${target}`);
  io.out(platform === "darwin" ? `start it: launchctl bootstrap gui/$(id -u) ${target}` : "start it: systemctl --user daemon-reload && systemctl --user enable --now pixie-envd");
  return 0;
}

/** `pixie-env ssh ENV`: the way onto a hosted environment's VM; this machine's own envs run on its Docker. */
async function sshCommand(p: Parsed, io: CliIo): Promise<number> {
  const env = p.args[0];
  if (!env) {
    io.err(`ssh needs ENV\n\n${USAGE}`);
    return 2;
  }
  const { configMode } = await import("./config.js");
  if (configMode(defaultStateDir()) === "client") return hostedSsh(env, p.rest, io);
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const paths = statePaths(defaultStateDir());
  const token = process.env.PIXIE_ENV_TOKEN ?? readToken(paths.cliToken);
  if (!token) {
    io.err("no token: start envd first");
    return 2;
  }
  const client = await connect(paths.socket, token, io);
  if (!client) return 1;
  let st: EnvStatus;
  try {
    st = (await client.call("env.status", { env })) as EnvStatus;
  } finally {
    client.close();
  }
  // An environment of the hosted service, which this machine also serves, is reached through the relay.
  if (!existsSync(join(paths.envs, st.id)) && loadConfig(defaultStateDir()).hosted) return hostedSsh(env, p.rest, io);
  io.err(`${st.slug} runs on this machine's ${st.runtime}; ssh is for a hosted service's environments (use pixie-env exec)`);
  return 2;
}

/** `connect`, `login` and `logout` (design §13.3): the client config and this machine's keys and tokens. */
/** What a sign-in needs from the terminal: the keychain, a browser to open, or a person to paste the code. */
async function signInDeps(io: CliIo, stateDir: string) {
  const { osKeychain } = await import("./local/keychain.js");
  const keychain = osKeychain(stateDir);
  return { keychain, now: Date.now, log: (m: string) => io.err(m), openBrowser: async (url: string) => {
    const { spawn } = await import("node:child_process");
    io.err(`If no browser opens, visit:\n  ${url}`);
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  },
  // A machine with no browser: the person opens the link anywhere, and pastes the code its last page shows.
  readCode: async (url: string) => {
    io.err(`Open this link on any device, sign in, and paste the code it shows here:\n  ${url}`);
    const { createInterface } = await import("node:readline");
    const rl = createInterface({ input: io.stdin ?? process.stdin });
    try {
      for await (const line of rl) if (line.trim()) return line.trim();
      throw new Error("no code was pasted");
    } finally {
      rl.close();
    }
  } };
}

/**
 * `pixie-env public login --control URL` (design §9.5): signs this self-hosted machine in to pixie.ai for public
 * addresses alone, here at the terminal, and registers its connector; then asks the running daemon to start the pixie
 * client from it.
 */
async function publicSignIn(p: Parsed, io: CliIo): Promise<number> {
  const { readFileSync: read, mkdirSync } = await import("node:fs");
  const { publicLogin } = await import("./local/public-login.js");
  const control = p.flags.control;
  if (!control || !/^https?:\/\//.test(control)) {
    io.err(`public login needs pixie.ai's address: --control https://envd.pixie.ai\n\n${USAGE}`);
    return 2;
  }
  const stateDir = defaultStateDir();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    const ca = p.flags.ca ? read(p.flags.ca, "utf8") : undefined;
    const r = await publicLogin(stateDir, { control, ...(ca ? { ca } : {}), ...(p.flags["no-browser"] === "true" ? { noBrowser: true } : {}) }, await signInDeps(io, stateDir));
    io.err(`signed in to pixie.ai for public addresses: connector ${r.connector}, addresses under ${r.domain}`);
    return 0;
  } catch (e) {
    io.err(`public login: ${(e as Error).message}`);
    return 1;
  }
}

async function hostedSignIn(cmd: "connect" | "login" | "logout" | "disconnect", p: Parsed, io: CliIo): Promise<number> {
  const { readFileSync: read } = await import("node:fs");
  const { join: pjoin } = await import("node:path");
  const { parseClientConfig } = await import("./config.js");
  const signIn = await import("./local/login.js");
  const stateDir = defaultStateDir();
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const deps = await signInDeps(io, stateDir);
  const keychain = deps.keychain;
  try {
    if (cmd === "connect") {
      const address = p.args[0];
      if (!address || !/^https?:\/\//.test(address)) {
        io.err(`connect needs the service's address, such as https://envd.example\n\n${USAGE}`);
        return 2;
      }
      const ca = p.flags.ca ? read(p.flags.ca, "utf8") : undefined;
      const r = await signIn.connectService(stateDir, { control: address, ...(ca ? { ca } : {}) }, deps);
      io.out(`connected to ${address}: wrote ${r.config}; this machine's relay key is ${r.machineKey} (${keychain.kind} keychain). Next: pixie-env login`);
      return 0;
    }
    if (cmd === "logout") {
      await signIn.logout(keychain, stateDir);
      io.out("signed out");
      return 0;
    }
    if (cmd === "disconnect") {
      const was = signIn.disconnectService(stateDir);
      if (!was) {
        io.out("this machine isn't connected to a hosted service");
        return 0;
      }
      io.out(`disconnected from ${was}; envd stops using it when it restarts`);
      return 0;
    }
    const cfg = parseClientConfig(read(pjoin(stateDir, "config.yaml"), "utf8"));
    const r = await signIn.login(stateDir, cfg, { noBrowser: p.flags["no-browser"] === "true" }, deps);
    const org = parseClientConfig(read(pjoin(stateDir, "config.yaml"), "utf8")).control.org;
    io.out(`signed in to ${org} as ${r.email ? `${r.email} (machine ${r.machineId})` : `machine ${r.machineId}`}`);
    return 0;
  } catch (e) {
    io.err(`${cmd}: ${(e as Error).message}`);
    return 1;
  }
}

/**
 * RLY-19: hosted, `pixie-env ssh` reaches the environment's VM through the relay: the account executor, which holds
 * the env's key and pinned host key, opens the SSH session, under an admin's grant.
 */
async function hostedSsh(env: string, argv: string[], io: CliIo): Promise<number> {
  const { readFileSync: read } = await import("node:fs");
  const { join: pjoin } = await import("node:path");
  const { parseClientConfig } = await import("./config.js");
  const { osKeychain } = await import("./local/keychain.js");
  const { Credentials, relayKey } = await import("./local/login.js");
  const { HttpControl } = await import("./local/http-control.js");
  const { RelayClient } = await import("./relay/client.js");
  const { dialSession } = await import("./relay/ws.js");
  const stateDir = defaultStateDir();
  const cfg = parseClientConfig(read(pjoin(stateDir, "config.yaml"), "utf8"));
  const keychain = osKeychain(stateDir);
  const creds = new Credentials(cfg, { keychain, now: Date.now });
  const key = await relayKey(keychain);
  if (!key) { io.err("this machine has no relay key: run pixie-env connect"); return 2; }
  const control = new HttpControl({ url: cfg.control.url, session: () => creds.session(), ...(cfg.ca ? { ca: cfg.ca } : {}) });
  const { ExecutorPins } = await import("./local/pins.js");
  const pins = new ExecutorPins(pjoin(stateDir, "config.yaml"));
  const relay = new RelayClient({ control, key, pinned: () => pins.pinned(), now: Date.now, sawKey: (id: string, fp: string) => pins.saw(id, fp),
    dial: async (broker, id) => dialSession(broker, id, await creds.session(), cfg.ca ? { ca: cfg.ca } : {}) });
  try {
    const rec = await control.find(env);
    if (!rec) { io.err(`no environment ${env}`); return 1; }
    const s = await relay.ssh(rec.id, rec.target, argv);
    const stdin = io.stdin ?? process.stdin, stdout = io.stdout ?? process.stdout;
    const tty = !!stdin.isTTY && !!stdin.setRawMode;
    if (tty) stdin.setRawMode!(true);
    stdin.pipe(s);
    s.pipe(stdout, { end: false });
    // The session ends when the remote side does, whatever is left of stdin.
    s.on("end", () => s.end());
    return await new Promise<number>((resolve) => {
      s.on("close", () => {
        if (tty) stdin.setRawMode!(false);
        stdin.unpipe(s);
        stdin.pause();
        resolve(/^exit (\d+)$/.test(s.remoteError ?? "") ? Number(/\d+/.exec(s.remoteError!)![0]) : s.remoteError ? 255 : 0);
      });
    });
  } catch (e) {
    const err = e as IpcError;
    io.err(`${err.code ?? "error"}: ${err.message}${err.needsHuman ? `\nneeds a person: ${err.needsHuman}` : ""}`);
    return 1;
  } finally {
    await relay.stop();
  }
}
