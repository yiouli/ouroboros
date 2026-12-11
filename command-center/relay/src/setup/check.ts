import { existsSync } from "node:fs";
import { resolveClaude } from "../claude.js";
import type { SetupContext } from "./context.js";
import { findSlackCli, newerVersion, SLACK_CLI_INSTALL, TESTED_SLACK_CLI } from "./slack-cli.js";

/** The oldest Node.js the command center runs on (its package.json `engines`); the service runs on this same Node.js. */
export const MIN_NODE = "24.0.0";

/**
 * `command-center setup check`: Node.js, a logged-in Claude Code, the Slack CLI, and the command
 * center built in this checkout (`viewer`, the name the setup skill reads). It never fails on what it
 * finds: the skill reads the fields and decides, for example offering the installer.
 */
export async function check(ctx: SetupContext, nodeVersion = process.versions.node) {
  const warnings: string[] = [];
  let claudeLoggedIn = false;
  let claudePath: string | null = null;
  try {
    const claude = resolveClaude(undefined, ctx.env, ctx.platform);
    claudePath = claude.command;
    // Ask with the environment the service will have, not this shell's: a token or API key set
    // here, or another CLAUDE_CONFIG_DIR, doesn't reach the service's sessions.
    const r = await ctx.exec(claude.command, ["auth", "status"], { env: serviceEnv(ctx.env), timeoutMs: 30_000 });
    try {
      claudeLoggedIn = r.code === 0 && (JSON.parse(r.stdout) as { loggedIn?: boolean }).loggedIn === true;
    } catch {
      claudeLoggedIn = false;
    }
  } catch {
    claudePath = null;
  }
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]) {
    if (ctx.env[k]) warnings.push(`${k} is set here but won't reach the command center's service; its sessions use the Claude login stored for this user`);
  }
  const cli = await findSlackCli(ctx);
  if (cli?.version && newerVersion(cli.version, TESTED_SLACK_CLI)) {
    warnings.push(`Slack CLI ${cli.version} is newer than the tested ${TESTED_SLACK_CLI}; if a setup step fails, report its output`);
  }
  const nodeOk = !newerVersion(MIN_NODE, nodeVersion);
  const built = existsSync(ctx.viewerMain);
  return {
    node: { version: nodeVersion, ok: nodeOk },
    claude: claudePath,
    /** Whether the command center's service will find a Claude login (the one stored for this user). */
    claude_logged_in: claudeLoggedIn,
    slack_cli: cli,
    ...(cli ? {} : { slack_cli_install: SLACK_CLI_INSTALL }),
    viewer: { main: ctx.viewerMain, built, node_ok: nodeOk, min_node: MIN_NODE },
    // The service is the command center: setup can't go on without it built and a Node.js that runs it.
    ready: nodeOk && built && claudeLoggedIn && cli !== null,
    warnings,
  };
}

/** The environment a user service starts with: the user's identity and a PATH, nothing from this shell's session. */
export function serviceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ["HOME", "USER", "LOGNAME", "PATH", "LANG", "XDG_RUNTIME_DIR"]) if (env[k]) out[k] = env[k];
  return out;
}
