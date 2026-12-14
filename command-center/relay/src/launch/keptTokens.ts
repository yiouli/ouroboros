/* The tokens the last start through the Slack CLI kept, so the launcher can start the command center without the CLI's
   login, which lapses on a machine that was off (the command center design, §12, GH-481). */
import { createHash } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readEnvFile, statePaths } from "../config.js";

/** Hex SHA-256 of the manifest text the get-manifest hook prints. */
export function manifestHash(manifest: string): string {
  return createHash("sha256").update(manifest).digest("hex");
}

/**
 * Keeps both tokens in `<state dir>/env`, the manual setup's file, and the hash of the manifest the Slack CLI just
 * applied, and ends any wait for settings, since that manifest is now the app's. Each file is mode 0600, written whole.
 */
export function saveLaunchTokens(stateDir: string, tokens: { appToken: string; botToken: string }, manifest: string): void {
  const paths = statePaths(stateDir);
  writeWhole(paths.envFile, `SLACK_APP_TOKEN=${tokens.appToken}\nSLACK_BOT_TOKEN=${tokens.botToken}\n`);
  keepAppliedManifest(stateDir, manifest);
}

/** Keeps the hash of the manifest the app now has, and ends any wait for settings. */
export function keepAppliedManifest(stateDir: string, manifest: string): void {
  const paths = statePaths(stateDir);
  writeWhole(paths.manifestHash, `${manifestHash(manifest)}\n`);
  rmSync(paths.settingsWait, { force: true });
}

function writeWhole(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** The two Slack calls that tell whether a kept token still works. */
export interface KeptTokenApi {
  authTest(botToken: string): Promise<unknown>;
  connectionsOpen(appToken: string): Promise<unknown>;
}

export type TokenCheck = { ok: true } | { ok: false; rejected: "app" | "bot" | null; error: string };

/** Slack's answers that mean a token no longer works, as opposed to Slack being out of reach. */
const REJECTED = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]);

/** Checks both kept tokens with Slack before a direct start, naming the one Slack rejected. */
export async function checkKeptTokens(tokens: { appToken: string; botToken: string }, api: KeptTokenApi): Promise<TokenCheck> {
  for (const [which, call] of [
    ["bot", () => api.authTest(tokens.botToken)],
    ["app", () => api.connectionsOpen(tokens.appToken)],
  ] as const) {
    try {
      await call();
    } catch (err) {
      const code = (err as { data?: { error?: string } })?.data?.error;
      if (code && REJECTED.has(code)) return { ok: false, rejected: which, error: code };
      return { ok: false, rejected: null, error: code ?? (err instanceof Error ? err.message : String(err)).replace(/x(app|oxb)-[A-Za-z0-9-]+/g, "x$1-…") };
    }
  }
  return { ok: true };
}

/**
 * Removes a token Slack rejected from `<state dir>/env`, so the next launch goes through the Slack CLI. A rejected bot
 * token takes the app-level token with it; a bot token that still works stays for the failure step to mark with.
 */
export function dropRejectedToken(stateDir: string, which: "app" | "bot"): void {
  const paths = statePaths(stateDir);
  const kept = readEnvFile(paths.envFile);
  const lines = which === "bot" ? [] : kept.SLACK_BOT_TOKEN ? [`SLACK_BOT_TOKEN=${kept.SLACK_BOT_TOKEN}`] : [];
  writeWhole(paths.envFile, lines.map((l) => `${l}\n`).join(""));
}
