/**
 * The one way ob's tracker code reaches GitHub: the `gh` command, with a time limit and gh's own reason on failure
 * (docs/ob-hello/redesign-gaps.md, D10). Both the GitHub ticket adapter and the pull request reads use it.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

/** gh's own reason for a failed call: its stderr's first line, or that it timed out. */
function reason(args: string[], e: unknown): Error {
  const err = e as { code?: string; signal?: string; stderr?: string | Buffer; message?: string };
  if (err.code === "ETIMEDOUT" || err.signal === "SIGTERM") return new Error(`gh ${args.slice(0, 2).join(" ")} timed out after ${TIMEOUT_MS / 1000} s`);
  if (err.code === "ENOENT") return new Error("gh is not installed");
  const line = String(err.stderr ?? "").split("\n").map((l) => l.trim()).find(Boolean);
  return new Error(line ?? err.message ?? String(e));
}

/** Runs gh and returns its stdout, or throws gh's reason. */
export function gh(args: string[]): string {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS });
  } catch (e) {
    throw reason(args, e);
  }
}

/** gh, without waiting on it, for reads that run side by side. */
export async function ghAsync(args: string[]): Promise<string> {
  try {
    return (await execFileAsync("gh", args, { encoding: "utf8", timeout: TIMEOUT_MS })).stdout;
  } catch (e) {
    throw reason(args, e);
  }
}
