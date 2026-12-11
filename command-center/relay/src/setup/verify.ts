import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../config.js";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";
import { isManualSetup, serviceActive } from "./service.js";

export type VerifyState = "connected" | "starting" | "approval_required" | "not_authorized" | "failed";

const POLL_MS = 2000;
const LOG_TAIL_LINES = 30;

/**
 * What the Slack CLI prints when it can't run the app, matched in the launcher's log. These are
 * best-effort until risk 12 is measured: an unmatched failure reports `failed` with the log's tail.
 */
const LOG_PATTERNS: { state: "approval_required" | "not_authorized"; re: RegExp }[] = [
  // The Slack CLI's own wording is "Your request to install the app is pending".
  { state: "approval_required", re: /request to install the app is pending|approv(al|e)|app_approval|request(ed)? .*admin|admin.* request/i },
  { state: "not_authorized", re: /not_authed|invalid_auth|token_(revoked|expired)|not (logged in|authorized)|no authorizations|slack (auth )?login|credentials/i },
];

/**
 * `command-center setup verify`: machine setup is done only when the command center reports its Slack
 * connection. Waits up to `wait` seconds, and stops early when the launcher's log names a cause.
 */
export async function verify(ctx: SetupContext, opts: { wait?: number } = {}) {
  const deadline = ctx.now() + Math.max(0, opts.wait ?? 0) * 1000;
  const logFile = join(ctx.stateDir, "launcher.log");
  // Only what the launcher prints from now on (and a little before) can explain this attempt.
  const logStart = existsSync(logFile) ? Math.max(0, statSync(logFile).size - 4096) : 0;
  for (;;) {
    const status = await serviceStatus(ctx.configPath);
    if (status?.connected) {
      const url = viewerUrl(ctx.configPath);
      return {
        state: "connected" as VerifyState,
        bot_user_id: status.bot_user_id,
        bot_handle: status.bot_handle,
        ...(status.app_id ? { app_id: status.app_id } : {}),
        // The web app is the operator's next stop.
        ...(url ? { viewer: { url, ok: await viewerAnswers(url) } } : {}),
      };
    }
    // Kept tokens Slack rejected send the next launch through the Slack CLI, which may still connect (GH-481).
    const tail = readTail(logFile, logStart).filter((l) => !l.startsWith("command-center: kept tokens rejected"));
    const cause = status ? undefined : LOG_PATTERNS.find((p) => tail.some((l) => p.re.test(l)));
    if (cause) {
      const message =
        cause.state === "approval_required"
          ? "the workspace requires a Slack admin to approve the app; run setup again after it is approved"
          : "the Slack CLI is not logged in, or its login expired: repeat the login stage";
      throw new SetupFailure(cause.state, message, { state: cause.state, log_tail: tail });
    }
    if (ctx.now() >= deadline) {
      if (!status && !(await serviceActive(ctx))) {
        throw new SetupFailure("service_failed", "the command center's service is not running", { state: "failed", log_tail: tail, manual: isManualSetup(ctx.stateDir) });
      }
      return { state: "starting" as VerifyState, log_tail: tail };
    }
    await ctx.sleep(POLL_MS);
  }
}

/** The web app's URL, on the settings' `web.port`; undefined without valid settings. */
export function viewerUrl(configPath: string): string | undefined {
  try {
    return `http://localhost:${loadSettings(configPath).config.web.port}`;
  } catch {
    return undefined;
  }
}

/** Whether the viewer's web server answers at its URL. */
export async function viewerAnswers(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await r.body?.cancel();
    return r.status < 500;
  } catch {
    return false;
  }
}

/** What the command center says of its Slack side (`GET /api/chat/status`). */
export type ServiceStatus = {
  connected: boolean;
  bot_user_id?: string;
  bot_handle?: string;
  app_id?: string;
  /** The build the service loaded (design §7.3); absent from a build that predates the stamp. */
  build?: { version?: string; commit: string | null; built_at: string | null } | null;
  /** The session runner's open turns and when the last ended (design §7.3); absent from a build before it, which counts as never quiet. */
  activity?: { open_turns: number; last_turn_ended_at: string | null };
};

/** The command center's Slack status, or undefined when it isn't answering. */
export async function serviceStatus(configPath: string): Promise<ServiceStatus | undefined> {
  const url = viewerUrl(configPath);
  if (url === undefined) return undefined;
  try {
    const r = await fetch(`${url.replace("localhost", "127.0.0.1")}/api/chat/status`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return undefined;
    return (await r.json()) as ServiceStatus;
  } catch {
    return undefined;
  }
}

/** The last lines of a log from `from` on. */
export function readTail(file: string, from = 0, lines = LOG_TAIL_LINES): string[] {
  if (!existsSync(file)) return [];
  const size = statSync(file).size;
  const start = Math.max(from > size ? 0 : from, size - 64 * 1024);
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(size - start);
  readSync(fd, buf, 0, buf.length, start);
  closeSync(fd);
  return buf
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim())
    .slice(-lines)
    .map((l) => l.replace(/x(app|ox[a-z])-[A-Za-z0-9-]+/g, "x$1-…"));
}
