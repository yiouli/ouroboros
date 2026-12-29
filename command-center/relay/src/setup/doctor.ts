import { appSettingsApplied, readSettingsWait } from "../launch/launchMode.js";
import { manifestText } from "../launch/manifest.js";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadSettings, readEnvFile, statePaths, type DiscordSettings, type Settings } from "../config.js";
import { autoUpdateCheck } from "./autoUpdate.js";
import { readAppId } from "../launch/app-project.js";
import { readLaunchFailure } from "../launch/launchFailure.js";
import type { SetupContext } from "./context.js";
import { isManualSetup, serviceActive } from "./service.js";
import { authorizedTeams, findSlackCli } from "./slack-cli.js";
import { readTail, serviceStatus, viewerAnswers, viewerUrl as viewerUrlOf } from "./verify.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** Reported, but counts as ok for `healthy` (design §7.4). */
  warning?: boolean;
  detail: string;
}

export const NO_STARTS = "no project is set up yet: run `setup project` in a project's folder";

const ERROR_LINE = /\b(error|failed|invalid|denied|not_authed|revoked|expired|refus)/i;

/**
 * `command-center doctor`: when the command center can't reach Slack it can't say so there, so this names
 * the cause on the machine: the settings, the service, the Slack CLI's login, failed launches, the Slack side,
 * the web app, the app record and the launcher's log.
 */
/** Whether Discord takes the bot's token, and the bot is in the command center's server. */
async function discordBotCheck(ctx: SetupContext, discord: DiscordSettings): Promise<DoctorCheck> {
  const name = "discord_bot";
  const key = discord.bot_token.startsWith("env:") ? discord.bot_token.slice(4) : undefined;
  let token: string | undefined;
  try {
    // The service reads the env file the same way: a variable already set wins.
    token = key === undefined ? discord.bot_token : (process.env[key] ?? readEnvFile(statePaths(ctx.stateDir).envFile)[key]);
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
  if (!token) return { name, ok: false, detail: "no bot token: run `command-center setup tokens --discord`" };
  let who: Awaited<ReturnType<SetupContext["discordBotTest"]>>;
  try {
    who = await ctx.discordBotTest(token, discord.guild_id);
  } catch {
    return { name, ok: false, detail: "Discord rejected the bot token: reset it on the Bot page and run `command-center setup tokens --discord`" };
  }
  if (who.guild_name === null) {
    return { name, ok: false, detail: `@${who.user} is not in server ${discord.guild_id}: add it with the OAuth2 URL Generator (scopes bot and applications.commands)` };
  }
  return { name, ok: true, detail: `@${who.user} is in ${who.guild_name}` };
}

export async function doctor(ctx: SetupContext) {
  const checks: DoctorCheck[] = [];
  let cfg: Settings | undefined;
  try {
    const loaded = loadSettings(ctx.configPath);
    cfg = loaded.config;
    checks.push({ name: "config", ok: true, detail: cfg.projects.length === 0 ? `${ctx.configPath} (warning: ${NO_STARTS})` : ctx.configPath });
    // Keys of earlier releases load but are never read; the next service start removes them.
    const legacy = loaded.warnings.filter((w) => w.startsWith("legacy key"));
    if (legacy.length > 0) checks.push({ name: "legacy_keys", ok: true, detail: legacy.join("\n") });
  } catch (err) {
    checks.push({ name: "config", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  const stateDir = ctx.stateDir;
  const manual = isManualSetup(stateDir);

  const active = await serviceActive(ctx);
  checks.push({ name: "service", ok: active, detail: active ? "running" : "not running: `command-center setup service install` starts it" });

  // `slack auth list` still names a login that can no longer be renewed; the launches that fail on it say so (GH-479).
  const failure = manual ? null : readLaunchFailure(stateDir);
  if (!manual) {
    const cli = await findSlackCli(ctx);
    if (!cli) checks.push({ name: "slack_cli_login", ok: false, detail: "the Slack CLI is not installed" });
    else {
      const teams = await authorizedTeams(ctx, cli);
      const listed = cfg?.slack ? teams.some((t) => t.team_id === cfg!.slack!.team_id) : teams.length > 0;
      const expired = failure?.cause === "slack_login";
      // Nothing renews the login between launches, so a lapsed one counts only while something waits for it (GH-481).
      const waiting = readSettingsWait(stateDir) !== null;
      checks.push({
        name: "slack_cli_login",
        ok: listed && !expired && !waiting,
        detail: expired
          ? `the Slack CLI's login expired and can't be renewed, so the service can't start: run \`slack login\` in a terminal on this machine`
          : waiting
            ? "this release's Slack app settings wait for the Slack CLI's login, which has lapsed: run `slack login` in a terminal on this machine"
            : listed
            ? "logged in"
            : "Slack CLI login expired or missing: repeat the login stage of setup (`command-center setup login`)",
      });
    }
  }

  if (!manual && cfg?.slack) {
    const applied = appSettingsApplied(stateDir, manifestText(cfg.slack.app_name));
    checks.push({
      name: "app_settings",
      ok: applied !== false,
      detail:
        applied === false
          ? "this release changes the Slack app's settings: run `slack login` on this machine, and the service applies them at its next start"
          : applied
            ? "the app has this release's settings"
            : "not recorded yet: the next launch through the Slack CLI applies and records them",
    });
  }

  const status = cfg ? await serviceStatus(ctx.configPath) : undefined;
  if (failure) {
    checks.push({
      name: "launch",
      ok: !!status?.connected,
      detail: `${failure.attempts} launches failed since ${new Date(failure.since).toISOString()}, the last at ${new Date(failure.last_at).toISOString()}: ${failure.detail}`,
    });
  }
  if (cfg?.discord) checks.push(await discordBotCheck(ctx, cfg.discord));
  const chat = cfg?.discord ? "Discord" : "Slack";
  checks.push({
    name: chat.toLowerCase(),
    ok: !!status?.connected,
    detail: status ? (status.connected ? `connected as @${status.bot_handle ?? "the bot"} (${status.bot_user_id ?? "?"})` : `running, not connected to ${chat} yet`) : "not answering",
  });

  const viewerUrl = cfg ? viewerUrlOf(ctx.configPath) : undefined;
  if (viewerUrl) {
    const up = await viewerAnswers(viewerUrl);
    checks.push({ name: "viewer", ok: up, detail: up ? `answering at ${viewerUrl}` : `not answering at ${viewerUrl}` });
  }

  const log = join(stateDir, "launcher.log");
  if (!manual && cfg?.slack) {
    const launched = existsSync(log) && statSync(log).size > 0;
    const app = readAppId(stateDir, cfg.slack.team_id);
    checks.push({
      name: "app_record",
      ok: !!app || !launched,
      detail: app ? `app ${app}` : launched ? "no app recorded in slack-app/.slack/apps.dev.json: the next launch creates a new app" : "not launched yet",
    });
  }

  const errors = readTail(log, 0, 200).filter((l) => ERROR_LINE.test(l)).slice(-5);
  // Errors from before the service connected are history, not a current problem.
  checks.push({ name: "launcher_log", ok: errors.length === 0 || !!status?.connected, detail: errors.length ? errors.join("\n") : existsSync(log) ? "no recent errors" : "no log yet" });

  checks.push(await autoUpdateCheck(ctx));

  const healthy = checks.every((c) => c.ok);
  return { healthy, checks, exit_code: healthy ? 0 : 1 };
}
