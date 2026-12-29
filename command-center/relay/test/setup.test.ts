import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { appsFile } from "../src/launch/app-project.js";
import { manifestHash } from "../src/launch/keptTokens.js";
import { manifestText } from "../src/launch/manifest.js";
import { loadSettings, slackSettings } from "../src/config.js";
import type { Exec, SetupContext } from "../src/setup/context.js";
import { setupContext } from "../src/setup/context.js";
import { check } from "../src/setup/check.js";
import { runSetup } from "../src/setup/index.js";
import { interactiveSetup } from "../src/setup/interactive.js";
import { parseAuthList, parseTicket, SLACK_FINGERPRINT } from "../src/setup/slack-cli.js";

const TEAM = "T0BD52C90DA";
/** A made-up Discord bot token, in Discord's form, and the test server the fake bot is in. */
const DISCORD_TOKEN = `${"a".repeat(24)}.Gx1abc.${"c".repeat(27)}`;
const DISCORD_GUILD = "158231233618051903";
const ME = "U0BCY14LLS1";
const AUTH_LIST = `\ngopixieaiworkspace (Team ID: ${TEAM})\nUser ID: ${ME}\nLast Updated: 2026-10-14 20:49:31 -07:00\nAuthorization Level: Workspace\n`;

/** A machine with a fake Slack CLI, Claude Code, systemd and Slack, recording every command setup runs. */
function world(o: { slackCli?: boolean; loggedIn?: boolean; claudeLoggedIn?: boolean; platform?: NodeJS.Platform; viewerBuilt?: boolean } = {}) {
  // The command center is built unless a test says otherwise; init needs it.
  o = { viewerBuilt: true, ...o };
  const root = mkdtempSync(join(tmpdir(), "relay-setup-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  for (const d of [home, bin, repo]) mkdirSync(d, { recursive: true });
  const viewerMain = join(root, "viewer", "dist", "main.js");
  if (o.viewerBuilt) {
    mkdirSync(dirname(viewerMain), { recursive: true });
    writeFileSync(viewerMain, "");
  }
  const slackPath = join(home, ".slack", "bin", "slack");
  if (o.slackCli !== false) exe(slackPath);
  exe(join(bin, "claude"));
  const state = { loggedIn: o.loggedIn ?? false, ticket: "TICKET1", issued: 0, active: false, starts: 0, linger: 0 };
  const calls: string[][] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    envs.push(opts?.env);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string, code = 1) => ({ code, stdout: "", stderr });
    if (cmd === slackPath) {
      const [a, b] = args;
      if (a === "_fingerprint") return ok(SLACK_FINGERPRINT + "\n");
      if (a === "version") return ok("Using slack v4.10.0\n");
      if (a === "auth" && b === "list") return ok(state.loggedIn ? AUTH_LIST : "You are not logged in to any Slack accounts\n");
      if (a === "login" && args.includes("--no-prompt")) {
        state.ticket = `TICKET${++state.issued}`;
        return ok(`\nRun the following slash command in any Slack channel or DM\n\n/slackauthticket ${state.ticket}\n`);
      }
      if (a === "login") {
        const ticket = args[args.indexOf("--ticket") + 1];
        const code = args[args.indexOf("--challenge") + 1];
        if (ticket !== state.ticket || code !== "GOODCODE") {
          return fail("No token returned from the following Slack API method apps.hosted.exchangeAuthTicket. Login can not be completed.");
        }
        state.loggedIn = true;
        return ok("You've successfully authenticated!\n");
      }
    }
    if (cmd === join(bin, "claude")) {
      // A login only the session's own token provides isn't one the service will have.
      const viaToken = !!opts?.env?.CLAUDE_CODE_OAUTH_TOKEN;
      return ok(JSON.stringify({ loggedIn: viaToken || (o.claudeLoggedIn ?? true) }));
    }
    if (cmd === "systemctl") {
      if (args.includes("is-active")) return ok(state.active ? "active\n" : "inactive\n");
      if (args.includes("start") || args.includes("restart")) {
        state.active = true;
        state.starts++;
      }
      if (args.includes("disable") && args.includes("pixie-relay.service")) state.active = false;
      return ok();
    }
    if (cmd === "loginctl") {
      state.linger++;
      return ok();
    }
    return fail(`unexpected command ${cmd}`, 127);
  };
  const ctx: SetupContext = {
    stateDir,
    install: repo,
    configPath: join(stateDir, "config.yaml"),
    configPathIsCustom: true,
    home,
    platform: o.platform ?? "linux",
    arch: "x64",
    env: { PATH: bin, USER: "op" },
    exec,
    authTest: async (bot) => {
      if (bot !== "xoxb-good") throw Object.assign(new Error("An API error occurred: invalid_auth"), { data: { error: "invalid_auth" } });
      return { team_id: TEAM, user_id: "UBOT", user: "pixie" };
    },
    appTokenTest: async (app) => {
      if (app !== "xapp-good") throw Object.assign(new Error("invalid_auth"), { data: { error: "invalid_auth" } });
    },
    discordBotTest: async (bot, guild) => {
      if (bot !== DISCORD_TOKEN) throw new Error("401: Unauthorized");
      return { user_id: "900", user: "ob-test-bot", guild_name: guild === DISCORD_GUILD ? "ob-test" : null };
    },
    viewerMain,
    sleep: async () => {},
    now: (() => {
      let t = 0;
      return () => (t += 1000);
    })(),
  };
  /** Runs `command-center setup <argv> --json` and returns the parsed output and exit code. */
  const run = async (...argv: string[]) => {
    let out = "";
    const code = await runSetup([...argv, "--json"], { ctx: () => ctx, out: { stdout: (s) => (out += s), stderr: (s) => (out += s) }, stdin: () => stdinText });
    return { code, ...(JSON.parse(out) as Record<string, any>) } as Record<string, any> & { code: number };
  };
  let stdinText = "";
  return { root, home, bin, stateDir, repo, viewerMain, ctx, calls, envs, state, run, setStdin: (s: string) => (stdinText = s) };
}

function exe(path: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
}

let viewer: Server | undefined;
afterEach(async () => {
  if (viewer) await new Promise((r) => viewer!.close(r));
  viewer = undefined;
});

/** What the command center's stand-in says of its Slack side. */
let serviceSlack: { connected: boolean } = { connected: true };

/** A stand-in for the command center on a free port: its web app, and `/api/chat/status`. */
function listen(status: { connected: boolean } = { connected: true }): Promise<Server> {
  serviceSlack = status;
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      if (req.url === "/api/chat/status") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(serviceSlack.connected ? { connected: true, bot_user_id: "UBOT", bot_handle: "pixie" } : { connected: false }));
        return;
      }
      res.end("<html></html>");
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

/** The stand-in's port, after `listen`. */
const portOf = (server: Server) => String((server.address() as AddressInfo).port);

describe("Slack CLI output", () => {
  it("parses the ticket and the authorized teams", () => {
    expect(parseTicket("Run this:\n\n/slackauthticket ABC123xyz\n")).toBe("ABC123xyz");
    expect(parseAuthList(AUTH_LIST)).toEqual([{ team_id: TEAM, team_name: "gopixieaiworkspace", user_id: ME }]);
    expect(parseAuthList("You are not logged in")).toEqual([]);
  });
});

describe("setup context", () => {
  it("uses PIXIE_RELAY_STATE_DIR, and then names the config in the service", () => {
    const ctx = setupContext({ env: { PIXIE_RELAY_STATE_DIR: "/srv/relay-test" } });
    expect(ctx.stateDir).toBe("/srv/relay-test");
    expect(ctx.configPath).toBe("/srv/relay-test/config.yaml");
    expect(ctx.configPathIsCustom).toBe(true);
  });
});

describe("command-center setup check", () => {
  it("reports Node, Claude Code and the Slack CLI", async () => {
    const w = world();
    const r = await w.run("check");
    expect(r).toMatchObject({ ok: true, claude_logged_in: true, slack_cli: { path: join(w.home, ".slack", "bin", "slack"), version: "4.10.0" }, ready: true });
  });

  it("checks the Claude login the service will have, not this session's token", async () => {
    const w = world({ claudeLoggedIn: false });
    w.ctx.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test";
    w.ctx.env.CLAUDE_CONFIG_DIR = "/tmp/clean";
    const r = await w.run("check");
    expect(r).toMatchObject({ ok: true, claude_logged_in: false, ready: false });
    expect(r.warnings.join("\n")).toContain("CLAUDE_CODE_OAUTH_TOKEN is set here but won't reach the command center's service");
    expect(JSON.stringify(r)).not.toContain("sk-ant-oat01-test");
    const claudeEnv = w.envs[w.calls.findIndex((c) => c[0] === join(w.bin, "claude"))]!;
    expect(claudeEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(claudeEnv).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(claudeEnv.PATH).toBe(w.bin);
  });

  it("is ready only with the command center built and a Node.js that runs it", async () => {
    const w = world({ loggedIn: true, viewerBuilt: false });
    expect(await check(w.ctx, "24.0.0")).toMatchObject({ node: { ok: true }, viewer: { main: w.viewerMain, built: false, node_ok: true, min_node: "24.0.0" }, ready: false });
    const built = world({ loggedIn: true, viewerBuilt: true });
    expect(await check(built.ctx, "24.0.0")).toMatchObject({ viewer: { built: true, node_ok: true }, ready: true });
    // The service is the command center, so a Node.js too old for it is not ready.
    expect(await check(built.ctx, "22.13.0")).toMatchObject({ node: { ok: false }, viewer: { node_ok: false }, ready: false });
  });

  it("offers the installer when the Slack CLI is missing", async () => {
    const r = await world({ slackCli: false }).run("check");
    expect(r).toMatchObject({ ok: true, slack_cli: null, ready: false });
    expect(r.slack_cli_install).toContain("install.sh");
  });
});

describe("command-center setup login", () => {
  it("gives the slash command, then completes with the code and names the operator", async () => {
    const w = world();
    const start = await w.run("login");
    expect(start).toMatchObject({ ok: true, ticket: "TICKET1", slash_command: "/slackauthticket TICKET1" });
    const done = await w.run("login", "--ticket", "TICKET1", "--challenge", "GOODCODE");
    expect(done).toMatchObject({ ok: true, team_id: TEAM, user_id: ME, team_name: "gopixieaiworkspace" });
  });

  it("creates the Slack CLI's config dir when SLACK_CONFIG_DIR names a missing one", async () => {
    const w = world();
    const dir = join(w.root, "slack-config");
    w.ctx.env.SLACK_CONFIG_DIR = dir;
    expect(await w.run("login")).toMatchObject({ ok: true, ticket: "TICKET1" });
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("maps a used or wrong ticket to ticket_invalid", async () => {
    const w = world();
    await w.run("login");
    const r = await w.run("login", "--ticket", "TICKET1", "--challenge", "WRONG");
    expect(r).toMatchObject({ code: 1, ok: false, error: "ticket_invalid" });
  });

  it("is safe to repeat once logged in", async () => {
    const w = world({ loggedIn: true });
    expect(await w.run("login")).toMatchObject({ ok: true, already_authorized: true, team_id: TEAM, user_id: ME });
    expect(w.calls.some((c) => c.includes("--no-prompt"))).toBe(false);
  });

  it("starts a new login when launches fail on an expired one, and clears that failure once logged in again (GH-479)", async () => {
    const w = world({ loggedIn: true });
    mkdirSync(w.stateDir, { recursive: true });
    writeFileSync(join(w.stateDir, "launch-failure.json"), JSON.stringify({ cause: "slack_login", detail: "token_expired", since: 1, last_at: 2, attempts: 2, marked: "slack_login" }));
    const started = await w.run("login");
    expect(started).toMatchObject({ ok: true, slash_command: "/slackauthticket TICKET1" });
    expect(started.already_authorized).toBeUndefined();
    expect(await w.run("login", "--ticket", "TICKET1", "--challenge", "GOODCODE")).toMatchObject({ ok: true, team_id: TEAM, user_id: ME });
    expect(existsSync(join(w.stateDir, "launch-failure.json"))).toBe(false);
  });

  it("starts a new login while changed app settings wait for one, and ends the wait once logged in, restarting nothing (GH-481)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    writeFileSync(join(w.stateDir, "manifest.sha256"), `${"0".repeat(64)}\n`);
    writeFileSync(join(w.stateDir, "settings-wait.json"), JSON.stringify({ manifest_sha256: "a".repeat(64), failed_at: 1 }));
    const started = await w.run("login");
    expect(started).toMatchObject({ ok: true, slash_command: "/slackauthticket TICKET1" });
    const startsBefore = w.state.starts;
    const done = await w.run("login", "--ticket", "TICKET1", "--challenge", "GOODCODE");
    expect(done).toMatchObject({ ok: true, team_id: TEAM, app_settings: "apply_at_next_start" });
    expect(existsSync(join(w.stateDir, "settings-wait.json"))).toBe(false);
    expect(w.state.starts).toBe(startsBefore);
  });

  it("fails with slack_cli_missing when there is no Slack CLI", async () => {
    expect(await world({ slackCli: false }).run("login")).toMatchObject({ ok: false, error: "slack_cli_missing" });
  });
});

describe("command-center setup init", () => {
  it("writes the machine's settings without projects, and renders the app project", async () => {
    const w = world({ loggedIn: true });
    const r = await w.run("init", "--owner", ME, "--machine", "yol-desktop");
    expect(r).toMatchObject({ ok: true, changed: true, team_id: TEAM, config_path: w.ctx.configPath });
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    expect(cfg).toEqual({
      slack: { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: TEAM },
      owners: [ME],
      machine: "yol-desktop",
      web: { port: 3400 },
    });
    expect(existsSync(join(w.stateDir, "slack-app", ".slack", "hooks.json"))).toBe(true);
  });

  it("leaves matching settings alone, keeps their projects, and refuses different ones without --force", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, projects: [{ dir: w.repo, channel: "C0AAA111" }] }));
    expect(await w.run("init", "--owner", ME)).toMatchObject({ ok: true, changed: false });
    expect(await w.run("init", "--owner", ME, "--port", "4100")).toMatchObject({ ok: false, error: "config_exists" });
    expect(await w.run("init", "--owner", ME, "--port", "4100", "--force")).toMatchObject({ ok: true, changed: true });
    const after = parse(readFileSync(w.ctx.configPath, "utf8"));
    expect(after.web).toEqual({ port: 4100 });
    expect(after.projects).toEqual([{ dir: w.repo, channel: "C0AAA111" }]);
  });

  it("keeps the sessions settings a machine already has, less the permission mode an earlier release wrote", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, sessions: { permission_mode: "default", max_running: 2 } }));
    expect(await w.run("init", "--owner", ME)).toMatchObject({ ok: true, changed: false });
    expect(parse(readFileSync(w.ctx.configPath, "utf8")).sessions).toEqual({ max_running: 2 });
  });

  it("keeps the operator's automatic-update choice when init runs again (GH-462)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, updates: { auto: false } }));
    expect(await w.run("init", "--owner", ME, "--port", "4100", "--force")).toMatchObject({ ok: true });
    expect(parse(readFileSync(w.ctx.configPath, "utf8")).updates).toEqual({ auto: false });
  });

  it("removes the keys of an earlier release before comparing", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, owner_destination: `dm:${ME}`, launch: { start: "viewer" } }));
    expect(await w.run("init", "--owner", ME)).toMatchObject({ ok: true, changed: false });
    expect(readFileSync(w.ctx.configPath, "utf8")).not.toContain("owner_destination");
  });

  it("sets the app's name, and rejects bad input with invalid_input", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME, "--name", "Eng Bot");
    expect(parse(readFileSync(w.ctx.configPath, "utf8")).slack.app_name).toBe("Eng Bot");
    expect(await w.run("init", "--owner", "bob")).toMatchObject({ error: "invalid_input" });
    expect(await w.run("init", "--owner", ME, "--owner", "U0BOB", "--force")).toMatchObject({ error: "invalid_input" });
    expect(await w.run("init", "--owner", ME, "--port", "0", "--force")).toMatchObject({ error: "invalid_input" });
    expect(await w.run("init", "--owner", ME, "--name", "x".repeat(40), "--force")).toMatchObject({ error: "invalid_input" });
  });

  it("needs the command center built", async () => {
    const w = world({ loggedIn: true, viewerBuilt: false });
    expect(await w.run("init", "--owner", ME)).toMatchObject({ ok: false, error: "invalid_input" });
  });

  it("needs a Slack CLI login, or --team, to know the workspace", async () => {
    const w = world();
    expect(await w.run("init", "--owner", ME)).toMatchObject({ error: "not_authorized" });
    expect(await w.run("init", "--owner", ME, "--team", TEAM)).toMatchObject({ ok: true });
  });
});

describe("command-center setup service", () => {
  it("installs a systemd unit that runs the launcher, and is safe to repeat", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const r = await w.run("service", "install");
    expect(r).toMatchObject({ ok: true, active: true, changed: true });
    const unit = readFileSync(join(w.home, ".config", "systemd", "user", "pixie-relay.service"), "utf8");
    expect(unit).toContain(`ExecStart=/bin/sh ${join(w.stateDir, "launch.sh")}`);
    expect(unit).toContain(`WorkingDirectory=${join(w.stateDir, "slack-app")}`);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain(`StandardOutput=append:${join(w.stateDir, "launcher.log")}`);
    expect(unit).toContain(`Environment=PIXIE_RELAY_CONFIG=${w.ctx.configPath}`);
    const script = readFileSync(join(w.stateDir, "launch.sh"), "utf8");
    // The launch starts directly from kept tokens, or through the Slack CLI when it must (GH-481).
    expect(script).toMatch(/launch=\$\(\S+ \S+command-center\.js hook mode\) \|\| exit 1\n/);
    expect(script).toMatch(/if \[ "\$mode" = direct \]; then\n  \S+ \S+command-center\.js hook start --direct <\/dev\/null\nelse\n/);
    expect(script).toContain("hook target) || exit 1");
    expect(script).toMatch(/\n  \S+slack run \$target --manifest-source local --hide-triggers --skip-update <\/dev\/null\nfi\n/);
    // A failed launch is recorded from the log lines it wrote, so the dashboards and doctor can name it (GH-479).
    expect(script).toContain(`from=$(wc -c < ${join(w.stateDir, "launcher.log")} 2>/dev/null || echo 0)`);
    expect(script).toMatch(/\[ "\$code" -eq 0 \] \|\| \S+ \S+command-center\.js hook failed --log-from "\$from" --reason "\$reason"\nexit \$code\n/);
    expect(w.state.linger).toBe(1);

    const again = await w.run("service", "install");
    expect(again).toMatchObject({ ok: true, changed: false, active: true });
    expect(w.state.starts).toBe(1);
  });

  it("points the launch hooks at its own command, so an install moved to another build runs that build (GH-406)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    await w.run("service", "install");
    // An earlier build, in a checkout, wrote the hooks; this build's service install has to replace them.
    const hooksFile = join(w.stateDir, "slack-app", ".slack", "hooks.json");
    const projectId = JSON.parse(readFileSync(join(w.stateDir, "slack-app", ".slack", "config.json"), "utf8")).project_id;
    const old = "/old/checkout/command-center/relay/dist/bin/relay.js";
    writeFileSync(hooksFile, JSON.stringify({ hooks: { "get-manifest": `node ${old} hook get-manifest`, start: `node ${old} hook start` } }));
    const r = await w.run("service", "install");
    expect(r).toMatchObject({ ok: true, changed: true });
    const hooks = readFileSync(hooksFile, "utf8");
    expect(hooks).not.toContain(old);
    expect(hooks).toMatch(/command-center\.js hook start/);
    expect(JSON.parse(readFileSync(join(w.stateDir, "slack-app", ".slack", "config.json"), "utf8")).project_id).toBe(projectId);
    expect(w.state.starts).toBeGreaterThanOrEqual(1);
  });

  it("keeps a test's own state dir and Slack CLI config dir in the service", async () => {
    const w = world({ loggedIn: true });
    w.ctx.env.PIXIE_RELAY_STATE_DIR = w.stateDir;
    w.ctx.env.SLACK_CONFIG_DIR = join(w.root, "slack-config");
    await w.run("init", "--owner", ME);
    await w.run("service", "install");
    const unit = readFileSync(join(w.home, ".config", "systemd", "user", "pixie-relay.service"), "utf8");
    expect(unit).toContain(`Environment=PIXIE_RELAY_STATE_DIR=${w.stateDir}`);
    expect(unit).toContain(`Environment=SLACK_CONFIG_DIR=${join(w.root, "slack-config")}`);
  });

  it("runs the start hook directly after a manual setup", async () => {
    const w = world();
    await w.run("init", "--owner", ME, "--team", TEAM, "--manual");
    await w.run("service", "install");
    const unit = readFileSync(join(w.home, ".config", "systemd", "user", "pixie-relay.service"), "utf8");
    expect(unit).toMatch(/ExecStart=\S+node\S* \S+command-center\.js hook start/);
    expect(existsSync(join(w.stateDir, "launch.sh"))).toBe(false);
  });

  it("writes a launchd agent on macOS", async () => {
    const w = world({ loggedIn: true, platform: "darwin" });
    await w.run("init", "--owner", ME);
    const { planService } = await import("../src/setup/service.js");
    const plan = await planService(w.ctx);
    expect(plan.unitPath).toBe(join(w.home, "Library", "LaunchAgents", "com.pixie.relay.plist"));
    expect(plan.unit).toContain("<key>KeepAlive</key><true/>");
    expect(plan.unit).toContain(`<string>${join(w.stateDir, "launch.sh")}</string>`);
  });
});

describe("the updater moved to ob (GH-972)", () => {
  const COMMIT = "e".repeat(40);
  const unitDir = (w: ReturnType<typeof world>) => join(w.home, ".config", "systemd", "user");
  const legacy = ["pixie-relay-update.service", "pixie-relay-update.timer"];
  /** A world whose command runs from a copy in the install root, with the old updater's units on disk. */
  const released = async (o: { platform?: NodeJS.Platform } = {}) => {
    const w = world({ loggedIn: true, ...(o.platform ? { platform: o.platform } : {}) });
    const release = join(w.stateDir, "install", COMMIT);
    mkdirSync(release, { recursive: true });
    symlinkSync(COMMIT, join(w.stateDir, "install", "current"));
    w.ctx.install = join(w.stateDir, "install", "current");
    await w.run("init", "--owner", ME);
    mkdirSync(unitDir(w), { recursive: true });
    for (const f of legacy) writeFileSync(join(unitDir(w), f), "[Unit]\n");
    return w;
  };

  it("service install writes no updater and removes the old one", async () => {
    const w = await released();
    const r = await w.run("service", "install");
    expect(r).toMatchObject({ ok: true, active: true });
    for (const f of legacy) expect(existsSync(join(unitDir(w), f))).toBe(false);
    expect(w.calls).toContainEqual(["systemctl", "--user", "disable", "--now", "pixie-relay-update.timer"]);
    expect(w.calls.filter((c) => c[0] === "systemctl" && c.includes("enable") && c.some((a) => a.includes("update")))).toEqual([]);
  });

  it("on macOS, service install removes the old agent", async () => {
    const w = await released({ platform: "darwin" });
    const plist = join(w.home, "Library", "LaunchAgents", "com.pixie.relay.update.plist");
    mkdirSync(join(plist, ".."), { recursive: true });
    writeFileSync(plist, "<plist/>");
    const launchctl: string[][] = [];
    const inner = w.ctx.exec;
    w.ctx.exec = async (cmd, args, opts) => {
      if (cmd !== "launchctl") return inner(cmd, args, opts);
      launchctl.push(args);
      return { code: 0, stdout: "state = running", stderr: "" };
    };
    expect(await w.run("service", "install")).toMatchObject({ ok: true });
    expect(existsSync(plist)).toBe(false);
    expect(launchctl.some((a) => a[0] === "bootout" && a[1]!.endsWith("com.pixie.relay.update"))).toBe(true);
  });

  it("reports ob's updater as the installed one", async () => {
    const w = await released();
    const inner = w.ctx.exec;
    w.ctx.exec = async (cmd, args, opts) =>
      cmd === "systemctl" && args[1] === "is-enabled" ? { code: args[2] === "ob-services-update.timer" ? 0 : 1, stdout: args[2] === "ob-services-update.timer" ? "enabled\n" : "", stderr: "" } : inner(cmd, args, opts);
    const { updaterInstalled } = await import("../src/setup/autoUpdate.js");
    expect(await updaterInstalled(w.ctx)).toBe(true);
  });
});

describe("command-center setup verify", () => {
  it("reports the connection, the bot's handle and whether the web app answers", async () => {
    const w = world({ loggedIn: true });
    viewer = await listen();
    const port = portOf(viewer);
    await w.run("init", "--owner", ME, "--port", port);
    expect(await w.run("verify")).toMatchObject({ ok: true, state: "connected", bot_user_id: "UBOT", bot_handle: "pixie", viewer: { url: `http://localhost:${port}`, ok: true } });
  });

  it("waits while the command center runs but isn't connected to Slack yet", async () => {
    const w = world({ loggedIn: true });
    viewer = await listen({ connected: false });
    await w.run("init", "--owner", ME, "--port", portOf(viewer));
    expect(await w.run("verify", "--wait", "3")).toMatchObject({ ok: true, state: "starting" });
  });

  it("names an approval request or a lapsed login from the launcher's log", async () => {
    const w = world();
    mkdirSync(w.stateDir, { recursive: true });
    writeFileSync(join(w.stateDir, "launcher.log"), "Installing app…\nYour request to install the app is pending\n");
    expect(await w.run("verify", "--wait", "5")).toMatchObject({ ok: false, error: "approval_required", state: "approval_required" });
    writeFileSync(join(w.stateDir, "launcher.log"), "Error: invalid_auth. Run `slack login` to log in again\n");
    expect(await w.run("verify", "--wait", "5")).toMatchObject({ ok: false, error: "not_authorized" });
  });

  it("doesn't take kept tokens Slack rejected for a lapsed login, since the next launch goes through the Slack CLI (GH-481)", async () => {
    const w = world();
    mkdirSync(w.stateDir, { recursive: true });
    writeFileSync(join(w.stateDir, "launcher.log"), "command-center: launch direct (kept_tokens)\ncommand-center: kept tokens rejected (invalid_auth)\n");
    expect(await w.run("verify", "--wait", "3")).not.toMatchObject({ error: "not_authorized" });
  });

  it("reports a stopped service as failed after the wait", async () => {
    const w = world();
    expect(await w.run("verify", "--wait", "3")).toMatchObject({ ok: false, error: "service_failed", state: "failed" });
  });
});

describe("command-center setup tokens (manual setup)", () => {
  it("checks both tokens and writes them to a 0600 env file, printing neither", async () => {
    const w = world();
    w.setStdin("xapp-good\nxoxb-good\n");
    const r = await w.run("tokens");
    expect(r).toMatchObject({ ok: true, team_id: TEAM, bot_user_id: "UBOT" });
    expect(JSON.stringify(r)).not.toMatch(/xapp-good|xoxb-good/);
    const env = join(w.stateDir, "env");
    expect(readFileSync(env, "utf8")).toBe("SLACK_APP_TOKEN=xapp-good\nSLACK_BOT_TOKEN=xoxb-good\n");
    expect(statSync(env).mode & 0o777).toBe(0o600);
  });

  it("rejects a bad token without echoing it", async () => {
    const w = world();
    w.setStdin("xapp-good\nxoxb-bad\n");
    const r = await w.run("tokens");
    expect(r).toMatchObject({ ok: false, error: "not_authorized" });
    expect(JSON.stringify(r)).not.toContain("xoxb-bad");
  });
});

describe("a Discord command center's setup", () => {
  const owner = "158231012607604327";
  afterEach(() => {
    delete process.env.DISCORD_BOT_TOKEN;
  });

  it("checks the bot's token with Discord and writes it to the env file, printing it nowhere", async () => {
    const w = world();
    w.setStdin(`${DISCORD_TOKEN}\n`);
    const r = await w.run("tokens", "--discord");
    expect(r).toMatchObject({ ok: true, bot_user_id: "900", bot_handle: "ob-test-bot" });
    expect(JSON.stringify(r)).not.toContain(DISCORD_TOKEN);
    expect(readFileSync(join(w.stateDir, "env"), "utf8")).toBe(`DISCORD_BOT_TOKEN=${DISCORD_TOKEN}\n`);
    w.setStdin(`${DISCORD_TOKEN.replace("a", "b")}\n`);
    expect(await w.run("tokens", "--discord")).toMatchObject({ ok: false, error: "not_authorized" });
  });

  it("writes Discord settings with no Slack app, once the bot is in the server", async () => {
    const w = world();
    w.setStdin(`${DISCORD_TOKEN}\n`);
    await w.run("tokens", "--discord");
    expect(await w.run("init", "--discord", "--owner", owner, "--guild", "999999999999999999", "--port", "1")).toMatchObject({ ok: false, error: "not_authorized" });
    const r = await w.run("init", "--discord", "--owner", owner, "--guild", DISCORD_GUILD, "--machine", "Desk", "--port", "1");
    expect(r).toMatchObject({ ok: true, guild_id: DISCORD_GUILD, app_project: null });
    const { config } = loadSettings(w.ctx.configPath);
    expect(config.discord).toEqual({ bot_token: "env:DISCORD_BOT_TOKEN", guild_id: DISCORD_GUILD, channel_name: "cc-desk" });
    expect(config.owners).toEqual([owner]);
    expect(existsSync(join(w.stateDir, "slack-app"))).toBe(false);
  });

  it("has doctor name a refused bot token, and a bot missing from the server", async () => {
    const w = world();
    w.setStdin(`${DISCORD_TOKEN}\n`);
    await w.run("tokens", "--discord");
    await w.run("init", "--discord", "--owner", owner, "--guild", DISCORD_GUILD, "--port", "1");
    const bot = async () => ((await w.run("doctor")).checks as { name: string; ok: boolean; detail: string }[]).find((c) => c.name === "discord_bot");
    expect(await bot()).toMatchObject({ ok: true, detail: "@ob-test-bot is in ob-test" });
    const settings = readFileSync(w.ctx.configPath, "utf8");
    writeFileSync(w.ctx.configPath, settings.replace(DISCORD_GUILD, "999999999999999999"));
    expect((await bot())?.detail).toContain("is not in server 999999999999999999");
    writeFileSync(w.ctx.configPath, settings);
    // setup init loaded the good token into this process, as the service would; the env file's is the one under test.
    delete process.env.DISCORD_BOT_TOKEN;
    writeFileSync(join(w.stateDir, "env"), `DISCORD_BOT_TOKEN=${DISCORD_TOKEN.replace("a", "b")}\n`, { mode: 0o600 });
    expect(await bot()).toMatchObject({ ok: false, detail: expect.stringContaining("Discord rejected the bot token") });
  });

  it("refuses a Slack id as a Discord owner, and Discord without a server", async () => {
    const w = world();
    expect(await w.run("init", "--discord", "--owner", "U123", "--guild", DISCORD_GUILD)).toMatchObject({ ok: false, error: "invalid_input" });
    expect(await w.run("init", "--discord", "--owner", owner)).toMatchObject({ ok: false, error: "invalid_input" });
  });
});

describe("command-center doctor", () => {
  it("warns, without failing the config, until a project is set up", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const r = await w.run("doctor");
    const config = (r.checks as { name: string; ok: boolean; detail: string }[]).find((c) => c.name === "config")!;
    expect(config.ok).toBe(true);
    expect(config.detail).toContain("no project is set up yet");
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, projects: [{ dir: w.repo, channel: "C0AAA111" }] }));
    const set = (await w.run("doctor")).checks.find((c: { name: string }) => c.name === "config");
    expect(set.detail).not.toContain("warning");
  });

  it("reports each key of an earlier release as legacy_keys, without failing", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME);
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, rules: { timeout_seconds: 2 }, workspaces: {}, projects: { exclude: ["tmp-*"] } }));
    const legacy = (await w.run("doctor")).checks.find((c: { name: string }) => c.name === "legacy_keys");
    expect(legacy).toMatchObject({ ok: true });
    expect(legacy.detail).toContain("legacy key rules");
    expect(legacy.detail).toContain("legacy key projects");
    expect(legacy.detail).toContain("legacy key workspaces");
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, projects: [{ dir: w.repo, channel: "C0AAA111" }] }));
    expect((await w.run("doctor")).checks.map((c: { name: string }) => c.name)).not.toContain("legacy_keys");
  });

  it("names a lapsed Slack CLI login, a stopped service and a Slack side that isn't answering", async () => {
    const w = world({ loggedIn: true });
    // Port 1: nothing answers there, unlike the default port, where this machine's own command center may run.
    await w.run("init", "--owner", ME, "--port", "1");
    w.state.loggedIn = false;
    const r = await w.run("doctor");
    expect(r.code).toBe(1);
    const byName = Object.fromEntries((r.checks as { name: string; ok: boolean; detail: string }[]).map((c) => [c.name, c]));
    expect(byName.config!.ok).toBe(true);
    expect(byName.service!.ok).toBe(false);
    expect(byName.slack_cli_login).toMatchObject({ ok: false });
    expect(byName.slack_cli_login!.detail).toContain("login");
    expect(byName.slack).toMatchObject({ ok: false, detail: "not answering" });
    expect(byName.viewer).toMatchObject({ ok: false });
  });

  it("fails the Slack CLI login while launches fail on it, although `slack auth list` still names the team (GH-479)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME, "--port", "1");
    const since = Date.parse("2026-11-03T18:40:39Z");
    writeFileSync(
      join(w.stateDir, "launch-failure.json"),
      JSON.stringify({ cause: "slack_login", detail: "Your access token has expired (token_expired)", since, last_at: since + 3_600_000, attempts: 13, marked: "slack_login" }),
    );
    const byName = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean; detail: string }[]).map((c) => [c.name, c]));
    expect(byName.slack_cli_login).toMatchObject({ ok: false });
    expect(byName.slack_cli_login!.detail).toContain("expired");
    expect(byName.slack_cli_login!.detail).toContain("`slack login`");
    expect(byName.launch).toMatchObject({ ok: false });
    expect(byName.launch!.detail).toContain("13 launches failed since 2026-11-03T18:40:39");
    expect(byName.launch!.detail).toContain("token_expired");
  });

  it("passes the Slack CLI login with the team listed and nothing waiting, though it may have lapsed (GH-481)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME, "--port", "1");
    const byName = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean; detail: string }[]).map((c) => [c.name, c]));
    expect(byName.slack_cli_login).toMatchObject({ ok: true });
  });

  it("still fails the Slack CLI login when no team the settings name is listed (GH-481)", async () => {
    const w = world();
    await w.run("init", "--owner", ME, "--team", TEAM, "--port", "1");
    const byName = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean; detail: string }[]).map((c) => [c.name, c]));
    expect(byName.slack_cli_login).toMatchObject({ ok: false });
  });

  it("fails app_settings while this release's manifest differs from the applied one, naming slack login, and the login check while a wait is recorded (GH-481)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME, "--port", "1");
    writeFileSync(join(w.stateDir, "manifest.sha256"), `${"0".repeat(64)}\n`);
    writeFileSync(join(w.stateDir, "settings-wait.json"), JSON.stringify({ manifest_sha256: "a".repeat(64), failed_at: 1 }));
    const byName = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean; detail: string }[]).map((c) => [c.name, c]));
    expect(byName.app_settings).toMatchObject({ ok: false });
    expect(byName.app_settings!.detail).toContain("run `slack login` on this machine");
    expect(byName.slack_cli_login).toMatchObject({ ok: false });
  });

  it("passes app_settings when the applied manifest is this release's, and before any is recorded (GH-481)", async () => {
    const w = world({ loggedIn: true });
    await w.run("init", "--owner", ME, "--port", "1");
    const first = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean }[]).map((c) => [c.name, c]));
    expect(first.app_settings).toMatchObject({ ok: true });
    // The name the get-manifest hook renders, defaults included.
    const appName = slackSettings(loadSettings(w.ctx.configPath).config).app_name;
    writeFileSync(join(w.stateDir, "manifest.sha256"), `${manifestHash(manifestText(appName))}\n`);
    const second = Object.fromEntries(((await w.run("doctor")).checks as { name: string; ok: boolean }[]).map((c) => [c.name, c]));
    expect(second.app_settings).toMatchObject({ ok: true });
  });

  it("is healthy when the service runs, is connected to Slack on the recorded app, and its web app answers", async () => {
    const w = world({ loggedIn: true });
    viewer = await listen();
    await w.run("init", "--owner", ME, "--port", portOf(viewer));
    const cfg = parse(readFileSync(w.ctx.configPath, "utf8"));
    writeFileSync(w.ctx.configPath, stringify({ ...cfg, projects: [{ dir: w.repo, channel: "C0AAA111" }] }));
    await w.run("service", "install");
    writeFileSync(appsFile(w.stateDir), JSON.stringify({ [TEAM]: { app_id: "A0APP", team_id: TEAM } }));
    writeFileSync(join(w.stateDir, "launcher.log"), "command center started\n");
    const r = await w.run("doctor");
    expect(r).toMatchObject({ ok: true, healthy: true, code: 0 });
    expect(r.checks.find((c: { name: string }) => c.name === "slack").detail).toBe("connected as @pixie (UBOT)");
  });
});

describe("interactive setup", () => {
  it("runs the same steps with prompts, retrying a bad code with a new ticket", async () => {
    const w = world();
    viewer = await listen();
    let printed = "";
    const output = new Writable({
      write(chunk, _enc, cb) {
        printed += String(chunk);
        cb();
      },
    });
    const input = Readable.from([`BADCODE\nGOODCODE\n`]);
    w.state.ticket = "";
    const code = await interactiveSetup(w.ctx, { input, output, port: Number(portOf(viewer)) });
    expect(printed).toContain("/slackauthticket TICKET1");
    expect(printed).toContain("/slackauthticket TICKET2");
    expect(printed).toContain("Connected as @pixie");
    expect(printed).toContain("setup project");
    expect(code).toBe(0);
    expect(parse(readFileSync(w.ctx.configPath, "utf8")).projects).toBeUndefined();
  });
});
