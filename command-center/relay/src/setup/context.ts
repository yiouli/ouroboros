import { execFile } from "node:child_process";
import { PACKAGE_ROOT } from "../launch/app-project.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultStateDir, expandHome } from "../config.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell. A missing program is exit code 127. Tests replace it with fakes. */
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number }) => Promise<ExecResult>;

export const realExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
        const code = !e ? 0 : e.code === "ENOENT" ? 127 : typeof e.code === "number" ? e.code : 1;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    // A child that exits before reading its input closes the pipe; that is its answer, not a crash.
    child.stdin?.on("error", () => {});
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });

/** Checks a Slack token and says who it belongs to (`auth.test`). Tests replace it. */
export type AuthTest = (botToken: string) => Promise<{ team_id: string; user_id: string; user: string }>;
/** Checks an app-level token can open a Socket Mode connection. Tests replace it. */
export type AppTokenTest = (appToken: string) => Promise<void>;
/** Who a Discord bot token is, and the name of server `guild` when the bot is in it, else null. */
export type DiscordBotTest = (botToken: string, guild?: string) => Promise<{ user_id: string; user: string; guild_name: string | null }>;

/** Everything a setup step touches outside its own code, so tests can fake the Slack CLI and the service manager. */
export interface SetupContext {
  stateDir: string;
  /** The settings file setup writes and the service reads. */
  configPath: string;
  /** Whether the settings are somewhere the service wouldn't look by default, so its unit must name them. */
  configPathIsCustom: boolean;
  home: string;
  platform: NodeJS.Platform;
  /** The CPU, as `process.arch` names it; with `platform` it picks the release archive (design §7.4). */
  arch: string;
  env: NodeJS.ProcessEnv;
  exec: Exec;
  authTest: AuthTest;
  appTokenTest: AppTokenTest;
  discordBotTest: DiscordBotTest;
  /** The command center's built entry: the one in the repository this package sits in. */
  viewerMain: string;
  /** The folder holding `command-center/` that this command runs from: a release folder or a checkout (design §7.4). */
  install: string;
  /** Waits between polls. */
  sleep(ms: number): Promise<void>;
  now(): number;
}

export function setupContext(opts: { stateDir?: string; env?: NodeJS.ProcessEnv } = {}): SetupContext {
  const env = opts.env ?? process.env;
  const stateDir = opts.stateDir ? expandHome(opts.stateDir) : defaultStateDir(env);
  const configPath = env.PIXIE_RELAY_CONFIG ? expandHome(env.PIXIE_RELAY_CONFIG) : join(stateDir, "config.yaml");
  return {
    stateDir,
    configPath,
    configPathIsCustom: configPath !== join(defaultStateDir({}), "config.yaml"),
    home: homedir(),
    platform: process.platform,
    arch: process.arch,
    env,
    exec: realExec,
    authTest: slackAuthTest,
    appTokenTest: slackAppTokenTest,
    discordBotTest,
    viewerMain: join(PACKAGE_ROOT, "..", "dist", "main.js"),
    install: join(PACKAGE_ROOT, "..", ".."),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
  };
}

async function slackAuthTest(botToken: string) {
  const { WebClient } = await import("@slack/web-api");
  const r = await new WebClient(botToken, { retryConfig: { retries: 1 } }).auth.test();
  return { team_id: String(r.team_id), user_id: String(r.user_id), user: String(r.user ?? "") };
}

async function discordBotTest(botToken: string, guild?: string) {
  const { REST, Routes } = await import("discord.js");
  const rest = new REST().setToken(botToken);
  const me = await rest.get(Routes.user("@me"));
  const user = typeof me === "object" && me !== null ? me : {};
  let guildName: string | null = null;
  if (guild !== undefined) {
    const found = await rest.get(Routes.guild(guild)).catch(() => null);
    guildName = typeof found === "object" && found !== null && "name" in found ? String(found.name) : null;
  }
  return { user_id: "id" in user ? String(user.id) : "", user: "username" in user ? String(user.username) : "", guild_name: guildName };
}

async function slackAppTokenTest(appToken: string) {
  const { WebClient } = await import("@slack/web-api");
  await new WebClient(appToken, { retryConfig: { retries: 1 } }).apps.connections.open();
}
