/**
 * The targets a case runs against (docs/ouroboros/implementation.md, section 12.5): a `worktree`
 * runs commands in a checkout, a `process` starts the component and waits for it to be ready, and
 * a `url` points at something already running, where no command can run. An `environment` target
 * comes from a provider, outside this package.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ExecOptions, ExecResult, RunTarget } from "./run.js";

export interface WorktreeTargetOptions {
  name?: string;
  /** The checkout the case's paths resolve against. */
  root: string;
  /** Where commands run, from the root. */
  cwd?: string;
  /** Added to every command's environment, the case's settings among them. */
  env?: Record<string, string>;
  /** The folder `HOME` points at, so a command never reads or writes the person's own. */
  home?: string;
}

const KILL_GRACE_MS = 2000;

/** Kills a process and everything it started, which share its process group. */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* already gone */ } }
}

/** Spawns one command in its own process group, gathers its output, and kills the group at its timeout or abort. */
export function spawnCommand(argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve) => {
    if (!argv.length) { resolve({ code: 127, stdout: "", stderr: "", notStarted: "the command is empty" }); return; }
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    child.stdout.on("data", (b: Buffer) => { stdout += b.toString("utf8"); });
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString("utf8"); });
    const stop = () => { killGroup(child.pid, "SIGTERM"); setTimeout(() => { if (!done) killGroup(child.pid, "SIGKILL"); }, KILL_GRACE_MS).unref(); };
    const timer = timeoutMs !== undefined ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs) : undefined;
    const onAbort = () => { timedOut = true; stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (r: ExecResult) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    child.on("error", (e) => finish({ code: 127, stdout, stderr, notStarted: e.message }));
    child.on("close", (code, sig) => finish({ code: code ?? (sig ? 128 : 1), stdout, stderr, ...(timedOut ? { timedOut } : {}) }));
  });
}

function execIn(base: string, env: Record<string, string>, home: string | undefined) {
  return (argv: string[], opts: ExecOptions = {}) => spawnCommand(
    argv, opts.cwd ?? base,
    { ...process.env, ...env, ...(home ? { HOME: home } : {}), ...(opts.env ?? {}) },
    opts.timeoutMs, opts.signal,
  );
}

/** Commands run locally in the root joined with the target's `cwd`. */
export function worktreeTarget(o: WorktreeTargetOptions): RunTarget {
  return {
    name: o.name ?? "worktree", kind: "worktree", root: o.root, urls: {},
    exec: execIn(join(o.root, o.cwd ?? ""), o.env ?? {}, o.home),
    logs: async () => ({}),
    stop: async () => {},
  };
}

export interface ProcessTargetOptions extends WorktreeTargetOptions {
  /** The command that starts the component. */
  start: string[];
  /** An address that must answer below 500, or text the process must print; and how long to wait. */
  ready: { http?: string; line?: string; withinMs: number };
  urls?: Record<string, string>;
  /** How often the ready check is tried. */
  pollMs?: number;
}

/** A `worktree` that first starts the component, waits until it is ready, and kills its process group in `stop()`. */
export function processTarget(o: ProcessTargetOptions): RunTarget {
  const base = worktreeTarget({ ...o, name: o.name ?? "process" });
  let child: ReturnType<typeof spawn> | undefined;
  let output = "";
  let exited: number | null | undefined;
  const lines: { at: number; text: string }[] = [];
  return {
    ...base, kind: "process", urls: o.urls ?? {},
    async start(signal) {
      const cwd = join(o.root, o.cwd ?? "");
      child = spawn(o.start[0]!, o.start.slice(1), { cwd, env: { ...process.env, ...(o.env ?? {}), ...(o.home ? { HOME: o.home } : {}) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const take = (b: Buffer) => { const t = b.toString("utf8"); output += t; for (const l of t.split("\n")) if (l) lines.push({ at: Date.now(), text: l }); };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      let spawnError: string | undefined;
      child.on("error", (e) => { spawnError = e.message; });
      child.on("exit", (code) => { exited = code; });
      const deadline = Date.now() + o.ready.withinMs;
      const what = o.ready.http ? `${o.ready.http} to answer below 500` : `the line "${o.ready.line}"`;
      for (;;) {
        if (spawnError) throw new Error(`${o.start.join(" ")} did not start: ${spawnError}`);
        if (exited !== undefined) throw new Error(`${o.start.join(" ")} exited with ${exited} before it was ready`);
        if (o.ready.line !== undefined && output.includes(o.ready.line)) return;
        if (o.ready.http) {
          try {
            const res = await fetch(o.ready.http, { signal: AbortSignal.timeout(Math.max(100, Math.min(2000, deadline - Date.now()))) });
            await res.arrayBuffer();
            if (res.status < 500) return;
          } catch { /* not listening yet */ }
        }
        if (signal.aborted) throw new Error(`stopped while waiting for ${what}`);
        if (Date.now() >= deadline) throw new Error(`waited ${Math.round(o.ready.withinMs / 1000)} s for ${what}, and it never was`);
        await new Promise((r) => setTimeout(r, o.pollMs ?? 250));
      }
    },
    async logs(since, until) {
      const kept = lines.filter((l) => l.at >= since.getTime() && l.at <= until.getTime()).map((l) => l.text);
      return { [o.name ?? "process"]: kept.join("\n") };
    },
    async stop() {
      if (!child || exited !== undefined) return;
      const c = child;
      const gone = new Promise<void>((r) => c.once("exit", () => r()));
      killGroup(c.pid, "SIGTERM");
      const timer = setTimeout(() => killGroup(c.pid, "SIGKILL"), KILL_GRACE_MS);
      await gone;
      clearTimeout(timer);
    },
  };
}

/** Something already running at known addresses. A command can't run on it. */
export function urlRunTarget(o: { name?: string; root: string; urls: Record<string, string> }): RunTarget {
  return {
    name: o.name ?? "url", kind: "url", root: o.root, urls: o.urls,
    exec: async () => { throw new Error("exec is not available on a url target"); },
    logs: async () => ({}),
    stop: async () => {},
  };
}
