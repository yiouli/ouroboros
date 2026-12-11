import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";

/**
 * `command-center setup tokens`, for the manual setup only (relay README, Manual setup). Reads the app-level and bot tokens
 * from standard input, never from arguments, checks both with Slack, and writes the 0600 env file.
 * Prints the team and the bot, never a token.
 */
export async function tokens(ctx: SetupContext, input: string) {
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
  mkdirSync(ctx.stateDir, { recursive: true, mode: 0o700 });
  const envFile = join(ctx.stateDir, "env");
  writeFileSync(envFile, `SLACK_APP_TOKEN=${appToken}\nSLACK_BOT_TOKEN=${botToken}\n`, { mode: 0o600 });
  if (ctx.platform !== "win32") chmodSync(envFile, 0o600);
  return { team_id: who.team_id, bot_user_id: who.user_id, bot_handle: who.user, env_file: envFile };
}

/** Slack's error code, without anything that could echo a token. */
function slackError(err: unknown): string {
  const code = (err as { data?: { error?: string } })?.data?.error;
  return code ?? (err instanceof Error ? err.message.replace(/x(app|oxb)-[A-Za-z0-9-]+/g, "x$1-…") : "unknown error");
}
