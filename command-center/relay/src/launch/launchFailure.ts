/* A launch that fails before the start hook (the command center design, §12): the Slack CLI exits before it starts
   the command center, so nothing else can say why. The launcher records the cause from the log lines the launch
   wrote, and marks the chat threads' status lines disconnected with the bot token the env file keeps. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readEnvFile, statePaths } from "../config.js";
import { readTail } from "../setup/verify.js";
import { markAllStopped } from "../chat/stopped.js";
import { slackMarkStopped, type UpdateMessage } from "../slack/markStopped.js";
import { manifestHash } from "./keptTokens.js";
import type { LaunchReason, SettingsWait } from "./launchMode.js";

/**
 * `slack_login`: the Slack CLI's login expired or can't be renewed, which only `slack login` fixes. `saved_tokens`: Slack
 * rejected a kept token at a direct start, and the next launch goes through the Slack CLI (GH-481); it marks nothing,
 * since the bot token it would mark with may be the rejected one.
 */
export type LaunchCause = "slack_login" | "other" | "saved_tokens";

export interface LaunchFailure {
  cause: LaunchCause;
  /** The launch's last line naming the cause. */
  detail: string;
  /** The first failed launch in this run of failures. */
  since: number;
  last_at: number;
  attempts: number;
  /** The cause the status lines were last marked for. */
  marked: LaunchCause | null;
}

const KEPT_REJECTED = /command-center: kept tokens rejected/;
/** The Slack CLI's words for a login that lapsed or can't be renewed, which only `slack login` fixes. */
export const LOGIN_LAPSED = /token_expired|invalid_refresh_token|token_revoked|invalid_auth|not_authed|can no longer be refreshed/i;
const ERROR = /\b(error|failed|invalid|denied|expired|refus)/i;

/** The status lines wait for a second failed launch in a row: a single one is often the login renewing on the next start. */
const MARK_FROM_ATTEMPT = 2;

export function classifyLaunch(lines: string[]): { cause: LaunchCause; detail: string } {
  const rejected = lines.filter((l) => KEPT_REJECTED.test(l));
  if (rejected.length > 0) return { cause: "saved_tokens", detail: rejected.at(-1)!.trim() };
  const login = lines.filter((l) => LOGIN_LAPSED.test(l));
  if (login.length > 0) return { cause: "slack_login", detail: login.at(-1)!.trim() };
  const errors = lines.filter((l) => ERROR.test(l));
  return { cause: "other", detail: (errors.at(-1) ?? lines.at(-1) ?? "the launcher exited with no output").trim() };
}

export function readLaunchFailure(stateDir: string): LaunchFailure | null {
  const file = statePaths(stateDir).launchFailure;
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LaunchFailure;
  } catch {
    return null;
  }
}

/** A launch that got past the Slack CLI's login ends the run of failures. */
export function clearLaunchFailure(stateDir: string): void {
  rmSync(statePaths(stateDir).launchFailure, { force: true });
}

/** The bot token kept in `<state dir>/env`, which the last start through the Slack CLI or a manual setup wrote. */
function readBotToken(stateDir: string): string | null {
  return readEnvFile(statePaths(stateDir).envFile).SLACK_BOT_TOKEN || null;
}

/**
 * `command-center hook failed --log-from <byte>`, run by `launch.sh` when `slack run` exits with an error: records the
 * cause from the lines the launch wrote after `from`, and from the second failed launch in a row marks each status
 * line disconnected, once per cause.
 */
export async function launchFailed(
  stateDir: string,
  from: number,
  o: {
    client: (botToken: string) => UpdateMessage;
    now?: number;
    limitMs?: number;
    /** Why `hook mode` chose this launch's way, and the manifest text the installed build prints. */
    reason?: LaunchReason;
    manifest?: string;
  },
): Promise<LaunchFailure> {
  const now = o.now ?? Date.now();
  const { cause, detail } = classifyLaunch(readTail(statePaths(stateDir).log, from, 200));
  const before = readLaunchFailure(stateDir);
  const failure: LaunchFailure = {
    cause,
    detail,
    since: before?.since ?? now,
    last_at: now,
    attempts: (before?.attempts ?? 0) + 1,
    marked: before?.marked ?? null,
  };
  // Changed settings whose launch through the CLI failed on its login wait for one, so the next launch starts directly.
  if (cause === "slack_login" && o.reason === "settings_changed" && o.manifest !== undefined) {
    const wait: SettingsWait = { manifest_sha256: manifestHash(o.manifest), failed_at: now };
    writeFileSync(statePaths(stateDir).settingsWait, JSON.stringify(wait) + "\n", { mode: 0o600 });
  }
  const token = readBotToken(stateDir);
  if (token && cause !== "saved_tokens" && failure.attempts >= MARK_FROM_ATTEMPT && failure.marked !== cause) {
    await markAllStopped(stateDir, slackMarkStopped(o.client(token)), o.limitMs);
    failure.marked = cause;
  }
  writeFileSync(statePaths(stateDir).launchFailure, JSON.stringify(failure) + "\n", { mode: 0o600 });
  return failure;
}
