import { rmSync } from "node:fs";
import { loadSettings, slackSettings, statePaths } from "../config.js";
import { appSettingsApplied, readSettingsWait } from "../launch/launchMode.js";
import { manifestText } from "../launch/manifest.js";
import { clearLaunchFailure, readLaunchFailure } from "../launch/launchFailure.js";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";
import { authorizedTeams, parseTicket, requireSlackCli, slack } from "./slack-cli.js";

/**
 * `command-center setup login` (the command center design, §7). Without a ticket it starts the Slack CLI's ticket login and
 * returns the slash command for the operator to send in Slack. With `--ticket` and `--challenge` it
 * completes the login and returns the team and the operator's user id.
 *
 * Safe to repeat: when the Slack CLI is already logged in, it returns the stored team instead of a
 * new ticket, unless `--new` asks for another workspace's login, or launches fail on a login that can no
 * longer be renewed, which `slack auth list` still names (GH-479).
 */
export async function login(ctx: SetupContext, opts: { ticket?: string; challenge?: string; fresh?: boolean }) {
  const cli = await requireSlackCli(ctx);
  if (opts.ticket || opts.challenge) {
    if (!opts.ticket || !opts.challenge) throw new SetupFailure("invalid_input", "--ticket and --challenge go together");
    const before = new Set((await authorizedTeams(ctx, cli)).map((t) => t.team_id));
    const r = await slack(ctx, cli, ["login", "--ticket", opts.ticket, "--challenge", opts.challenge]);
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.code !== 0) throw loginFailure(text);
    const teams = await authorizedTeams(ctx, cli);
    const team = teams.find((t) => !before.has(t.team_id)) ?? (teams.length === 1 ? teams[0] : undefined);
    if (!team) throw new SetupFailure("command_failed", "the login completed, but `slack auth list` shows no single team; pass --team to init");
    clearLaunchFailure(ctx.stateDir);
    rmSync(statePaths(ctx.stateDir).settingsWait, { force: true });
    // Waiting app settings apply at the service's next start: a restart now would cut off every turn it runs (GH-481).
    return { ...team, ...(settingsWaiting(ctx) ? { app_settings: "apply_at_next_start" as const } : {}) };
  }
  if (!opts.fresh && readLaunchFailure(ctx.stateDir)?.cause !== "slack_login" && readSettingsWait(ctx.stateDir) === null) {
    const teams = await authorizedTeams(ctx, cli);
    if (teams.length > 0) return { already_authorized: true, team_id: teams[0]!.team_id, team_name: teams[0]!.team_name, user_id: teams[0]!.user_id, teams };
  }
  const r = await slack(ctx, cli, ["login", "--no-prompt"]);
  const ticket = parseTicket(`${r.stdout}\n${r.stderr}`);
  if (r.code !== 0 || !ticket) throw new SetupFailure("command_failed", `slack login --no-prompt gave no ticket: ${tail(r.stderr || r.stdout)}`);
  return { ticket, slash_command: `/slackauthticket ${ticket}` };
}

/** Whether the installed build's app settings differ from the ones the Slack CLI last applied. */
function settingsWaiting(ctx: SetupContext): boolean {
  try {
    return appSettingsApplied(ctx.stateDir, manifestText(slackSettings(loadSettings(ctx.configPath).config).app_name)) === false;
  } catch {
    return false;
  }
}

/** Maps the Slack CLI's login errors to the codes the skill acts on. */
function loginFailure(text: string): SetupFailure {
  if (/not.{0,10}member|user_not_found|not_in_team|team_access_not_granted/i.test(text)) {
    return new SetupFailure("not_member", "the Slack account that sent the command isn't a member of a workspace the Slack CLI can use");
  }
  if (/exchangeAuthTicket|ticket|challenge|expired/i.test(text)) {
    return new SetupFailure("ticket_invalid", "the ticket or the code was not accepted. Tickets are single use: start the login again for a new one");
  }
  return new SetupFailure("command_failed", `slack login failed: ${tail(text)}`);
}

function tail(text: string): string {
  return text.trim().split("\n").slice(-3).join(" ").slice(0, 400);
}
