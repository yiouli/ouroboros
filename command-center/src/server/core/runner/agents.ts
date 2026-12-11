/* oxlint-disable no-restricted-imports */
import { execFile } from "node:child_process";
import type { RunningAgent } from "./SessionRunner.ts";

const AGENTS_TIMEOUT_MS = 5000;

/**
 * Every session in `claude agents --json` output (design §13.2): a terminal's, with its pid, and a
 * `claude --bg` session's, with none. An entry with no `kind` is interactive. An interactive entry
 * is busy unless its `status` is `idle`, so a terminal waiting on its person mid-turn is busy; a
 * background one unless its `state` is `done`.
 */
export const parseAgents = (stdout: string): RunningAgent[] => {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((a: unknown): RunningAgent[] => {
    if (typeof a !== "object" || a === null) return [];
    if (!("sessionId" in a) || typeof a.sessionId !== "string") return [];
    const kind = "kind" in a && a.kind === "background" ? "background" : "interactive";
    const busy =
      kind === "background"
        ? !("state" in a && a.state === "done")
        : !("status" in a && a.status === "idle");
    return [
      {
        sessionId: a.sessionId,
        // `claude stop` takes the entry's `id`; Claude Code makes it from the session id's start.
        shortId: "id" in a && typeof a.id === "string" ? a.id : a.sessionId.slice(0, 8),
        pid: "pid" in a && typeof a.pid === "number" ? a.pid : null,
        name: "name" in a && typeof a.name === "string" ? a.name : null,
        cwd: "cwd" in a && typeof a.cwd === "string" ? a.cwd : null,
        kind,
        busy,
      },
    ];
  });
};

/** The sessions `claude agents --json` lists as running; none when it fails. */
export const listAgents = (claudeCommand: string) => (): Promise<RunningAgent[]> =>
  new Promise((resolve) => {
    execFile(
      claudeCommand,
      ["agents", "--json"],
      { timeout: AGENTS_TIMEOUT_MS },
      (error, stdout) => {
        if (error !== null) return resolve([]);
        try {
          resolve(parseAgents(stdout));
        } catch {
          resolve([]);
        }
      },
    );
  });

/** Stops a `claude --bg` session: `claude stop <shortId>`, which prints "stopped <id>". */
export const stopAgent =
  (claudeCommand: string) =>
  (shortId: string): Promise<void> =>
    new Promise((resolve, reject) => {
      execFile(
        claudeCommand,
        ["stop", shortId],
        { timeout: AGENTS_TIMEOUT_MS },
        (error, _stdout, stderr) => {
          if (error === null) resolve();
          else reject(new Error(String(stderr).trim() || error.message));
        },
      );
    });

/** Signals another program's process; one already gone counts as signalled. */
export const signalPid = (pid: number, signal: "SIGTERM" | "SIGKILL"): void => {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
};
