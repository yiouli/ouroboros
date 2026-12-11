import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { appsFile, readAppId, renderAppProject, RELAY_JS } from "../src/launch/app-project.js";
import { launchTarget, runHook, runViewer, stripDuplicateTokens } from "../src/launch/hooks.js";
import { addRunnerPid, killRunnerPids, removeRunnerPid } from "../src/launch/runnerPids.js";
import { spawn } from "node:child_process";
import { BOT_EVENTS, BOT_SCOPES, manifestText, manifestYaml, renderManifest } from "../src/launch/manifest.js";
import { DatabaseSync } from "node:sqlite";

describe("manifest (T16)", () => {
  it("names the app and bot after app_name, with Socket Mode and the relay's scopes", () => {
    const m = renderManifest({ appName: "Eng Bot" });
    expect(m.display_information.name).toBe("Eng Bot");
    expect(m.features.bot_user.display_name).toBe("Eng Bot");
    expect(m.settings.socket_mode_enabled).toBe(true);
    expect(m.oauth_config.scopes.bot).toEqual(BOT_SCOPES);
    // The command center marks a message it couldn't deliver with a reaction (design §8).
    expect(m.oauth_config.scopes.bot).toContain("reactions:write");
    expect(m.settings.event_subscriptions.bot_events).toEqual(BOT_EVENTS);
  });

  it("asks only for what the command center uses: direct-message replies, button clicks and project channels", () => {
    const m = renderManifest();
    expect(m.settings.event_subscriptions.bot_events).toEqual(["message.im", "message.groups", "group_archive", "member_left_channel", "group_deleted", "app_home_opened"]);
    expect(m.settings.interactivity.is_enabled).toBe(true);
    // users:read reads the owner's handle for session channel names (GH-413, design §8.2).
    expect(m.oauth_config.scopes.bot).toContain("users:read");
    for (const removed of ["app_mentions:read", "reactions:read", "files:read"]) {
      expect(m.oauth_config.scopes.bot).not.toContain(removed);
    }
    expect(m.display_information.description).not.toMatch(/requests/i);
  });

  it("defaults the name to Ouroboros, and prints YAML for the manual setup", () => {
    expect(renderManifest().display_information.name).toBe("Ouroboros");
    expect(manifestYaml()).toContain("socket_mode_enabled: true");
  });
});

describe("launch hooks (I8)", () => {
  let dir: string;
  const saved = { ...process.env };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relay-launch-"));
    const config = {
      slack: { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: "T0TEAM", app_name: "Eng Bot" },
      owners: ["U1"],
    };
    writeFileSync(join(dir, "config.yaml"), stringify(config));
    process.env.PIXIE_RELAY_CONFIG = join(dir, "config.yaml");
    process.env.PIXIE_RELAY_STATE_DIR = dir;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("get-manifest prints the manifest as JSON and nothing else, ignoring --source", async () => {
    let out = "";
    expect(await runHook("get-manifest", (s) => (out += s))).toBe(0);
    const m = JSON.parse(out);
    expect(m.display_information.name).toBe("Eng Bot");
  });

  it("start removes the duplicate token names before the command center starts", () => {
    const env: NodeJS.ProcessEnv = { SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "xoxb-1", SLACK_CLI_XAPP: "xapp-1", SLACK_CLI_XOXB: "xoxb-1" };
    stripDuplicateTokens(env);
    expect(env).toEqual({ SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "xoxb-1" });
  });

  it("start runs the command center on the settings' port, without the duplicate tokens, migrating old keys first", async () => {
    const seen = join(dir, "seen.json");
    const main = join(dir, "main.cjs");
    writeFileSync(main, `require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env) })); process.exit(3)`);
    const config = {
      slack: { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: "T0TEAM" },
      owners: ["U1"],
      web: { port: 3500 },
      // Keys of an earlier release, which the start removes before the service reads the file.
      owner_destination: "dm:U1",
      launch: { start: "viewer", viewer: { command: ["node", "old.js"] } },
    };
    writeFileSync(join(dir, "config.yaml"), stringify(config));
    Object.assign(process.env, { PIXIE_COMMAND_CENTER_MAIN: main, SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "xoxb-1", SLACK_CLI_XAPP: "xapp-1", SLACK_CLI_XOXB: "xoxb-1" });

    expect(await runHook("start")).toBe(3);
    const { argv, env } = JSON.parse(readFileSync(seen, "utf8"));
    expect(argv).toEqual(["--port", "3500"]);
    expect(env).toEqual(expect.arrayContaining(["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]));
    expect(env).not.toContain("SLACK_CLI_XAPP");
    expect(env).not.toContain("SLACK_CLI_XOXB");
    const after = readFileSync(join(dir, "config.yaml"), "utf8");
    expect(after).not.toContain("owner_destination");
    expect(after).not.toContain("launch");
  });

  it("start clears a recorded launch failure, and removes the bot.token an earlier release kept, since env holds the bot token (GH-479, GH-481)", async () => {
    const main = join(dir, "main.cjs");
    writeFileSync(main, "process.exit(0)");
    writeFileSync(join(dir, "launch-failure.json"), JSON.stringify({ cause: "slack_login", detail: "token_expired", since: 1, last_at: 2, attempts: 3, marked: "slack_login" }));
    writeFileSync(join(dir, "bot.token"), "xoxb-old\n", { mode: 0o600 });
    Object.assign(process.env, { PIXIE_COMMAND_CENTER_MAIN: main, SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "xoxb-1", SLACK_CLI_XAPP: "xapp-1", SLACK_CLI_XOXB: "xoxb-1" });

    expect(await runHook("start")).toBe(0);
    expect(existsSync(join(dir, "bot.token"))).toBe(false);
    expect(readFileSync(join(dir, "env"), "utf8")).toContain("SLACK_BOT_TOKEN=xoxb-1\n");
    expect(statSync(join(dir, "env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "launch-failure.json"))).toBe(false);
  });

  it("get-manifest prints exactly manifestText, the text the kept hash is taken over (GH-481)", async () => {
    let out = "";
    await runHook("get-manifest", (s) => (out += s));
    expect(out).toBe(manifestText("Eng Bot"));
    expect(out.endsWith("}\n")).toBe(true);
  });

  it("start run by the Slack CLI keeps both tokens and the manifest's hash, and ends a wait for settings (GH-481)", async () => {
    const main = join(dir, "main.cjs");
    writeFileSync(main, "process.exit(0)");
    writeFileSync(join(dir, "settings-wait.json"), JSON.stringify({ manifest_sha256: "old", failed_at: 1 }));
    Object.assign(process.env, { PIXIE_COMMAND_CENTER_MAIN: main, SLACK_APP_TOKEN: "xapp-1", SLACK_BOT_TOKEN: "xoxb-1", SLACK_CLI_XAPP: "xapp-1", SLACK_CLI_XOXB: "xoxb-1" });

    expect(await runHook("start")).toBe(0);
    expect(readFileSync(join(dir, "env"), "utf8")).toBe("SLACK_APP_TOKEN=xapp-1\nSLACK_BOT_TOKEN=xoxb-1\n");
    expect(statSync(join(dir, "env")).mode & 0o777).toBe(0o600);
    let printed = "";
    await runHook("get-manifest", (s) => (printed += s));
    expect(readFileSync(join(dir, "manifest.sha256"), "utf8").trim()).toBe(createHash("sha256").update(printed).digest("hex"));
    expect(existsSync(join(dir, "settings-wait.json"))).toBe(false);
    expect(existsSync(join(dir, "bot.token"))).toBe(false);
  });

  it("start the Slack CLI didn't run keeps nothing, so a manual setup's env file stays as its operator wrote it (GH-481)", async () => {
    const main = join(dir, "main.cjs");
    writeFileSync(main, "process.exit(0)");
    writeFileSync(join(dir, "env"), "SLACK_APP_TOKEN=xapp-manual\nSLACK_BOT_TOKEN=xoxb-manual\n", { mode: 0o600 });
    Object.assign(process.env, { PIXIE_COMMAND_CENTER_MAIN: main });

    expect(await runHook("start")).toBe(0);
    expect(readFileSync(join(dir, "env"), "utf8")).toBe("SLACK_APP_TOKEN=xapp-manual\nSLACK_BOT_TOKEN=xoxb-manual\n");
    expect(existsSync(join(dir, "manifest.sha256"))).toBe(false);
  });

  it("the tokens the Slack CLI hands a launch win over the kept ones, and replace them (GH-481)", async () => {
    const seen = join(dir, "seen.json");
    const main = join(dir, "main.cjs");
    writeFileSync(main, `require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ app: process.env.SLACK_APP_TOKEN, bot: process.env.SLACK_BOT_TOKEN })); process.exit(0)`);
    writeFileSync(join(dir, "env"), "SLACK_APP_TOKEN=xapp-old\nSLACK_BOT_TOKEN=xoxb-old\n", { mode: 0o600 });
    Object.assign(process.env, { PIXIE_COMMAND_CENTER_MAIN: main, SLACK_APP_TOKEN: "xapp-new", SLACK_BOT_TOKEN: "xoxb-new", SLACK_CLI_XAPP: "xapp-new", SLACK_CLI_XOXB: "xoxb-new" });

    expect(await runHook("start")).toBe(0);
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({ app: "xapp-new", bot: "xoxb-new" });
    expect(readFileSync(join(dir, "env"), "utf8")).toBe("SLACK_APP_TOKEN=xapp-new\nSLACK_BOT_TOKEN=xoxb-new\n");
  });

  it("target picks the team before the first launch, and the recorded app after it (T14)", () => {
    expect(launchTarget()).toEqual(["--team", "T0TEAM"]);
    mkdirSync(join(dir, "slack-app", ".slack"), { recursive: true });
    writeFileSync(
      appsFile(dir),
      JSON.stringify({ T0OTHER: { app_id: "A0OTHER", team_id: "T0OTHER" }, T0TEAM: { app_id: "A0MINE", IsDev: true, team_domain: "x", team_id: "T0TEAM", user_id: "U1" } }),
    );
    expect(readAppId(dir, "T0TEAM")).toBe("A0MINE");
    expect(launchTarget()).toEqual(["--app", "A0MINE"]);
  });

  it("renders the app project, keeping its project id and app record on a rerun", () => {
    const project = renderAppProject(dir, { node: "/usr/bin/node", relayJs: "/opt/relay/dist/bin/relay.js" });
    const hooks = JSON.parse(readFileSync(join(project, ".slack", "hooks.json"), "utf8"));
    expect(hooks).toEqual({
      hooks: {
        "get-manifest": "/usr/bin/node /opt/relay/dist/bin/relay.js hook get-manifest",
        start: "/usr/bin/node /opt/relay/dist/bin/relay.js hook start",
      },
      config: { "protocol-version": ["default"], "sdk-managed-connection-enabled": true },
    });
    const config = JSON.parse(readFileSync(join(project, ".slack", "config.json"), "utf8"));
    expect(config.manifest).toEqual({ source: "local" });
    expect(config.project_id).toMatch(/^[0-9a-f-]{36}$/);
    writeFileSync(appsFile(dir), "{}");
    renderAppProject(dir);
    expect(JSON.parse(readFileSync(join(project, ".slack", "config.json"), "utf8")).project_id).toBe(config.project_id);
    expect(readFileSync(appsFile(dir), "utf8")).toBe("{}");
    expect(readFileSync(join(project, ".slack", ".gitignore"), "utf8")).toContain("apps.dev.json");
    expect(JSON.parse(readFileSync(join(project, ".slack", "hooks.json"), "utf8")).hooks.start).toContain(RELAY_JS);
  });
});

describe("the launcher marks status lines disconnected when the command center exits", () => {
  const CREATE = `CREATE TABLE chat_threads (session_id TEXT NOT NULL, person TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, project_dir TEXT NOT NULL,
    mirrored_entry TEXT, pending_start INTEGER NOT NULL DEFAULT 0, status_message TEXT, PRIMARY KEY (session_id, person))`;
  const ROW = "INSERT INTO chat_threads VALUES ('s1', 'U1', 'D1', '1.0', '/w/app', NULL, 0, '1.5')";

  it("keeps catching stop signals until the status lines are marked, so the Slack CLI's late SIGINT can't end it first", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-"));
    const db = new DatabaseSync(join(stateDir, "chat.db"));
    db.exec(CREATE);
    db.exec(ROW);
    db.close();
    const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
    const during: { SIGINT: number; SIGTERM: number }[] = [];
    await runViewer([process.execPath, "-e", "process.exit(0)"], {
      stateDir,
      update: async () => {
        during.push({ SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") });
      },
    });
    expect(during).toHaveLength(1);
    // A process with no handler for a signal dies of it: the hook must still have its own while it marks.
    expect(during[0]!.SIGINT).toBeGreaterThan(before.SIGINT);
    expect(during[0]!.SIGTERM).toBeGreaterThan(before.SIGTERM);
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
  });

  it("after a SIGKILL, sets each chat thread's status line to disconnected", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-"));
    const db = new DatabaseSync(join(stateDir, "chat.db"));
    db.exec(CREATE);
    const thread = db.prepare("INSERT INTO chat_threads VALUES (?, 'U1', ?, '1.0', '/w/app', NULL, 0, ?)");
    thread.run("s1", "D1", "1.5");
    thread.run("s2", "D2", null); // no status line posted yet
    db.close();
    const updates: { channel: string; ts: string; text: string }[] = [];
    await runViewer([process.execPath, "-e", "process.kill(process.pid, 'SIGKILL')"], {
      stateDir,
      update: async (a) => {
        updates.push(a);
      },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ channel: "D1", ts: "1.5" });
    expect(updates[0]?.text).toContain("Disconnected");
  });

  it("starts no second service for a state folder whose lock a running launcher holds, and marks nothing stopped", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-"));
    const db = new DatabaseSync(join(stateDir, "chat.db"));
    db.exec(CREATE);
    db.exec(ROW);
    db.close();
    // This test's own process stands in for the launcher that holds the lock.
    writeFileSync(join(stateDir, "service.lock"), String(process.pid));
    const ran = join(stateDir, "ran");
    const updates: unknown[] = [];
    const code = await runViewer([process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(ran)}, "")`], {
      stateDir,
      update: async (a) => {
        updates.push(a);
      },
    });
    expect(code).toBe(1);
    expect(existsSync(ran)).toBe(false);
    expect(updates).toEqual([]);
    expect(readFileSync(join(stateDir, "service.lock"), "utf8")).toBe(String(process.pid));
  });

  it("takes a lock left by a launcher that died, and gives it up when its service exits", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-"));
    writeFileSync(join(stateDir, "service.lock"), "2147483646");
    const code = await runViewer([process.execPath, "-e", "process.exit(0)"], { stateDir, update: async () => {} });
    expect(code).toBe(0);
    expect(existsSync(join(stateDir, "service.lock"))).toBe(false);
  });

  it("gives up after its limit when Slack doesn't answer", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-launch-"));
    const db = new DatabaseSync(join(stateDir, "chat.db"));
    db.exec(CREATE);
    db.exec(ROW);
    db.close();
    const started = Date.now();
    const code = await runViewer([process.execPath, "-e", "process.exit(3)"], { stateDir, update: () => new Promise(() => {}), limitMs: 200 });
    expect(code).toBe(3);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("session processes outlive no service (GH-273)", () => {
  it("ends every process group listed in runner.pids and empties the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-pids-"));
    const file = join(dir, "runner.pids");
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const gone = new Promise<string | null>((r) => child.once("exit", (_c, signal) => r(signal)));
    const exited = await exitedPid();
    addRunnerPid(file, child.pid!);
    addRunnerPid(file, exited); // a pid no longer running is skipped
    const removed = await exitedPid();
    addRunnerPid(file, removed);
    removeRunnerPid(file, removed);
    expect(readFileSync(file, "utf8")).toBe(`${child.pid}\n${exited}\n`);
    const ended = await killRunnerPids(file, 2000);
    expect(await gone).toBe("SIGTERM");
    expect(ended).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("signals nothing listed before the machine last booted, since those pids may name other processes now", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-pids-"));
    const file = join(dir, "runner.pids");
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    addRunnerPid(file, child.pid!);
    const written = new Date(Date.now() - 60_000);
    utimesSync(file, written, written);
    try {
      const ended = await killRunnerPids(file, 2000, written.getTime() + 1000);
      expect(ended).toBe(0);
      expect(child.exitCode === null && child.signalCode === null).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("");
    } finally {
      child.kill("SIGKILL");
    }
  });
});

/** The pid of a process that has already exited. */
function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  return new Promise((r) => child.once("exit", () => r(child.pid!)));
}
