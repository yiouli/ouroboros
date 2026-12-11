import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";

/**
 * `<state dir>/runner.pids` lists the process group of every session process the command center
 * has running, one pid per line. A session process runs in a group of its own, so it does not die
 * with the service by itself; whoever outlives the service (the launcher, or the next service at
 * start) ends what the file lists, so no session keeps running without the service that owns it
 * (the command center design, §13.1).
 */

/** Records a session process's pid; it leads its own process group. */
export function addRunnerPid(file: string, pid: number): void {
  appendFileSync(file, `${pid}\n`, { mode: 0o600 });
}

/** Drops a pid once its process has exited. */
export function removeRunnerPid(file: string, pid: number): void {
  if (!existsSync(file)) return;
  const kept = listed(file).filter((p) => p !== pid);
  writeFileSync(file, kept.map((p) => `${p}\n`).join(""), { mode: 0o600 });
}

/**
 * Ends every listed process group: SIGTERM, then SIGKILL for any still alive after `graceMs`.
 * Empties the file and resolves to the number of groups that were still running. A file last
 * written before the machine booted at `bootedAt` lists no process that still runs, and its pids
 * may now name other processes, so none of them is signalled.
 */
export async function killRunnerPids(file: string, graceMs = 5000, bootedAt = Date.now() - uptime() * 1000): Promise<number> {
  if (!existsSync(file)) return 0;
  const current = statSync(file).mtimeMs >= bootedAt;
  const running = current ? listed(file).filter((pid) => signalGroup(pid, "SIGTERM")) : [];
  const deadline = Date.now() + graceMs;
  let left = running;
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    left = left.filter((pid) => signalGroup(pid, 0));
  }
  for (const pid of left) signalGroup(pid, "SIGKILL");
  writeFileSync(file, "", { mode: 0o600 });
  return running.length;
}

function listed(file: string): number[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 1);
}

/** Signals the group `pid` leads; false when no such group runs. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}
