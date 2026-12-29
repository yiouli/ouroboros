import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AppSettingsLogin } from "../src/launch/appSettingsLogin.js";
import { manifestHash } from "../src/launch/keptTokens.js";
import { manifestText } from "../src/launch/manifest.js";
import type { Exec, SetupContext } from "../src/setup/context.js";

const TEAM = "T0TEAM";
const APP = "A0APP";
const APP_NAME = "Ouroboros magicbox";
const AUTH_LIST = `\nws (Team ID: ${TEAM})\nUser ID: U0ME\n`;
const LAPSED = "The following error was returned by the auth.test Slack API method\n\nYour user account authorization isn't valid (invalid_auth)\n";

/**
 * A state folder the launcher started directly while the build's app settings wait: the Slack CLI's app record, a kept
 * hash of an older manifest, and a fake Slack CLI whose login has lapsed until the code GOODCODE completes it.
 */
function world(o: { applied?: boolean; appRecord?: boolean; pushError?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cc-app-settings-"));
  const home = join(root, "home");
  const stateDir = join(root, "state");
  const slackPath = join(home, ".slack", "bin", "slack");
  mkdirSync(join(slackPath, ".."), { recursive: true });
  writeFileSync(slackPath, "#!/bin/sh\n");
  chmodSync(slackPath, 0o755);
  mkdirSync(join(stateDir, "slack-app", ".slack"), { recursive: true });
  if (o.appRecord !== false) writeFileSync(join(stateDir, "slack-app", ".slack", "apps.dev.json"), JSON.stringify({ [TEAM]: { app_id: APP, team_id: TEAM } }));
  writeFileSync(join(stateDir, "manifest.sha256"), `${o.applied ? manifestHash(manifestText(APP_NAME)) : "0".repeat(64)}\n`);
  writeFileSync(join(stateDir, "settings-wait.json"), "{}");
  const state = { loggedIn: false, ticket: "", issued: 0, pushes: 0, pushCwd: "" };
  const exec: Exec = async (cmd, args, opts) => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
    if (cmd !== slackPath) return fail(`unexpected ${cmd}`);
    const [a, b] = args;
    if (a === "version") return ok("Using slack v4.14.0\n");
    if (a === "auth" && b === "list") return ok(AUTH_LIST);
    if (a === "manifest" && b === "sync") {
      state.pushes++;
      state.pushCwd = opts?.cwd ?? "";
      expect(args.slice(0, 6)).toEqual(["manifest", "sync", "--manifest-source", "local", "--app", APP]);
      if (o.pushError) return fail(o.pushError);
      return state.loggedIn ? ok("App manifest synced\n") : fail(LAPSED);
    }
    if (a === "login" && args.includes("--no-prompt")) {
      state.ticket = `TICKET${++state.issued}`;
      return ok(`Run the following slash command in any Slack channel or DM\n\n/slackauthticket ${state.ticket}\n`);
    }
    if (a === "login") {
      const ticket = args[args.indexOf("--ticket") + 1];
      const code = args[args.indexOf("--challenge") + 1];
      if (ticket !== state.ticket || code !== "GOODCODE") return fail("No token returned from apps.hosted.exchangeAuthTicket. Login can not be completed.");
      state.loggedIn = true;
      return ok("You've successfully authenticated!\n");
    }
    return fail(`unexpected slack ${args.join(" ")}`);
  };
  const ctx = { stateDir, home, env: { PATH: "" }, exec } as unknown as SetupContext;
  const posts: { text: string; thread?: string }[] = [];
  const make = () =>
    new AppSettingsLogin({
      ctx,
      teamId: TEAM,
      appName: APP_NAME,
      machine: "magicbox",
      post: async (text, thread) => {
        posts.push({ text, ...(thread === undefined ? {} : { thread }) });
        return `ts${posts.length}`;
      },
      log: () => {},
    });
  const kept = () => readFileSync(join(stateDir, "manifest.sha256"), "utf8").trim();
  return { stateDir, state, posts, make, kept, login: make() };
}

describe("app settings that wait on the Slack CLI's login", () => {
  it("leaves applied settings, and a manual setup without a Slack CLI app, alone", async () => {
    for (const w of [world({ applied: true }), world({ appRecord: false })]) {
      await w.login.check();
      expect(w.state.pushes).toBe(0);
      expect(w.posts).toEqual([]);
    }
  });

  it("pushes waiting settings itself, quietly, and keeps the new manifest's hash", async () => {
    const w = world();
    w.state.loggedIn = true;
    await w.login.check();
    expect(w.state.pushes).toBe(1);
    expect(w.state.pushCwd).toBe(join(w.stateDir, "slack-app"));
    expect(w.posts).toEqual([]);
    expect(w.kept()).toBe(manifestHash(manifestText(APP_NAME)));
    expect(existsSync(join(w.stateDir, "settings-wait.json"))).toBe(false);
  });

  it("asks the owner once for a login when it lapsed, with the ticket to send and the status command", async () => {
    const w = world();
    await w.login.check();
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]!.thread).toBeUndefined();
    expect(w.posts[0]!.text).toContain("Slack CLI's login on magicbox has lapsed");
    expect(w.posts[0]!.text).toContain("`/slackauthticket TICKET1`");
    expect(w.posts[0]!.text).toContain("`/ob-status-magicbox`");
    expect(w.posts[0]!.text).toContain("reply in this thread with the code");
    expect(w.posts[0]!.text).toContain("within about 10 minutes");
  });

  it("answers any reply in the login thread that isn't an accepted code, such as an expired ticket's, with a new ticket there", async () => {
    const w = world();
    await w.login.check();
    await w.make().reply("the link expired");
    expect(w.posts).toHaveLength(2);
    expect(w.posts[1]!.thread).toBe("ts1");
    expect(w.posts[1]!.text).toContain("`/slackauthticket TICKET2`");
    await w.make().reply("GOODCODE");
    expect(w.posts.at(-1)!.text).toBe("Signed in. Pushed the app settings: `/ob-status-magicbox` works in Slack now.");
  });

  it("gives the supervisor a new ticket whenever the owner asks, and finishes the login and the push from its code", async () => {
    const w = world();
    await w.login.check();
    const asked = await w.make().ticket();
    expect(asked).toBe("Send `/slackauthticket TICKET2` in any Slack message box within about 10 minutes and confirm it, then reply with the code Slack shows you.");
    expect(await w.make().code("GOODCODE")).toBe("Signed in. Pushed the app settings: `/ob-status-magicbox` works in Slack now.");
    expect(w.kept()).toBe(manifestHash(manifestText(APP_NAME)));
  });

  it("renews the login from the supervisor's tool when no settings wait, and keeps its ticket across a reconnect", async () => {
    const w = world({ applied: true });
    await w.login.ticket();
    await w.login.check();
    expect(w.state.pushes).toBe(0);
    expect(await w.make().code("GOODCODE")).toBe("Signed in. The Slack app's settings are up to date: `/ob-status-magicbox` works in Slack.");
    expect(w.state.loggedIn).toBe(true);
  });

  it("tells the supervisor's tool a code needs a ticket first, and answers a rejected code with a new ticket", async () => {
    const w = world({ applied: true });
    expect(await w.login.code("GOODCODE")).toBe("No Slack CLI login waits for a code: ask for a new ticket first.");
    await w.login.ticket();
    expect(await w.login.code("000000")).toContain("That code wasn't accepted, or its ticket expired. Send `/slackauthticket TICKET2`");
  });

  it("posts nothing more on retries and restarts for the same manifest", async () => {
    const w = world();
    await w.login.check();
    await w.login.check();
    await w.make().check();
    expect(w.posts).toHaveLength(1);
    expect(w.state.issued).toBe(1);
  });

  it("finishes the login from the code replied in its thread, pushes, and says the push worked", async () => {
    const w = world();
    await w.login.check();
    expect(w.login.takes("ts1")).toBe(true);
    expect(w.login.takes("ts9")).toBe(false);
    expect(w.login.takes(undefined)).toBe(false);
    await w.make().reply(" `GOODCODE` ");
    expect(w.posts.at(-1)).toEqual({ text: "Signed in. Pushed the app settings: `/ob-status-magicbox` works in Slack now.", thread: "ts1" });
    expect(w.kept()).toBe(manifestHash(manifestText(APP_NAME)));
    expect(w.login.takes("ts1")).toBe(false);
  });

  it("answers a rejected code with a fresh ticket in the same thread", async () => {
    const w = world();
    await w.login.check();
    await w.login.reply("000000");
    expect(w.posts).toHaveLength(2);
    expect(w.posts[1]!.thread).toBe("ts1");
    expect(w.posts[1]!.text).toContain("That code wasn't accepted");
    expect(w.posts[1]!.text).toContain("`/slackauthticket TICKET2`");
    await w.login.reply("GOODCODE");
    expect(w.posts.at(-1)!.text).toContain("Pushed the app settings");
  });

  it("asks again for a later manifest after a push worked", async () => {
    const w = world();
    await w.login.check();
    await w.login.reply("GOODCODE");
    w.state.loggedIn = false;
    writeFileSync(join(w.stateDir, "manifest.sha256"), `${"1".repeat(64)}\n`);
    await w.login.check();
    expect(w.posts.filter((p) => p.thread === undefined)).toHaveLength(2);
    expect(w.posts.at(-1)!.text).toContain("`/slackauthticket TICKET2`");
  });

  it("says once, with the Slack CLI's error and no ticket, when the push fails for another reason", async () => {
    const w = world({ pushError: "The following error was returned by the apps.manifest.update Slack API method\n\nThe app was not found (app_not_found)\n" });
    await w.login.check();
    await w.make().check();
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0]!.text).toContain("couldn't be pushed");
    expect(w.posts[0]!.text).toContain("app_not_found");
    expect(w.posts[0]!.text).not.toContain("slackauthticket");
    expect(w.login.takes("ts1")).toBe(false);
  });

  it("tells the owner when a retry pushes the settings after they signed in some other way", async () => {
    const w = world();
    await w.login.check();
    w.state.loggedIn = true;
    await w.make().check();
    expect(w.posts.at(-1)).toEqual({ text: "Pushed the app settings: `/ob-status-magicbox` works in Slack now.", thread: "ts1" });
  });
});
