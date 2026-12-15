/* The one place that knows which chat tool a command center uses (docs/discord-chat/design.md): it reads that tool's
   settings and builds its messenger. Everything else works through the Messenger interface. */
import { resolveSecret, slackSettings, type Settings } from "../config.js";
import { AppSettingsLogin } from "../launch/appSettingsLogin.js";
import type { Logger } from "../log.js";
import type { Messenger } from "../messenger.js";
import { setupContext } from "../setup/context.js";
import { SlackMessenger } from "../slack/messenger.js";
import { SocketModeTransport, WebMessengerApi } from "../slack/messenger-web.js";
import { DiscordJsApi } from "../discord/discordjs.js";
import { DiscordMessenger } from "../discord/messenger.js";

/** A chat tool's connection settings, with its secrets read. */
export type ChatConnection =
  | { kind: "slack"; appToken: string; botToken: string; teamId: string; appName: string }
  | { kind: "discord"; botToken: string; guildId: string; channelName: string };

/** Reads the chat tool's settings and secrets; throws when a secret isn't set. */
export function chatConnectionOf(config: Settings): ChatConnection {
  if (config.discord !== undefined)
    return { kind: "discord", botToken: resolveSecret(config.discord.bot_token), guildId: config.discord.guild_id, channelName: config.discord.channel_name };
  const slack = slackSettings(config);
  return {
    kind: "slack",
    appToken: resolveSecret(slack.app_token),
    botToken: resolveSecret(slack.bot_token),
    teamId: slack.team_id,
    appName: slack.app_name,
  };
}

export interface MessengerOptions {
  stateDir: string;
  machine: string;
  /** The command center's owner, whose direct messages go to the supervisor. */
  owner?: string;
  logger: Logger;
}

/** Builds the messenger of the tool `chat` names. */
export function createMessenger(chat: ChatConnection, options: MessengerOptions): Messenger {
  if (chat.kind === "discord") {
    if (options.owner === undefined) throw new Error("a Discord command center needs its owner's user id");
    return new DiscordMessenger(new DiscordJsApi(chat.botToken, chat.guildId), { owner: options.owner, channelName: chat.channelName, log: (msg) => options.logger.warn(msg) });
  }
  const messenger = new SlackMessenger(new WebMessengerApi(chat.botToken), new SocketModeTransport(chat.appToken, options.logger), {
    ...(options.owner === undefined ? {} : { owner: options.owner }),
    log: (msg) => options.logger.warn(msg),
  });
  // App settings the launcher couldn't push wait on the Slack CLI's login, which the owner renews from the direct messages.
  messenger.login = new AppSettingsLogin({
    ctx: setupContext({ stateDir: options.stateDir }),
    teamId: chat.teamId,
    appName: chat.appName,
    machine: options.machine,
    post: async (text, thread) => (await messenger.postDm(text, thread)).id,
    log: (msg) => options.logger.info(msg),
  });
  return messenger;
}
