import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadSettings } from "../config.js";
import type { SetupContext } from "./context.js";
import type { DoctorCheck } from "./doctor.js";
import { SetupFailure } from "./result.js";
import type { ServiceStatus } from "./verify.js";

/** Why an automatic update didn't run (design §7.7). */
export type Waited = "off" | "current" | "other_build" | "failed_before" | "stopped" | "busy";

/** One run of the updater, or an operator's successful update (design §7.7). */
export interface AutoUpdateRecord {
  /** ISO 8601, when the run ended. */
  at: string;
  outcome: "waited" | "updated" | "failed" | "stopped";
  waited?: Waited;
  from: string | null;
  /** The newest release's commit, when known. */
  to: string | null;
  failed_step?: string;
  /** A failure's message. */
  message?: string;
  /** The last record whose outcome isn't "waited". */
  previous?: Omit<AutoUpdateRecord, "previous">;
}

/**
 * The updater's units (design §7.7): ob's service updater, `ob services install`, which runs `setup update --auto`
 * for the command center beside envd's update (GH-972).
 */
export const UPDATER_UNITS = { service: "ob-services-update.service", timer: "ob-services-update.timer", label: "com.pixie.ob.services-update" };

/** The command center's own updater before GH-972, which `setup service install` and `setup updater remove` delete. */
export const LEGACY_UPDATER_UNITS = { service: "pixie-relay-update.service", timer: "pixie-relay-update.timer", label: "com.pixie.relay.update" };

const recordFile = (stateDir: string) => join(stateDir, "install", "auto-update.json");
const lockFile = (stateDir: string) => join(stateDir, "install", ".update.lock");

export function readAutoUpdateRecord(stateDir: string): AutoUpdateRecord | null {
  try {
    const raw = JSON.parse(readFileSync(recordFile(stateDir), "utf8")) as AutoUpdateRecord;
    const nullableString = (x: unknown) => x === null || typeof x === "string";
    const valid = typeof raw === "object" && raw !== null && typeof raw.outcome === "string" && typeof raw.at === "string" && nullableString(raw.from) && nullableString(raw.to);
    return valid ? raw : null;
  } catch {
    return null;
  }
}

/** The last attempt: the record itself when it isn't a wait, else the attempt it keeps. */
export function lastAttempt(r: AutoUpdateRecord | null): Omit<AutoUpdateRecord, "previous"> | null {
  if (r === null) return null;
  if (r.outcome !== "waited") return withoutPrevious(r);
  return r.previous ?? null;
}

function withoutPrevious(r: AutoUpdateRecord): Omit<AutoUpdateRecord, "previous"> {
  const { previous: _previous, ...rest } = r;
  return rest;
}

/** Writes the record through a temporary file; a wait keeps the last attempt under `previous`. */
export function writeAutoUpdateRecord(stateDir: string, r: Omit<AutoUpdateRecord, "previous">): void {
  const kept = r.outcome === "waited" ? lastAttempt(readAutoUpdateRecord(stateDir)) : null;
  const file = recordFile(stateDir);
  mkdirSync(join(stateDir, "install"), { recursive: true });
  const tmp = `${file}.next`;
  writeFileSync(tmp, JSON.stringify(kept ? { ...r, previous: kept } : r, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Whether the settings turn automatic updates on; settings that don't load count as off. */
export function autoEnabled(configPath: string): boolean {
  try {
    return loadSettings(configPath).config.updates.auto;
  } catch {
    return false;
  }
}

/** Busy while the service reports an open turn, or reports no activity at all (design §7.7, GH-972). */
export function isBusy(status: ServiceStatus): boolean {
  const a = status.activity;
  return !a || a.open_turns > 0;
}

/** A lock older than this is stale whatever its process id says: after a reboot the id may name another process. */
export const LOCK_MAX_MS = 60 * 60_000;

/**
 * Takes `<install root>/.update.lock` for this process (design §7.5 step 1) and returns its release. The
 * lock holds `<pid> <taken at, ms>`, written to a file of its own and linked into place, so it is never
 * seen empty. A lock whose process is gone, or older than an hour, is moved aside and taken over; a live
 * one fails with `update_blocked`, `update_running`. The release removes the lock only while it is ours.
 */
export function takeUpdateLock(stateDir: string, now: () => number = Date.now): () => void {
  const file = lockFile(stateDir);
  const dir = join(stateDir, "install");
  mkdirSync(dir, { recursive: true });
  const mine = `${process.pid} ${now()}`;
  const tmp = join(dir, `.update.lock.${process.pid}.${randomUUID()}`);
  writeFileSync(tmp, mine);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(tmp, file);
        return () => {
          if (readText(file) === mine) rmSync(file, { force: true });
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new SetupFailure("update_blocked", `couldn't take ${file}: ${String(err)}`, { reason: "update_running" });
        }
      }
      const held = readText(file);
      if (held === null) continue;
      const [pidText, atText] = held.split(" ");
      const pid = Number.parseInt(pidText ?? "", 10);
      const at = Number.parseInt(atText ?? "", 10);
      const live = Number.isInteger(pid) && pid > 0 && Number.isFinite(at) && now() - at < LOCK_MAX_MS && alive(pid);
      if (live) {
        throw new SetupFailure("update_blocked", `another update is running (process ${pid}): try again in a few minutes`, { reason: "update_running" });
      }
      // Move the stale lock aside; only the process whose rename moved the lock it read goes on.
      const aside = join(dir, `.update.lock.stale.${randomUUID()}`);
      try {
        renameSync(file, aside);
      } catch {
        continue;
      }
      const moved = readText(aside);
      if (moved !== held) {
        // Another process took over between our read and our rename: put its lock back.
        try {
          linkSync(aside, file);
        } catch {
          // it took the lock again meanwhile
        }
        rmSync(aside, { force: true });
        throw new SetupFailure("update_blocked", "another update is running: try again in a few minutes", { reason: "update_running" });
      }
      rmSync(aside, { force: true });
    }
    throw new SetupFailure("update_blocked", `couldn't take ${file}`, { reason: "update_running" });
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the updater's timer (Linux) or agent (macOS) is loaded (design §7.7). */
export async function updaterInstalled(ctx: SetupContext): Promise<boolean> {
  if (ctx.platform === "linux") {
    const r = await ctx.exec("systemctl", ["--user", "is-enabled", UPDATER_UNITS.timer]);
    return r.code === 0 && r.stdout.trim() === "enabled";
  }
  if (ctx.platform === "darwin") {
    const r = await ctx.exec("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${UPDATER_UNITS.label}`]);
    return r.code === 0;
  }
  return false;
}

/** Whether this command runs from a release folder directly inside the install root, the only kind the updater moves (design §7.7). */
export function runsFromRelease(ctx: Pick<SetupContext, "install" | "stateDir">): boolean {
  try {
    return dirname(realpathSync(ctx.install)) === realpathSync(join(ctx.stateDir, "install"));
  } catch {
    return false;
  }
}

/** `doctor`'s `auto_update` check: a warning, never a failure, so a running service never looks broken. */
export async function autoUpdateCheck(ctx: SetupContext): Promise<DoctorCheck> {
  const enabled = autoEnabled(ctx.configPath);
  const record = readAutoUpdateRecord(ctx.stateDir);
  const last = lastAttempt(record);
  if (!enabled) return { name: "auto_update", ok: true, detail: "off (updates.auto: false)" };
  const problems: string[] = [];
  if (last && (last.outcome === "failed" || last.outcome === "stopped")) {
    const what =
      last.failed_step === "switch"
        ? "moved the service but couldn't point current at it"
        : last.outcome === "failed"
          ? "failed and was rolled back"
          : "failed and left the service stopped";
    problems.push(`the automatic update to ${short(last.to)} ${what} at ${last.at}${last.message ? `: ${last.message}` : ""}`);
  }
  if (runsFromRelease(ctx) && !(await updaterInstalled(ctx))) problems.push("no updater is installed: a Claude Code session with the ob plugin installs it (`ob services install`)");
  if (problems.length > 0) return { name: "auto_update", ok: true, warning: true, detail: problems.join("\n") };
  return { name: "auto_update", ok: true, detail: record ? `on; last run ${record.at}: ${record.outcome === "waited" ? `waited (${record.waited})` : record.outcome}` : "on; no run yet" };
}

const short = (id: string | null) => id ?? "an unknown build";
