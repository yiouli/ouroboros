/** A lock on this machine: a file holding its holder's pid, taken over when that process is gone. */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { ProfileError } from "./profile.js";

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether a process with this pid runs, as far as this user can tell. */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

/** Whether the process that wrote a lock file is gone, so the lock can be taken. */
function abandoned(lock: string): boolean {
  try { return !alive(Number(readFileSync(lock, "utf8"))); } catch { return false; /* gone meanwhile: the next try takes it */ }
}

/** Runs `fn` holding the lock file `lock`, waiting up to `waitMs` for another holder; `what` names it in the error. */
export function withFileLock<T>(lock: string, waitMs: number, what: string, fn: () => T): T {
  for (const end = Date.now() + waitMs; ;) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (abandoned(lock)) { try { unlinkSync(lock); } catch { /* another process took it first */ } continue; }
      if (Date.now() > end) throw new ProfileError(`${what}'s lock ${lock} has been held over ${Math.round(waitMs / 1000)} s`);
      sleep(100);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch { /* already gone */ } }
}
