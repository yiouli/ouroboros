/**
 * The agent command (docs/ouroboros/implementation.md, section 12.5): the command line of the
 * profile's `verification.agent_command`, which the `agent` runner, its second judge and the clip
 * judge all start. The run core starts no particular agent: it runs this command line with one JSON
 * request on standard input and reads one JSON object from standard output.
 *
 * An agent's call sends `{ brief, steps, mcp: <file>, outDir }` and reads
 * `{ verdict, steps: [{ id, account }] }`. A judge's call sends `{ brief, files, mcp: null, outDir }`
 * and reads `{ verdict: "yes" | "no", why }`; `mcp: null` means the agent gets no tools.
 *
 * A command that does not start, exits with a code other than 0, or prints something that is not
 * one JSON object throws an error that says which, with the last line it wrote to standard error.
 */
import { spawn } from "node:child_process";
import type { RunContext } from "./run.js";

/** A call of the agent command that gave no answer. */
export class AgentCommandError extends Error {}

export interface AgentCommandOptions {
  /** The folder the command runs in. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** How long the call may take; none when absent, since the run's own limit ends it through `signal`. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** How long a judge's call may take when its caller names no limit. */
export const JUDGE_TIMEOUT_MS = 600_000;

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.slice(0, 300) ?? "";

/** Runs the agent command with one request and returns the JSON object it answered. */
export function askAgent(command: string[], request: Record<string, unknown>, o: AgentCommandOptions): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    if (!command.length) { fail(new AgentCommandError("verification.agent_command is empty, so there is no agent to start")); return; }
    const child = spawn(command[0]!, command.slice(1), { cwd: o.cwd, env: o.env ?? process.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    child.stdout.on("data", (b: Buffer) => { stdout += b.toString("utf8"); });
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString("utf8"); });
    child.stdin.on("error", () => { /* the command did not read its request */ });
    child.stdin.end(JSON.stringify(request));
    const stop = () => killGroup(child.pid);
    const timer = o.timeoutMs !== undefined ? setTimeout(() => { timedOut = true; stop(); }, o.timeoutMs) : undefined;
    o.signal?.addEventListener("abort", stop, { once: true });
    const finish = (code: number | null, notStarted?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener("abort", stop);
      const name = command[0]!;
      if (o.signal?.aborted) { fail(o.signal.reason instanceof Error ? o.signal.reason : new Error("stopped")); return; }
      if (notStarted) { fail(new AgentCommandError(`the agent command ${name} did not start: ${notStarted}`)); return; }
      if (timedOut) { fail(new AgentCommandError(`the agent command ${name} did not answer within ${Math.round((o.timeoutMs ?? 0) / 1000)} s`)); return; }
      const said = lastLine(stderr);
      if (code !== 0) { fail(new AgentCommandError(`the agent command ${name} exited with ${code ?? "a signal"}${said ? `: ${said}` : ""}`)); return; }
      let doc: unknown;
      try { doc = JSON.parse(stdout); } catch { doc = undefined; }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) { fail(new AgentCommandError(`the agent command ${name} answered with output that is not one JSON object${said ? `: ${said}` : ""}`)); return; }
      done(doc as Record<string, unknown>);
    };
    child.on("error", (e) => finish(127, e.message));
    child.on("close", (code) => finish(code));
  });
}

/**
 * `RunContext.judge`, answered by the agent command: a judge's brief, the files it reads, and no
 * tools. A verdict that is neither `yes` nor `no` throws, so a caller never takes a judge that
 * said nothing for one that agreed.
 */
export function judgeWith(command: string[], o: { cwd: string; outDir: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): RunContext["judge"] {
  return async (brief, files) => {
    const a = await askAgent(command, { brief, files, mcp: null, outDir: o.outDir }, { cwd: o.cwd, timeoutMs: o.timeoutMs ?? JUDGE_TIMEOUT_MS, ...(o.env ? { env: o.env } : {}) });
    if (a.verdict !== "yes" && a.verdict !== "no") throw new AgentCommandError(`the judge answered with a verdict that is neither yes nor no: ${JSON.stringify(a.verdict)}`);
    return { verdict: a.verdict, why: typeof a.why === "string" ? a.why : "" };
  };
}
