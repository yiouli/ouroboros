import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { autoEnabled, readAutoUpdateRecord, updaterInstalled, type AutoUpdateRecord } from "./autoUpdate.js";
import type { SetupContext } from "./context.js";
import { readOffers, type Offer } from "./offers.js";
import { serviceStatus, type ServiceStatus } from "./verify.js";

/** The platforms the plugin bundle carries a native library for, as `<process.platform>-<process.arch>`. */
const PLATFORMS = ["linux-x64", "darwin-arm64", "darwin-x64"];

export type VersionState = "current" | "update_available" | "restart_needed" | "blocked";
export type BlockedReason = "unsupported_platform" | "inside_service";

export interface VersionResult {
  /** `ctx.install`: the folder this command runs from. */
  install: string;
  /** "linux-x64", "darwin-arm64" or "darwin-x64"; null elsewhere. */
  platform: string | null;
  /** The build this command runs from, by its id (design §7.3); null when it has no stamp. */
  installed: { id: string | null } | null;
  /** The build the service loaded, by its id; null when the service isn't answering. */
  running: { id: string | null } | null;
  /** The newest offered copy (design §7.6); null when no session offered one. */
  newest: Offer | null;
  state: VersionState;
  reason?: BlockedReason;
  /** Whether the updater runs, and its last record (design §7.7). */
  auto_update: { enabled: boolean; updater_installed: boolean; last: AutoUpdateRecord | null };
}

/** This machine's platform as the bundle names it, or null when the bundle carries no native library for it. */
export function releasePlatform(ctx: Pick<SetupContext, "platform" | "arch">): string | null {
  const name = `${ctx.platform}-${ctx.arch}`;
  return PLATFORMS.includes(name) ? name : null;
}

/** Reads the build stamp in `command-center/dist`: a checkout build's commit and time, or a bundle's version alone (design §7.3). */
export function readInstalled(install: string): { version?: string; commit: string | null; built_at: string | null } | null {
  const file = join(install, "command-center", "dist", "build-info.json");
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; commit?: unknown; built_at?: unknown };
    const version = typeof raw.version === "string" ? raw.version : undefined;
    if (raw.commit === undefined && raw.built_at === undefined) return version === undefined ? null : { version, commit: null, built_at: null };
    if ((typeof raw.commit !== "string" && raw.commit !== null) || typeof raw.built_at !== "string") return null;
    return version === undefined ? { commit: raw.commit, built_at: raw.built_at } : { version, commit: raw.commit, built_at: raw.built_at };
  } catch {
    return null;
  }
}

/** A build's id: its version, or its commit when it has none, as every comparison of two builds uses it (design §7.3). */
export const buildId = (b: { version?: string; commit: string | null } | null | undefined): string | null =>
  b ? (b.version ?? b.commit) : null;

/**
 * `command-center setup version` (design §7.4): compares the newest offered copy, the build in the
 * folder this command runs from and the build the service runs, and says whether an update or a
 * restart is due. It reads only the machine's own files and the service's status, and exits 0 in every state.
 */
export async function version(ctx: SetupContext, opts: { status?: (configPath: string) => Promise<ServiceStatus | undefined> } = {}): Promise<VersionResult> {
  const platform = releasePlatform(ctx);
  const status = await (opts.status ?? serviceStatus)(ctx.configPath);
  const running = status ? { id: buildId(status.build) } : null;
  const stamp = readInstalled(ctx.install);
  const installed = stamp ? { id: buildId(stamp) } : null;
  const newest = readOffers(ctx.stateDir)[0] ?? null;

  // A missing stamp, or one without an id, differs from every id, including a running build's null.
  const installedId = installed?.id ?? null;
  const differs = (id: string | null) => id === null || installedId === null || id !== installedId;
  let state: VersionState = "current";
  let reason: BlockedReason | undefined;
  if (platform === null) {
    state = "blocked";
    reason = "unsupported_platform";
  } else if (newest !== null && differs(newest.version)) state = "update_available";
  else if (running !== null && differs(running.id)) state = "restart_needed";
  return {
    install: ctx.install,
    platform,
    installed,
    running,
    newest,
    state,
    ...(reason ? { reason } : {}),
    auto_update: { enabled: autoEnabled(ctx.configPath), updater_installed: await updaterInstalled(ctx), last: readAutoUpdateRecord(ctx.stateDir) },
  };
}

/** The last non-empty line of a command's output. */
export function lastLine(out: string): string {
  const lines = out
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.pop() ?? "";
}
