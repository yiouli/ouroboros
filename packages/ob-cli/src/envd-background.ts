/**
 * envd on Linux with no user service manager (GH-941): a container, or WSL without systemd, has no `systemctl`, or
 * one that can't reach a user manager. There `ob tools ensure envd` and `ob envd restart` run envd as a background
 * process instead, started from the unit file `pixie-env install-service` writes, so the unit stays the one record
 * of which envd build runs and with what environment. envd writes its process id to `<state>/envd.pid`, which is how
 * the background envd is found again to be checked or stopped.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Blocks this process for `ms`, since the callers run synchronously. */
export const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const STOP_WAIT_MS = 30_000;

/** Whether `systemctl --user` reaches a user service manager: false with no systemctl, or "Failed to connect to bus". */
export function userSystemd(): boolean {
  const r = spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 10_000 });
  return r.status === 0;
}

/** The unit's start line, split on spaces as `pixie-env install-service` writes it, and its `Environment=` values. */
function unitCommand(unitText: string): { argv: string[]; env: Record<string, string> } | undefined {
  const env: Record<string, string> = {};
  let argv: string[] | undefined;
  for (const raw of unitText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("ExecStart=")) argv = line.slice("ExecStart=".length).trim().split(/\s+/).filter(Boolean);
    else if (line.startsWith("Environment=")) {
      const v = line.slice("Environment=".length).trim().replace(/^"(.*)"$/, "$1");
      const eq = v.indexOf("=");
      if (eq > 0) env[v.slice(0, eq)] = v.slice(eq + 1);
    }
  }
  return argv?.length ? { argv, env } : undefined;
}

function readUnit(unit: string): { argv: string[]; env: Record<string, string> } {
  const cmd = unitCommand(readFileSync(unit, "utf8"));
  if (!cmd) throw new Error(`${unit} has no ExecStart line`);
  return cmd;
}

/** envd's state folder for a unit: its PIXIE_ENV_HOME, else this process's, else ~/.pixie-env. */
const stateFor = (env: Record<string, string>): string => env.PIXIE_ENV_HOME ?? process.env.PIXIE_ENV_HOME ?? join(process.env.HOME || homedir(), ".pixie-env");

/** Whether a process runs: it exists and, where /proc shows it, is not a zombie its parent has yet to reap. */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") return false; }
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
}

/** The background envd's process id, when `envd.pid` names a live process whose command line is envd's. */
export function backgroundPid(unit: string): number | undefined {
  let state: string;
  try { state = stateFor(readUnit(unit).env); } catch { return undefined; }
  let pid: number;
  try { pid = Number(readFileSync(join(state, "envd.pid"), "utf8").trim()); } catch { return undefined; }
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return undefined;
  // A stale file can name a process id the system has since given to something else.
  try { if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("envd")) return undefined; } catch { /* no /proc: trust the id */ }
  return pid;
}

/** Stops the background envd, if one runs: SIGTERM, then SIGKILL after 30 s, as the unit's TimeoutStopSec does. */
function stopBackground(unit: string): void {
  const pid = backgroundPid(unit);
  if (pid === undefined) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  const end = Date.now() + STOP_WAIT_MS;
  while (alive(pid) && Date.now() < end) sleep(100);
  if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}

/**
 * Stops the background envd, if one runs, and starts the unit's ExecStart as a detached process with the unit's
 * environment, its output appended to `<state>/envd.stderr.log`. Returns the state folder whose socket it answers on.
 */
export function restartBackground(unit: string): string {
  const { argv, env } = readUnit(unit);
  const state = stateFor(env);
  stopBackground(unit);
  mkdirSync(state, { recursive: true });
  const log = openSync(join(state, "envd.stderr.log"), "a");
  try {
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", log, log], env: { ...process.env, ...env }, cwd: state });
    child.unref();
  } finally {
    closeSync(log);
  }
  return state;
}

/** Whether envd answers on `<state>/envd.sock`, checked from a separate process, since the callers wait synchronously. */
export function answering(state: string): boolean {
  const sock = join(state, "envd.sock");
  if (!existsSync(sock)) return false;
  const r = spawnSync(process.execPath, ["-e", `const s = require("node:net").connect(process.argv[1]); s.on("connect", () => { s.end(); process.exit(0); }); s.on("error", () => process.exit(1)); setTimeout(() => process.exit(1), 2000);`, sock], { timeout: 5_000 });
  return r.status === 0;
}

/** Waits up to `ms` for envd to answer on its socket. */
export function waitAnswering(state: string, ms: number): boolean {
  const end = Date.now() + ms;
  while (!answering(state)) {
    if (Date.now() >= end) return false;
    sleep(250);
  }
  return true;
}
