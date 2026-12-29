import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";

/**
 * `command-center setup tokens`, for the manual setup only (relay README, Manual setup). Reads the app-level and bot tokens
 * from standard input, never from arguments, checks both with Slack, and writes the 0600 env file; with `--discord`,
 * the Discord bot's token, checked with Discord. Prints the team and the bot, never a token.
 */
export async function tokens(ctx: SetupContext, input: string, chat: "slack" | "discord" = "slack") {
  if (chat === "discord") return discordToken(ctx, input);
  const appToken = /\bxapp-[A-Za-z0-9-]+/.exec(input)?.[0];
  const botToken = /\bxoxb-[A-Za-z0-9-]+/.exec(input)?.[0];
  if (!appToken || !botToken) throw new SetupFailure("invalid_input", "standard input must hold an app-level token (xapp-…) and a bot token (xoxb-…)");
  let who: Awaited<ReturnType<SetupContext["authTest"]>>;
  try {
    who = await ctx.authTest(botToken);
  } catch (err) {
    throw new SetupFailure("not_authorized", `Slack rejected the bot token: ${slackError(err)}`);
  }
  try {
    await ctx.appTokenTest(appToken);
  } catch (err) {
    throw new SetupFailure("not_authorized", `Slack rejected the app-level token (it needs connections:write): ${slackError(err)}`);
  }
  return { team_id: who.team_id, bot_user_id: who.user_id, bot_handle: who.user, env_file: writeEnvFile(ctx, `SLACK_APP_TOKEN=${appToken}\nSLACK_BOT_TOKEN=${botToken}\n`) };
}

/** Discord's bot token, from standard input: checked with Discord, then written to the env file. */
async function discordToken(ctx: SetupContext, input: string) {
  const botToken = /[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}/.exec(input)?.[0];
  if (!botToken) throw new SetupFailure("invalid_input", "standard input must hold the Discord bot's token, from the Bot page of its application in the Discord developer portal");
  let who: Awaited<ReturnType<SetupContext["discordBotTest"]>>;
  try {
    who = await ctx.discordBotTest(botToken);
  } catch {
    throw new SetupFailure("not_authorized", "Discord rejected the bot token: reset it on the Bot page and paste the new one");
  }
  return { bot_user_id: who.user_id, bot_handle: who.user, env_file: writeEnvFile(ctx, `DISCORD_BOT_TOKEN=${botToken}\n`) };
}

/** Writes the 0600 env file the service reads its tokens from. */
function writeEnvFile(ctx: SetupContext, content: string): string {
  mkdirSync(ctx.stateDir, { recursive: true, mode: 0o700 });
  const envFile = join(ctx.stateDir, "env");
  writeFileSync(envFile, content, { mode: 0o600 });
  if (ctx.platform !== "win32") chmodSync(envFile, 0o600);
  return envFile;
}

/** Slack's error code, without anything that could echo a token. */
function slackError(err: unknown): string {
  const code = (err as { data?: { error?: string } })?.data?.error;
  return code ?? (err instanceof Error ? err.message.replace(/x(app|oxb)-[A-Za-z0-9-]+/g, "x$1-…") : "unknown error");
}
