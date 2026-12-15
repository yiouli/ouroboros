import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { WebClient } from "@slack/web-api";
import { join } from "node:path";
import { defaultStateDir, loadEnvFile, loadSettings, migrateSettings, defaultConfigPath, resolveSecret, slackSettings, statePaths } from "../config.js";
import { PACKAGE_ROOT, readAppId } from "./app-project.js";
import { markAllStopped, type MarkStopped } from "../chat/stopped.js";
import { slackMarkStopped, type UpdateMessage } from "../slack/markStopped.js";
import { discordEditMessage, discordMarkStopped } from "../discord/markStopped.js";
import { killRunnerPids } from "./runnerPids.js";
import { clearLaunchFailure, launchFailed } from "./launchFailure.js";
import { manifestText } from "./manifest.js";
import { checkKeptTokens, dropRejectedToken, saveLaunchTokens, type KeptTokenApi } from "./keptTokens.js";
import { credentialsFile, isLaunchReason, launchMode } from "./launchMode.js";

/** Duplicates of the tokens the Slack CLI also sets. Nothing reads them, so the start hook removes them. */
export const DUPLICATE_TOKEN_VARS = ["SLACK_CLI_XAPP", "SLACK_CLI_XOXB"];

/**
 * The launch hooks (the command center design, §12), run by the Slack CLI from `slack-app/.slack/hooks.json`, plus
 * `target`, which the service unit uses to pick the app to run, and `failed`, which it runs when `slack run` fails.
 */
export async function runHook(name: string | undefined, out: (s: string) => void = (s) => process.stdout.write(s), args: string[] = []): Promise<number> {
  switch (name) {
    case "get-manifest": {
      // The CLI passes `--source <project dir>`; the manifest comes from the installed command center instead.
      const { config } = loadSettings();
      out(manifestText(slackSettings(config).app_name));
      return 0;
    }
    case "start": {
      // The Slack CLI sets these beside the tokens it hands the hook; nothing else does.
      const fromCli = Boolean(process.env.SLACK_CLI_XOXB);
      stripDuplicateTokens();
      // Keys of earlier releases leave the file before the service reads it.
      migrateSettings(defaultConfigPath());
      const { config } = loadSettings();
      const stateDir = defaultStateDir();
      loadEnvFile(statePaths(stateDir).envFile);
      if (config.discord !== undefined) {
        // A Discord command center has no Slack CLI and no app settings to push: the service starts at once.
        clearLaunchFailure(stateDir);
        return await runViewer(serviceCommand(config.web.port), { stateDir, markStopped: discordMarkStopped(discordEditMessage(resolveSecret(config.discord.bot_token))) });
      }
      const slack = slackSettings(config);
      const botToken = resolveSecret(slack.bot_token);
      if (args.includes("--direct")) {
        // Started without the Slack CLI: a token Slack no longer takes sends the next launch through the CLI (GH-481).
        const appToken = resolveSecret(slack.app_token);
        const check = await checkKeptTokens({ appToken, botToken }, slackTokenApi());
        if (!check.ok) {
          if (check.rejected) {
            dropRejectedToken(stateDir, check.rejected);
            process.stderr.write(`command-center: kept tokens rejected (${check.error})\n`);
          } else {
            process.stderr.write(`command-center: kept tokens could not be checked, retrying directly: ${check.error}\n`);
          }
          return 1;
        }
      }
      // The env file keeps the bot token now; an earlier release's copy goes (GH-481).
      rmSync(join(stateDir, "bot.token"), { force: true });
      // A later launch starts from these without the CLI, whose login lapses while the machine is off.
      if (fromCli) saveLaunchTokens(stateDir, { appToken: resolveSecret(slack.app_token), botToken }, manifestText(slack.app_name));
      clearLaunchFailure(stateDir);
      const client = new WebClient(botToken, { retryConfig: { retries: 1 } });
      return await runViewer(serviceCommand(config.web.port), {
        stateDir,
        markStopped: slackMarkStopped(async (a) => {
          await client.chat.update(a as any);
        }),
      });
    }
    case "mode": {
      const { config } = loadSettings();
      const { mode, reason } = launchMode(defaultStateDir(), manifestText(slackSettings(config).app_name), credentialsFile());
      process.stderr.write(`command-center: launch ${mode} (${reason})\n`);
      out(`${mode} ${reason}\n`);
      return 0;
    }
    case "target": {
      out(launchTarget().join(" ") + "\n");
      return 0;
    }
    case "failed": {
      const at = args.indexOf("--log-from");
      const from = at >= 0 ? Number.parseInt(args[at + 1] ?? "", 10) || 0 : 0;
      const client = (token: string) => {
        const web = new WebClient(token, { retryConfig: { retries: 1 } });
        return async (a: Parameters<UpdateMessage>[0]) => {
          await web.chat.update(a as any);
        };
      };
      const r = args.indexOf("--reason");
      const given = r >= 0 ? args[r + 1] : undefined;
      const reason = isLaunchReason(given) ? given : undefined;
      // A settings file that doesn't load leaves no manifest, and so no wait for settings to record.
      const manifest = (() => {
        try {
          return manifestText(slackSettings(loadSettings().config).app_name);
        } catch {
          return undefined;
        }
      })();
      const f = await launchFailed(defaultStateDir(), from, { client, reason, manifest });
      out(`command-center: launch ${f.attempts} failed since ${new Date(f.since).toISOString()} (${f.cause}): ${f.detail}\n`);
      return 0;
    }
    default:
      process.stderr.write("usage: command-center hook get-manifest|start [--direct]|mode|target|failed\n");
      return 1;
  }
}

/**
 * Runs the command center with the launcher's environment and so its tokens. The launcher's signals
 * go to it, and its exit code is the hook's. When it exits for any reason, each status line it recorded
 * is marked disconnected (again, after a clean stop), so a crash or a kill shows in Slack before the
 * user service restarts it (the command center design, §12).
 */
export async function runViewer(command: string[], after?: { stateDir: string; markStopped: MarkStopped; limitMs?: number }): Promise<number> {
  // One service per state folder: a second launcher neither starts one nor marks the first's status lines.
  const lock = after ? takeLock(statePaths(after.stateDir).lock) : { held: true as const, release: () => {} };
  if (!lock.held) {
    process.stderr.write(`command-center: another command center runs for this state folder (pid ${lock.by}); not starting a second\n`);
    return 1;
  }
  // A stop sends more than one signal: systemd's SIGTERM reaches every process at once, and the Slack
  // CLI sends its own SIGINT a moment later, often after the child is gone. With no handler, that one
  // would end this process before it marks the status lines.
  const hold = () => {};
  process.on("SIGINT", hold);
  process.on("SIGTERM", hold);
  try {
    const code = await runChild(command);
    // A session process runs in a group of its own; none outlives the service that started it.
    if (after) await killRunnerPids(statePaths(after.stateDir).runnerPids).catch(() => 0);
    if (after) await markAllStopped(after.stateDir, after.markStopped, after.limitMs).catch(() => 0);
    return code;
  } finally {
    process.off("SIGINT", hold);
    process.off("SIGTERM", hold);
    lock.release();
  }
}

/** Takes `<state dir>/service.lock` for this process, unless a live process holds it. */
function takeLock(file: string): { held: true; release: () => void } | { held: false; by: number } {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return { held: true, release: () => rmSync(file, { force: true }) };
    } catch {
      const by = Number.parseInt(readFileSync(file, "utf8"), 10);
      if (Number.isInteger(by) && alive(by)) return { held: false, by };
      // The launcher that held it is gone: its lock is stale.
      rmSync(file, { force: true });
    }
  }
  return { held: true, release: () => {} };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runChild(command: string[]): Promise<number> {
  const [file, ...args] = command;
  const child = spawn(file!, args, { stdio: "inherit", env: process.env });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  return new Promise((resolve, reject) => {
    const done = () => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    };
    child.once("error", (err) => {
      done();
      reject(err);
    });
    child.once("exit", (code, signal) => {
      done();
      // A child killed by a signal exits the way a shell reports it: 128 plus the signal's number.
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

/** The command center's own command line: this Node, its built entry beside this package, the settings' port. */
export function serviceCommand(port: number): string[] {
  // PIXIE_COMMAND_CENTER_MAIN points a test at an entry of its own.
  const main = process.env.PIXIE_COMMAND_CENTER_MAIN ?? join(PACKAGE_ROOT, "..", "dist", "main.js");
  return [process.execPath, main, "--port", String(port)];
}

/** Slack's own check of each kept token, with the connection address `apps.connections.open` returns discarded. */
function slackTokenApi(): KeptTokenApi {
  const opts = { retryConfig: { retries: 0 }, timeout: 10_000 };
  return {
    authTest: (botToken) => new WebClient(botToken, opts).auth.test(),
    connectionsOpen: (appToken) => new WebClient(appToken, opts).apps.connections.open(),
  };
}

/** Removes the Slack CLI's duplicate token names before the service starts. */
export function stripDuplicateTokens(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of DUPLICATE_TOKEN_VARS) delete env[k];
}

/**
 * The `slack run` arguments that pick the app: the recorded app once the first launch has created it,
 * so restarts never create a second one, or the team on the first launch.
 */
export function launchTarget(configPath?: string): string[] {
  const slack = slackSettings(loadSettings(configPath).config);
  const app = readAppId(defaultStateDir(), slack.team_id);
  return app ? ["--app", app] : ["--team", slack.team_id];
}
