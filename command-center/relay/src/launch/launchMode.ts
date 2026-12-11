/* How a launch starts (the command center design, §12, GH-481): directly from the tokens the last start through the
   Slack CLI kept, or through the Slack CLI when a token is missing or the app's settings changed. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readEnvFile, statePaths } from "../config.js";
import { manifestHash } from "./keptTokens.js";

export type LaunchMode = "direct" | "cli";
/** Single words, so no log pattern of the failure step or `setup verify` reads them as a cause. */
export const LAUNCH_REASONS = ["no_tokens", "settings_wait", "settings_changed", "kept_tokens"] as const;
export type LaunchReason = (typeof LAUNCH_REASONS)[number];

export function isLaunchReason(v: string | undefined): v is LaunchReason {
  return (LAUNCH_REASONS as readonly string[]).includes(v ?? "");
}

/** `settings-wait.json`: a launch through the Slack CLI for this manifest failed on the CLI's login at `failed_at`. */
export interface SettingsWait {
  manifest_sha256: string;
  failed_at: number;
}

/** The Slack CLI's credentials file: under `SLACK_CONFIG_DIR` when the service has one, as `PASSTHROUGH_ENV` gives it. */
export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.SLACK_CONFIG_DIR ? join(env.SLACK_CONFIG_DIR, "credentials.json") : join(env.HOME ?? homedir(), ".slack", "credentials.json");
}

/** The first row of §12's table that holds, for the manifest text the installed build prints. */
export function launchMode(stateDir: string, manifest: string, credentials: string): { mode: LaunchMode; reason: LaunchReason } {
  const paths = statePaths(stateDir);
  const tokens = readEnvFile(paths.envFile);
  if (!tokens.SLACK_APP_TOKEN || !tokens.SLACK_BOT_TOKEN) return { mode: "cli", reason: "no_tokens" };
  const hash = manifestHash(manifest);
  if (readText(paths.manifestHash) === hash) return { mode: "direct", reason: "kept_tokens" };
  const wait = readSettingsWait(stateDir);
  // A login since the failure may let the CLI apply them now; a missing credentials file counts as never changed.
  if (wait?.manifest_sha256 === hash && wait.failed_at > changedAt(credentials)) return { mode: "direct", reason: "settings_wait" };
  return { mode: "cli", reason: "settings_changed" };
}

/**
 * Whether the installed build's manifest is the one the Slack CLI last applied: `null` before any start through the CLI
 * recorded one, since that start applies it (the command center design, §12).
 */
export function appSettingsApplied(stateDir: string, manifest: string): boolean | null {
  const kept = readText(statePaths(stateDir).manifestHash);
  return kept === null ? null : kept === manifestHash(manifest);
}

export function readSettingsWait(stateDir: string): SettingsWait | null {
  const text = readText(statePaths(stateDir).settingsWait);
  if (!text) return null;
  try {
    return JSON.parse(text) as SettingsWait;
  } catch {
    return null;
  }
}

function readText(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

function changedAt(file: string): number {
  return existsSync(file) ? statSync(file).mtimeMs : 0;
}
