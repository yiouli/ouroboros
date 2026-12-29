import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { DEFAULT_WEB_PORT, loadEnvFile, MAX_APP_NAME, migrateSettings, parseSettings } from "../config.js";
import { renderAppProject } from "../launch/app-project.js";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";
import { authorizedTeams, findSlackCli } from "./slack-cli.js";

export interface InitOptions {
  owners: string[];
  /** The machine's name on its dashboards; default the host name before the first dot. */
  machine?: string;
  /** The web app's port; default 3400. */
  port?: number;
  name?: string;
  team?: string;
  manual?: boolean;
  force?: boolean;
  /** A Discord command center: its server, and the channel to talk in, by default `cc-<machine>`. */
  discord?: { guild: string; channel?: string };
}

/** Discord's ids: a user's, a server's. */
const DISCORD_ID = /^\d{15,21}$/;

/**
 * `command-center setup init`: writes the machine's settings, without projects (`setup project` adds those
 * one folder at a time), validated by the loader the service uses, and renders the Slack CLI's app
 * project. Safe to repeat: matching settings are left alone and their projects kept, and different
 * ones are replaced only with `--force`.
 */
export async function init(ctx: SetupContext, opts: InitOptions) {
  if (new Set(opts.owners).size !== 1) throw new SetupFailure("invalid_input", "exactly one --owner <id> is required");
  const [owner, id] = opts.discord ? [DISCORD_ID, "a Discord user id (digits)"] : [/^[UW][A-Z0-9]+$/, "a Slack user id (U…)"];
  for (const o of opts.owners) if (!owner.test(o)) throw new SetupFailure("invalid_input", `--owner ${o}: expected ${id}`);
  if (opts.name !== undefined && (opts.name === "" || opts.name.length > MAX_APP_NAME)) {
    throw new SetupFailure("invalid_input", `--name must be 1 to ${MAX_APP_NAME} characters`);
  }
  const port = opts.port ?? DEFAULT_WEB_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SetupFailure("invalid_input", "--port: expected a port number");
  if (!existsSync(ctx.viewerMain)) {
    throw new SetupFailure("invalid_input", `${ctx.viewerMain} does not exist: build the command center first`);
  }
  const team = opts.discord ? await findGuild(ctx, opts.discord.guild) : (opts.team ?? (await findTeam(ctx, !!opts.manual)));

  // Keys of earlier releases leave an existing file first, so the comparison below sees only the settings.
  migrateSettings(ctx.configPath);
  const existing = existsSync(ctx.configPath) ? (parse(readFileSync(ctx.configPath, "utf8")) as Record<string, unknown> | null) : null;
  const raw = {
    ...buildSettings({ ...opts, team, port }),
    // Re-running init keeps the projects set up so far, and the sessions and updates settings the operator chose.
    ...(typeof existing?.sessions === "object" && existing.sessions !== null ? { sessions: existing.sessions } : {}),
    ...(typeof existing?.updates === "object" && existing.updates !== null ? { updates: existing.updates } : {}),
    ...(Array.isArray(existing?.projects) ? { projects: existing.projects } : {}),
  };
  try {
    parseSettings(raw);
  } catch (err) {
    throw new SetupFailure("invalid_input", err instanceof Error ? err.message : String(err));
  }

  let changed = true;
  if (existing !== null) {
    let same = false;
    try {
      same = isDeepStrictEqual(parseSettings(existing).config, parseSettings(raw).config);
    } catch {
      same = false;
    }
    if (same) changed = false;
    else if (!opts.force) {
      throw new SetupFailure("config_exists", `${ctx.configPath} exists with different settings; pass --force to replace it`, { config_path: ctx.configPath });
    }
  }
  mkdirSync(ctx.stateDir, { recursive: true, mode: 0o700 });
  if (changed) {
    mkdirSync(dirname(ctx.configPath), { recursive: true, mode: 0o700 });
    writeFileSync(ctx.configPath, "# Written by `command-center setup init`. Every field: docs/command-center/config-reference.md\n" + stringify(raw), { mode: 0o600 });
  }
  // A Discord command center has no Slack app, so the service starts it directly, as after a manual setup.
  const appProject = opts.manual || opts.discord ? null : renderAppProject(ctx.stateDir);
  return { config_path: ctx.configPath, app_project: appProject, ...(opts.discord ? { guild_id: team } : { team_id: team }), port, changed };
}

/** The Discord server, once the bot token in the env file reaches it: `setup tokens --discord` comes first. */
async function findGuild(ctx: SetupContext, guild: string): Promise<string> {
  if (!DISCORD_ID.test(guild)) throw new SetupFailure("invalid_input", `--guild ${guild}: expected a Discord server id (digits)`);
  loadEnvFile(join(ctx.stateDir, "env"));
  const bot = process.env.DISCORD_BOT_TOKEN;
  if (!bot) throw new SetupFailure("invalid_input", "no Discord bot token: run `command-center setup tokens --discord` first");
  const found = await ctx.discordBotTest(bot, guild).catch(() => null);
  if (found === null) throw new SetupFailure("not_authorized", "Discord rejected the bot token: run `command-center setup tokens --discord` with a new one");
  if (found.guild_name === null) throw new SetupFailure("not_authorized", `the bot is not in server ${guild}: add it with the OAuth2 URL Generator (scopes bot and applications.commands) first`);
  return guild;
}

/** The team: the Slack CLI's login, or, for a manual setup, the tokens in the env file. */
async function findTeam(ctx: SetupContext, manual: boolean): Promise<string> {
  if (manual) {
    loadEnvFile(join(ctx.stateDir, "env"));
    const bot = process.env.SLACK_BOT_TOKEN;
    if (!bot) throw new SetupFailure("invalid_input", "no bot token: run `command-center setup tokens` first, or pass --team");
    return (await ctx.authTest(bot)).team_id;
  }
  const cli = await findSlackCli(ctx);
  const teams = cli ? await authorizedTeams(ctx, cli) : [];
  if (teams.length === 1) return teams[0]!.team_id;
  if (teams.length === 0) throw new SetupFailure("not_authorized", "the Slack CLI is not logged in to a workspace: run `command-center setup login` first");
  throw new SetupFailure("invalid_input", `the Slack CLI is logged in to ${teams.length} workspaces; pass --team (${teams.map((t) => t.team_id).join(", ")})`);
}

/** The machine's settings as YAML data. */
function buildSettings(o: Omit<InitOptions, "port"> & { team: string; port: number }): Record<string, unknown> {
  const slack: Record<string, string> = { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: o.team };
  if (o.name) slack.app_name = o.name;
  const discord = o.discord && { bot_token: "env:DISCORD_BOT_TOKEN", guild_id: o.team, ...(o.discord.channel ? { channel_name: o.discord.channel } : {}) };
  return {
    ...(discord ? { discord } : { slack }),
    owners: [...new Set(o.owners)],
    ...(o.machine ? { machine: o.machine } : {}),
    web: { port: o.port },
  };
}
