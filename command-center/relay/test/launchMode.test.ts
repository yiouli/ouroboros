import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { runHook } from "../src/launch/hooks.js";
import { checkKeptTokens, dropRejectedToken, manifestHash } from "../src/launch/keptTokens.js";
import { launchFailed, readLaunchFailure } from "../src/launch/launchFailure.js";
import { credentialsFile, launchMode } from "../src/launch/launchMode.js";

const MANIFEST = '{"display_information":{"name":"Eng Bot"}}\n';

/** A state folder after a start through the Slack CLI kept both tokens for MANIFEST, and the CLI's credentials file. */
function kept(o: { tokens?: string; hash?: string } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-mode-"));
  writeFileSync(join(stateDir, "env"), o.tokens ?? "SLACK_APP_TOKEN=xapp-kept\nSLACK_BOT_TOKEN=xoxb-kept\n", { mode: 0o600 });
  writeFileSync(join(stateDir, "manifest.sha256"), `${o.hash ?? manifestHash(MANIFEST)}\n`, { mode: 0o600 });
  const credentials = join(stateDir, "credentials.json");
  writeFileSync(credentials, "{}");
  utimesSync(credentials, new Date(1_000_000), new Date(1_000_000));
  return { stateDir, credentials };
}

describe("how a launch starts (GH-481)", () => {
  it("starts directly from kept tokens when the app's settings are the ones the CLI last applied", () => {
    const s = kept();
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "direct", reason: "kept_tokens" });
  });

  it("goes through the Slack CLI when a token is missing", () => {
    expect(launchMode(kept({ tokens: "SLACK_BOT_TOKEN=xoxb-kept\n" }).stateDir, MANIFEST, "/nowhere")).toEqual({ mode: "cli", reason: "no_tokens" });
    const none = mkdtempSync(join(tmpdir(), "cc-launch-mode-"));
    expect(launchMode(none, MANIFEST, "/nowhere")).toEqual({ mode: "cli", reason: "no_tokens" });
  });

  it("goes through the Slack CLI when the installed release's manifest differs from the applied one", () => {
    const s = kept({ hash: "0".repeat(64) });
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "cli", reason: "settings_changed" });
  });

  it("starts directly on the old settings while they wait for a login, until the CLI's credentials change", () => {
    const s = kept({ hash: "0".repeat(64) });
    writeFileSync(join(s.stateDir, "settings-wait.json"), JSON.stringify({ manifest_sha256: manifestHash(MANIFEST), failed_at: 2_000_000 }));
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "direct", reason: "settings_wait" });
    expect(launchMode(s.stateDir, MANIFEST, "/nowhere")).toEqual({ mode: "direct", reason: "settings_wait" });
    utimesSync(s.credentials, new Date(3_000_000), new Date(3_000_000));
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "cli", reason: "settings_changed" });
  });

  it("a wait recorded for another release's manifest doesn't hold this one back", () => {
    const s = kept({ hash: "0".repeat(64) });
    writeFileSync(join(s.stateDir, "settings-wait.json"), JSON.stringify({ manifest_sha256: "f".repeat(64), failed_at: 2_000_000 }));
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "cli", reason: "settings_changed" });
  });

  it("reads the Slack CLI's login from SLACK_CONFIG_DIR when the service has one", () => {
    expect(credentialsFile({ SLACK_CONFIG_DIR: "/cfg", HOME: "/home/op" })).toBe("/cfg/credentials.json");
    expect(credentialsFile({ HOME: "/home/op" })).toBe("/home/op/.slack/credentials.json");
  });
});

describe("the kept tokens are checked before a direct start (GH-481)", () => {
  const ok = { authTest: async () => {}, connectionsOpen: async () => {} };
  const slackError = (error: string) => Object.assign(new Error(`An API error occurred: ${error}`), { data: { error } });

  it("passes when Slack accepts both", async () => {
    expect(await checkKeptTokens({ appToken: "xapp-1", botToken: "xoxb-1" }, ok)).toEqual({ ok: true });
  });

  it("names the token Slack rejected", async () => {
    const app = await checkKeptTokens({ appToken: "xapp-1", botToken: "xoxb-1" }, { ...ok, connectionsOpen: async () => { throw slackError("invalid_auth"); } });
    expect(app).toEqual({ ok: false, rejected: "app", error: "invalid_auth" });
    const bot = await checkKeptTokens({ appToken: "xapp-1", botToken: "xoxb-1" }, { ...ok, authTest: async () => { throw slackError("token_revoked"); } });
    expect(bot).toEqual({ ok: false, rejected: "bot", error: "token_revoked" });
  });

  it("tells a network failure from a rejection", async () => {
    const r = await checkKeptTokens({ appToken: "xapp-1", botToken: "xoxb-1" }, { ...ok, authTest: async () => { throw new Error("getaddrinfo ENOTFOUND slack.com"); } });
    expect(r).toEqual({ ok: false, rejected: null, error: "getaddrinfo ENOTFOUND slack.com" });
  });

  it("drops a rejected app-level token and keeps the bot token for the failure step; a rejected bot token takes both", () => {
    const s = kept();
    dropRejectedToken(s.stateDir, "app");
    expect(readFileSync(join(s.stateDir, "env"), "utf8")).toBe("SLACK_BOT_TOKEN=xoxb-kept\n");
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "cli", reason: "no_tokens" });
    const t = kept();
    dropRejectedToken(t.stateDir, "bot");
    expect(readFileSync(join(t.stateDir, "env"), "utf8")).toBe("");
  });
});

describe("a failed launch after the kept tokens (GH-481)", () => {
  const client = () => async () => {};
  const log = (stateDir: string, text: string) => writeFileSync(join(stateDir, "launcher.log"), text);

  it("names rejected kept tokens saved_tokens, not a Slack login, and marks no dashboard with them", async () => {
    const s = kept();
    log(s.stateDir, "command-center: launch direct (kept_tokens)\ncommand-center: kept tokens rejected (invalid_auth)\n");
    const f = await launchFailed(s.stateDir, 0, { client, now: 1 });
    expect(f).toMatchObject({ cause: "saved_tokens", attempts: 1 });
    const g = await launchFailed(s.stateDir, 0, { client, now: 2 });
    expect(g).toMatchObject({ cause: "saved_tokens", attempts: 2, marked: null });
  });

  it("names a lapsed login on the launch through the CLI that follows a rejection", async () => {
    const s = kept();
    log(s.stateDir, "command-center: launch cli (no_tokens)\nThe given refresh token is invalid (invalid_refresh_token)\n");
    expect(await launchFailed(s.stateDir, 0, { client, now: 1 })).toMatchObject({ cause: "slack_login" });
  });

  it("records that changed settings wait for a login when the launch through the CLI for them failed on it", async () => {
    const s = kept({ hash: "0".repeat(64) });
    log(s.stateDir, "command-center: launch cli (settings_changed)\nYour access token has expired (token_expired)\n");
    await launchFailed(s.stateDir, 0, { client, now: 5_000_000, reason: "settings_changed", manifest: MANIFEST });
    expect(JSON.parse(readFileSync(join(s.stateDir, "settings-wait.json"), "utf8"))).toEqual({ manifest_sha256: manifestHash(MANIFEST), failed_at: 5_000_000 });
    expect(launchMode(s.stateDir, MANIFEST, s.credentials)).toEqual({ mode: "direct", reason: "settings_wait" });
  });

  it("records no wait for a failure that isn't the login, or a launch that wasn't for changed settings", async () => {
    const s = kept({ hash: "0".repeat(64) });
    log(s.stateDir, "getaddrinfo ENOTFOUND slack.com\n");
    await launchFailed(s.stateDir, 0, { client, now: 1, reason: "settings_changed", manifest: MANIFEST });
    expect(existsSync(join(s.stateDir, "settings-wait.json"))).toBe(false);
    log(s.stateDir, "Your access token has expired (token_expired)\n");
    await launchFailed(s.stateDir, 0, { client, now: 2, reason: "no_tokens", manifest: MANIFEST });
    expect(existsSync(join(s.stateDir, "settings-wait.json"))).toBe(false);
    expect(readLaunchFailure(s.stateDir)).toMatchObject({ cause: "slack_login" });
  });
});

describe("the mode hook (GH-481)", () => {
  const saved = { ...process.env };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cc-mode-hook-"));
    writeFileSync(join(dir, "config.yaml"), stringify({ slack: { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: "T0TEAM", app_name: "Eng Bot" }, owners: ["U1"] }));
    mkdirSync(join(dir, "slack"));
    Object.assign(process.env, { PIXIE_RELAY_CONFIG: join(dir, "config.yaml"), PIXIE_RELAY_STATE_DIR: dir, SLACK_CONFIG_DIR: join(dir, "slack") });
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("prints the mode and its reason on standard output, for launch.sh to read", async () => {
    let out = "";
    expect(await runHook("mode", (s) => (out += s))).toBe(0);
    expect(out).toBe("cli no_tokens\n");
    let manifest = "";
    await runHook("get-manifest", (s) => (manifest += s));
    writeFileSync(join(dir, "env"), "SLACK_APP_TOKEN=xapp-kept\nSLACK_BOT_TOKEN=xoxb-kept\n", { mode: 0o600 });
    writeFileSync(join(dir, "manifest.sha256"), `${manifestHash(manifest)}\n`);
    out = "";
    await runHook("mode", (s) => (out += s));
    expect(out).toBe("direct kept_tokens\n");
  });
});
