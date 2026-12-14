import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";

/** What the official installer's `slack _fingerprint` prints; another program named `slack` won't. */
export const SLACK_FINGERPRINT = "d41d8cd98f00b204e9800998ecf8427e";
/** The newest Slack CLI the hooks and flags were tested against; a newer one gets a warning, since its flags may change. */
export const TESTED_SLACK_CLI = "4.10.0";
/** The Slack CLI's own installer, for the skill to offer when the CLI is missing. */
export const SLACK_CLI_INSTALL = "curl -fsSL https://downloads.slack-edge.com/slack-cli/install.sh | bash";

export interface SlackCli {
  path: string;
  version?: string;
}

/** Finds the official Slack CLI: the installer's path first, then `slack` on PATH if its fingerprint matches. */
export async function findSlackCli(ctx: SetupContext): Promise<SlackCli | null> {
  const candidates = [join(ctx.home, ".slack", "bin", "slack")];
  for (const dir of (ctx.env.PATH ?? "").split(delimiter)) if (dir) candidates.push(join(dir, "slack"));
  for (const path of candidates) {
    if (!executable(path)) continue;
    if (path !== candidates[0]) {
      const fp = await ctx.exec(path, ["_fingerprint"], { timeoutMs: 15_000 });
      if (fp.code !== 0 || fp.stdout.trim() !== SLACK_FINGERPRINT) continue;
    }
    const v = await ctx.exec(path, ["version", "--skip-update"], { timeoutMs: 15_000 });
    const version = /v?(\d+\.\d+\.\d+)/.exec(v.stdout)?.[1];
    return version ? { path, version } : { path };
  }
  return null;
}

/** The Slack CLI, or the `slack_cli_missing` failure the skill offers to fix. */
export async function requireSlackCli(ctx: SetupContext): Promise<SlackCli> {
  const cli = await findSlackCli(ctx);
  if (!cli) throw new SetupFailure("slack_cli_missing", `the Slack CLI is not installed. Install it with: ${SLACK_CLI_INSTALL}`, { install: SLACK_CLI_INSTALL });
  return cli;
}

/**
 * Runs the Slack CLI non-interactively: no update check, no colors, standard input closed. A
 * `SLACK_CONFIG_DIR` (where the CLI keeps its login) is created first: the CLI fails on a missing one.
 */
export function slack(ctx: SetupContext, cli: SlackCli, args: string[], opts: { cwd?: string } = {}) {
  const configDir = ctx.env.SLACK_CONFIG_DIR;
  if (configDir && !existsSync(configDir)) mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return ctx.exec(cli.path, [...args, "--skip-update", "--no-color"], { cwd: opts.cwd, input: "", env: ctx.env, timeoutMs: 120_000 });
}

/** The ticket in `slack login --no-prompt` output (`/slackauthticket <ticket>`). */
export function parseTicket(output: string): string | undefined {
  return /\/slackauthticket\s+(\S+)/.exec(output)?.[1];
}

export interface AuthorizedTeam {
  team_id: string;
  team_name: string;
  user_id: string;
}

/**
 * The teams in `slack auth list` output, which looks like:
 *
 *     gopixie (Team ID: T0123)
 *     User ID: U0456
 *     Last Updated: …
 */
export function parseAuthList(output: string): AuthorizedTeam[] {
  const teams: AuthorizedTeam[] = [];
  const re = /^(.*?)\(Team ID: ([TE][A-Z0-9]+)\)/gm;
  const starts = [...output.matchAll(re)];
  starts.forEach((m, i) => {
    const block = output.slice(m.index, starts[i + 1]?.index ?? output.length);
    const user = /User ID:\s*([UW][A-Z0-9]+)/.exec(block)?.[1] ?? "";
    const name = m[1]!.replace(/\bACTIVE\b/g, "").replace(/[^\w .'-]/g, "").trim();
    teams.push({ team_id: m[2]!, team_name: name, user_id: user });
  });
  return teams;
}

/** The teams the Slack CLI is logged in to. */
export async function authorizedTeams(ctx: SetupContext, cli: SlackCli): Promise<AuthorizedTeam[]> {
  const r = await slack(ctx, cli, ["auth", "list"]);
  return r.code === 0 ? parseAuthList(r.stdout + "\n" + r.stderr) : [];
}

/** Whether `a` is a newer version than `b` (both `x.y.z`). */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
