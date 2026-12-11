/**
 * The heavy-run queue (docs/command-center/shared-resource-queue.md on ob-records): builds, suites, environments
 * and evals from parallel sessions take turns on the machine instead of running it out of memory. The command
 * center holds the queue: a request goes to it, it answers approved or waiting with the holder and the place in
 * line, and a waiting request's long poll returns as soon as its turn comes. A holder whose process exits leaves
 * the line. Without a command center set up on the machine there is no queue and the work runs directly.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { commandCenterPaths, commandCenterPort } from "./services.js";

export interface Holder { pid: number; label: string; repo: string; session: string | null; at: string }
type Answer = { id: string; state: "granted" } | { id: string; state: "waiting"; ahead: number; holder: Holder } | { id: string; state: "gone" };

/** Exit code when `--wait` passes before the turn comes (EX_TEMPFAIL). */
export const WAIT_EXPIRED = 75;
/** Exit code when the command center is set up but doesn't answer (EX_UNAVAILABLE). */
export const UNAVAILABLE = 69;
/** The longest one long poll waits; a signal to a waiting run is handled once it returns. */
const POLL_S = 5;

export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

export class CommandCenterSilent extends Error {}

/** Whether this machine has the command center set up: only then is there a queue. */
export const queueHere = (env: NodeJS.ProcessEnv = process.env): boolean => existsSync(commandCenterPaths(env).config);

/** One HTTP call in a child node, so ob's synchronous callers can wait on it: prints the body, or exits nonzero. */
const FETCH = `const [m, u, b, t] = process.argv.slice(1);
fetch(u, { method: m, headers: b ? { "content-type": "application/json" } : {}, body: b || undefined, signal: AbortSignal.timeout(Number(t) * 1000) })
  .then(async (r) => { if (!r.ok) process.exit(2); process.stdout.write(await r.text()); })
  .catch(() => process.exit(1));`;

function call(env: NodeJS.ProcessEnv, method: string, path: string, body?: object, maxS = 5): unknown {
  const base = `http://127.0.0.1:${commandCenterPort(env)}`;
  const r = spawnSync(process.execPath, ["-e", FETCH, method, `${base}/api/queue${path}`, body === undefined ? "" : JSON.stringify(body), String(maxS)], { encoding: "utf8" });
  if (r.status === 0) { try { return JSON.parse(r.stdout); } catch { /* not the queue's answer */ } }
  throw new CommandCenterSilent(`the command center isn't answering at ${base}, and it holds this machine's queue of heavy runs: start it with /ob:command-center, then run this again`);
}

interface Wait { label: string; repo: string; waitS?: number; say: (s: string) => void; env?: NodeJS.ProcessEnv }

const heldSeconds = (h: Holder) => Math.max(0, Math.round((Date.now() - Date.parse(h.at)) / 1000));

/**
 * Requests a turn and waits for it. Returns the request's id once granted, or null when `waitS` passes first,
 * having left the line. Says where the request stands each time that changes.
 */
function acquire(w: Wait): string | null {
  const env = w.env ?? process.env;
  const started = Date.now();
  const end = w.waitS === undefined ? Infinity : started + w.waitS * 1000;
  const ask = { pid: process.pid, label: w.label, repo: w.repo, ...(env.CLAUDE_CODE_SESSION_ID ? { session: env.CLAUDE_CODE_SESSION_ID } : {}) };
  let said = "";
  let a = call(env, "POST", "/requests", ask) as Answer;
  for (;;) {
    // A command center that restarted has lost the line: join it again.
    if (a.state === "gone") a = call(env, "POST", "/requests", ask) as Answer;
    if (a.state === "granted") break;
    if (a.state === "waiting") {
      const line = `ob queue: waiting: ${a.ahead} ahead, ${a.holder.label} holds it (pid ${a.holder.pid}, ${heldSeconds(a.holder)} s)`;
      const key = `${a.ahead} ${a.holder.pid} ${a.holder.at}`;
      if (key !== said) w.say(line);
      said = key;
      const left = end - Date.now();
      if (left <= 0) { release(env, a.id); return null; }
      const wait = Math.max(1, Math.min(POLL_S, Math.ceil(left / 1000)));
      a = call(env, "GET", `/requests/${a.id}?wait=${wait}`, undefined, wait + 5) as Answer;
    }
  }
  const waited = Math.round((Date.now() - started) / 1000);
  w.say(said ? `ob queue: approved after ${waited} s: running ${w.label}` : `ob queue: approved: running ${w.label}`);
  return a.id;
}

/** Leaves the line, or ends the turn: the next request is granted. */
function release(env: NodeJS.ProcessEnv, id: string): void {
  try { call(env, "DELETE", `/requests/${id}`); } catch { /* the holder's exit frees the turn anyway */ }
}

/** Runs `fn` in its turn; the turn ends when it returns or throws. */
export function withLockSync<T>(w: Wait, fn: () => T): T {
  const env = w.env ?? process.env;
  if (!queueHere(env)) return fn();
  const id = acquire(w)!;
  try { return fn(); } finally { release(env, id); }
}

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const SIGNAL_NUMBERS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/**
 * `ob queue run [--label <text>] [--wait <s>] -- <command> [<args>...]`: the command's exit code, 75 when --wait
 * passes first, 69 when the command center doesn't answer, 64 for bad arguments.
 */
export async function queueRun(args: string[], repo: string, say: (s: string) => void, usage: () => void): Promise<number> {
  const dash = args.indexOf("--");
  const opts = dash < 0 ? args : args.slice(0, dash);
  const command = dash < 0 ? [] : args.slice(dash + 1);
  let label: string | undefined;
  let waitS: number | undefined;
  for (let i = 0; i < opts.length; i++) {
    if (opts[i] === "--label" && opts[i + 1]) label = opts[++i];
    else if (opts[i] === "--wait" && /^\d+(\.\d+)?$/.test(opts[i + 1] ?? "")) waitS = Number(opts[++i]);
    else { usage(); return 64; }
  }
  if (!command.length) { usage(); return 64; }
  label ??= command.join(" ").slice(0, 80);

  let child: ReturnType<typeof spawn> | undefined;
  let id: string | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (child && child.exitCode === null) child.kill(sig);
    if (id) release(process.env, id);
    process.exit(128 + (SIGNAL_NUMBERS[sig] ?? 15));
  };
  for (const sig of SIGNALS) process.on(sig, onSignal);
  try {
    if (queueHere()) {
      try { id = acquire({ label, repo, waitS, say }); } catch (e) {
        if (e instanceof CommandCenterSilent) { say(`ob: ${e.message}`); return UNAVAILABLE; }
        throw e;
      }
      if (!id) return WAIT_EXPIRED;
    }
    return await new Promise<number>((resolve) => {
      child = spawn(command[0]!, command.slice(1), { stdio: "inherit", env: process.env });
      child.on("error", (e) => { say(`ob: ${command[0]}: ${e.message}`); resolve(127); });
      child.on("close", (code, signal) => resolve(code ?? 128 + (signal ? SIGNAL_NUMBERS[signal] ?? 15 : 0)));
    });
  } finally {
    if (id) release(process.env, id);
    for (const sig of SIGNALS) process.off(sig, onSignal);
  }
}

export interface QueueView { holder: Holder | null; waiting: Holder[] }

/** The holder and the waiters in order, from the command center. */
export const queueView = (env: NodeJS.ProcessEnv = process.env): QueueView => call(env, "GET", "") as QueueView;

/** `ob queue status [--json]`: the holder and the waiters in order, or free. */
export function queueStatus(json: boolean): string {
  if (!queueHere()) return json ? JSON.stringify({ state: "off" }) : "off: no command center is set up on this machine, so heavy runs aren't queued";
  const view = queueView();
  if (json) return JSON.stringify(view.holder ? { state: "held", ...view.holder, waiting: view.waiting } : { state: "free" });
  if (!view.holder) return "free";
  const h = view.holder;
  const held = `held by ${h.label} (pid ${h.pid}, since ${h.at}, from ${h.repo})`;
  return view.waiting.length ? `${held}\nwaiting: ${view.waiting.map((w) => w.label).join(", ")}` : held;
}
