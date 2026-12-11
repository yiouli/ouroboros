import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { launchFailed, readLaunchFailure } from "../src/launch/launchFailure.js";

/** What the Slack CLI printed on 2026-11-03, when its login could no longer be renewed (GH-479). */
const EXPIRED = [
  "Check /home/op/.slack/logs/slack-debug-20261103.log for error logs",
  "The following error was returned by the auth.test Slack API method",
  "",
  "Your access token has expired (token_expired)",
  "",
  "Suggestion",
  "   Use the command `slack login` to authenticate again",
  "",
].join("\n");

/** A state folder with two chat threads, one whose status line was never posted, and the launcher's log. */
function stateWith(o: { botToken?: boolean; log?: string } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-failed-"));
  const db = new DatabaseSync(join(stateDir, "chat.db"));
  db.exec("CREATE TABLE chat_threads (session_id TEXT, person TEXT, channel TEXT, root TEXT, project_dir TEXT, status_message TEXT)");
  db.exec("INSERT INTO chat_threads VALUES ('s1', 'U', 'D1', '1.0', '/w/app', '1.1'), ('s2', 'U', 'D1', '2.0', '/w/app', NULL)");
  db.close();
  if (o.botToken !== false) writeFileSync(join(stateDir, "env"), "SLACK_APP_TOKEN=xapp-saved\nSLACK_BOT_TOKEN=xoxb-saved\n", { mode: 0o600 });
  writeFileSync(join(stateDir, "launcher.log"), o.log ?? "");
  const updates: { channel: string; ts: string; text: string; blocks: unknown[] }[] = [];
  const tokens: string[] = [];
  /** The Slack client the launcher builds from the saved token: records the token and each update. */
  const client = (botToken: string) => {
    tokens.push(botToken);
    return async (a: (typeof updates)[number]) => {
      updates.push(a);
    };
  };
  return { stateDir, log: join(stateDir, "launcher.log"), updates, tokens, client };
}

const append = (file: string, text: string) => writeFileSync(file, text, { flag: "a" });
const size = (file: string) => statSync(file).size;

describe("a failed launch is recorded and shown on the status lines (GH-479)", () => {
  it("names an expired Slack login from this launch's lines, and marks each status line from the second failed launch in a row", async () => {
    const s = stateWith({ log: "command center started\n" });
    let from = size(s.log);
    append(s.log, EXPIRED);
    const first = await launchFailed(s.stateDir, from, { client: s.client, now: 1_000_000 });
    expect(first).toMatchObject({ cause: "slack_login", attempts: 1, since: 1_000_000 });
    expect(first.detail).toContain("token_expired");
    // One failed launch may be the login renewing itself on the next start: the status lines wait.
    expect(s.updates).toEqual([]);

    from = size(s.log);
    append(s.log, EXPIRED);
    const second = await launchFailed(s.stateDir, from, { client: s.client, now: 1_300_000 });
    expect(second).toMatchObject({ cause: "slack_login", attempts: 2, since: 1_000_000, last_at: 1_300_000 });
    expect(s.tokens).toEqual(["xoxb-saved"]);
    expect(s.updates.map((u) => `${u.channel} ${u.ts}`)).toEqual(["D1 1.1"]);
    expect(s.updates[0]!.text).toContain("Disconnected");

    // Once marked for a cause, later attempts leave the status lines alone.
    from = size(s.log);
    append(s.log, EXPIRED);
    expect(await launchFailed(s.stateDir, from, { client: s.client, now: 1_600_000 })).toMatchObject({ attempts: 3 });
    expect(s.updates).toHaveLength(1);
    expect(readLaunchFailure(s.stateDir)).toMatchObject({ cause: "slack_login", attempts: 3, marked: "slack_login" });
  });

  it("reads only the lines this launch wrote: an older login error doesn't name a later failure", async () => {
    const s = stateWith({ log: EXPIRED });
    const from = size(s.log);
    append(s.log, "Error: listen EADDRINUSE: address already in use :::3400\n");
    const f = await launchFailed(s.stateDir, from, { client: s.client, now: 1_000_000 });
    expect(f.cause).toBe("other");
    expect(f.detail).toContain("EADDRINUSE");
    await launchFailed(s.stateDir, size(s.log), { client: s.client, now: 1_300_000 });
    expect(s.updates).toHaveLength(1);
  });

  it("marks with the bot token kept in the env file, read as loadEnvFile reads it (GH-481)", async () => {
    const s = stateWith({ log: "" });
    writeFileSync(join(s.stateDir, "env"), "# written by hand\nSLACK_APP_TOKEN=xapp-kept\nSLACK_BOT_TOKEN=\"xoxb-kept\"\n", { mode: 0o600 });
    await launchFailed(s.stateDir, 0, { client: s.client, now: 1_000_000 });
    append(s.log, EXPIRED);
    await launchFailed(s.stateDir, 0, { client: s.client, now: 1_300_000 });
    expect(s.tokens).toEqual(["xoxb-kept"]);
    expect(s.updates.length).toBeGreaterThan(0);
  });

  it("marks nothing with only the bot.token an earlier release kept (GH-481)", async () => {
    const s = stateWith({ botToken: false, log: "" });
    writeFileSync(join(s.stateDir, "bot.token"), "xoxb-old\n", { mode: 0o600 });
    await launchFailed(s.stateDir, 0, { client: s.client, now: 1_000_000 });
    append(s.log, EXPIRED);
    await launchFailed(s.stateDir, 0, { client: s.client, now: 1_300_000 });
    expect(s.tokens).toEqual([]);
  });

  it("records the failure but marks nothing without a saved bot token", async () => {
    const s = stateWith({ botToken: false, log: "" });
    await launchFailed(s.stateDir, 0, { client: s.client, now: 1_000_000 });
    append(s.log, EXPIRED);
    const f = await launchFailed(s.stateDir, 0, { client: s.client, now: 1_300_000 });
    expect(f).toMatchObject({ cause: "slack_login", attempts: 2 });
    expect(s.updates).toEqual([]);
  });
});
