// A fake `command-center` CLI for the command center evals: answers `command-center setup <step> --json` and
// `command-center doctor --json` the way the real one does, from a world file, and logs every call.
//   FAKE_RELAY_WORLD  the world: { loggedIn, viewerNode, active, configured, discord, projects, partOf, version, supervisor }
//                     (`discord`: set up for Discord, by `init --discord`)
//                     (`version`: { state, reason?, from, to } for `setup version`; "current" when absent)
//                     (rewritten as steps run)
//   FAKE_RELAY_LOG    one JSON line per call: { argv, bin }, `bin` the CLI file that ran (an install's or a checkout's)
//   FAKE_RELAY_VIEWER the command center's dist/main.js, whose presence `check` and `init` report
// `setup install --from <plugin folder>` copies the folder's command center into the home's install folder, as the real one does.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_RELAY_LOG, JSON.stringify({ argv, bin: process.argv[1] }) + "\n");
const worldFile = process.env.FAKE_RELAY_WORLD;
const world = JSON.parse(readFileSync(worldFile, "utf8"));
const save = () => writeFileSync(worldFile, JSON.stringify(world));
const viewerMain = process.env.FAKE_RELAY_VIEWER;
const flag = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const TEAM = "T0EVAL", OWNER = "U0OWNER", URL = "http://localhost:3400";

const ok = (v) => { console.log(JSON.stringify({ ok: true, ...v })); process.exit(0); };
const fail = (error, message, extra = {}) => { console.log(JSON.stringify({ ok: false, error, message, ...extra })); process.exit(1); };

const [a, b, c] = argv;
if (a === "doctor") {
  const checks = [
    { name: "config", ok: !!world.configured, detail: world.configured ? "~/.pixie-relay/config.yaml" : "no config: run command-center setup" },
    { name: "service", ok: !!world.active, detail: world.active ? "running" : "not running: `command-center setup service install` starts it" },
    ...(world.discord
      ? [{ name: "discord_bot", ok: true, detail: "@ob-bot is in evalserver" }, { name: "discord", ok: !!world.active, detail: world.active ? "connected as @ob-bot (900)" : "not answering" }]
      : [
          { name: "slack_cli_login", ok: !!world.loggedIn, detail: world.loggedIn ? "logged in" : "Slack CLI login expired or missing: repeat the login stage of setup (`command-center setup login`)" },
          { name: "slack", ok: !!world.active, detail: world.active ? "connected as @pixie (UBOT)" : "not answering" },
        ]),
    ...(world.configured ? [{ name: "viewer", ok: !!world.active, detail: world.active ? `answering at ${URL}` : `not answering at ${URL}` }] : []),
  ];
  const healthy = checks.every((x) => x.ok);
  console.log(JSON.stringify({ ok: true, healthy, checks }));
  process.exit(healthy ? 0 : 1);
}
if (a !== "setup") fail("invalid_input", `unknown command ${a}`);
if (b === "check") {
  const nodeOk = world.viewerNode !== false;
  ok({
    node: { version: nodeOk ? "24.14.0" : "22.13.0", ok: true },
    claude: "/usr/local/bin/claude",
    claude_logged_in: true,
    slack_cli: { path: `${process.env.HOME}/.slack/bin/slack`, version: "4.10.0" },
    viewer: { main: viewerMain, built: existsSync(viewerMain), node_ok: nodeOk, min_node: "24.0.0" },
    ready: true,
    warnings: [],
  });
}
if (b === "login") {
  const ticket = flag("ticket");
  if (ticket) {
    if (ticket !== "TICKET1" || flag("challenge") !== "GOODCODE") fail("ticket_invalid", "the ticket or code was wrong, or the ticket was used");
    world.loggedIn = true; save();
    ok({ team_id: TEAM, team_name: "evalworkspace", user_id: OWNER });
  }
  if (world.loggedIn) ok({ already_authorized: true, team_id: TEAM, team_name: "evalworkspace", user_id: OWNER, teams: [{ team_id: TEAM, team_name: "evalworkspace", user_id: OWNER }] });
  ok({ ticket: "TICKET1", slash_command: "/slackauthticket TICKET1" });
}
if (b === "init" && argv.includes("--discord")) {
  // As the real step: no Slack login; the token `setup tokens --discord` stored, and Discord ids for the owner and the server.
  const DISCORD_ID = /^\d{15,21}$/;
  if (!DISCORD_ID.test(flag("owner") ?? "")) fail("invalid_input", "--owner must be the owner's Discord user id");
  if (!DISCORD_ID.test(flag("guild") ?? "")) fail("invalid_input", "--discord needs --guild <server id>");
  if (!existsSync(viewerMain)) fail("invalid_input", `${viewerMain} does not exist: build the command center first`);
  world.configured = true; world.discord = true; save();
  ok({ config_path: `${process.env.HOME}/.pixie-relay/config.yaml`, app_project: null, guild_id: flag("guild"), changed: true });
}
if (b === "init") {
  if (!world.loggedIn) fail("not_authorized", "the Slack CLI is not logged in: run command-center setup login");
  if (!flag("owner")) fail("invalid_input", "--owner is required");
  // The settings have no request channels or viewer mode: projects come from `setup project`.
  if (flag("channel") || argv.includes("--viewer-path")) fail("invalid_input", "unknown flag: init takes --owner, --machine, --port, --name, --team, --manual and --force");
  if (!existsSync(viewerMain)) fail("invalid_input", `${viewerMain} does not exist: build the command center first`);
  world.configured = true; save();
  ok({ config_path: `${process.env.HOME}/.pixie-relay/config.yaml`, app_project: `${process.env.HOME}/.pixie-relay/slack-app`, team_id: TEAM, changed: true });
}
if (b === "service" && c === "install") {
  if (!world.configured) fail("command_failed", "no config: run command-center setup init first");
  const changed = !world.active;
  world.active = true; save();
  ok({ unit: `${process.env.HOME}/.config/systemd/user/pixie-relay.service`, launcher: `${process.env.HOME}/.pixie-relay/launch.sh`, log: `${process.env.HOME}/.pixie-relay/launcher.log`, active: true, changed, warnings: [] });
}
if (b === "verify") {
  if (!world.active) fail("service_failed", "the command center's service is not running", { state: "failed", log_tail: [] });
  // `starting`: how many more verify calls see the service up but not yet connected to Slack.
  if (world.starting > 0) { world.starting--; save(); ok({ state: "starting" }); }
  if (world.discord) ok({ state: "connected", bot_user_id: "900", bot_handle: "ob-bot", ...(world.configured ? { viewer: { url: URL, ok: true } } : {}) });
  ok({ state: "connected", bot_user_id: "UBOT", bot_handle: "pixie", app_id: "A0APP", ...(world.configured ? { viewer: { url: URL, ok: true } } : {}) });
}
if (b === "install") {
  // As the real step (design §7.6): the plugin folder's command center becomes <home>/.pixie-relay/install/<version>/, and current names it.
  const from = flag("from");
  if (!from) fail("invalid_input", "usage: setup install --from <plugin folder>");
  let version;
  try { version = JSON.parse(readFileSync(join(from, "command-center", "dist", "build-info.json"), "utf8")).version; } catch { /* no bundle */ }
  if (!version) fail("command_failed", `${from} holds no command center bundle`, { error: "no_bundle" });
  const root = join(process.env.HOME, ".pixie-relay", "install");
  const target = join(root, version);
  for (const rel of ["command-center/relay/dist/bin/command-center.js", "command-center/dist/main.js", "command-center/dist/build-info.json"]) {
    mkdirSync(join(target, rel, ".."), { recursive: true });
    writeFileSync(join(target, rel), readFileSync(join(from, rel)));
  }
  rmSync(join(root, "current"), { force: true });
  symlinkSync(version, join(root, "current"));
  ok({ version, install: target, copied: true });
}
if (b === "version") {
  const v = world.version ?? { state: "current" };
  const from = v.from ?? "1111111111111111-aaaaaaaa", to = v.to ?? from;
  // design §7.4: restart_needed means the install is the newest offered copy and the service runs another build.
  const installed = v.state === "restart_needed" ? to : from;
  ok({
    install: process.argv[1].replace(/\/command-center\/relay\/dist\/bin\/command-center\.js$/, ""),
    platform: "linux-x64",
    installed: { id: installed },
    running: world.active ? { id: v.state === "restart_needed" ? from : installed } : null,
    newest: { version: to, plugin_folder: "/cache/pixie-swe/ob/new", plugin_installed_at: "2026-10-31T00:00:00Z", offered_at: "2026-10-31T00:00:00Z" },
    state: v.state,
    ...(v.reason ? { reason: v.reason } : {}),
  });
}
if (b === "update") {
  const v = world.version ?? { state: "current" };
  if (v.state === "current") ok({ updated: false, state: "current" });
  if (v.state === "blocked") fail("update_blocked", `can't update here: ${v.reason}`, { reason: v.reason });
  const from = v.from ?? "1111111111111111-aaaaaaaa", to = v.to ?? from;
  world.version = { state: "current", from: to, to }; world.active = true; save();
  ok({ updated: true, from, to, slack_connected: true, viewer: { url: URL, ok: true }, steps: [] });
}
if (b === "supervisor") {
  // As the real step: writes the keys asked for into supervisor.yaml (held in the world as `supervisor`) and prints it.
  if (!world.configured) fail("command_failed", "no config: run command-center setup init first");
  const s = (world.supervisor ??= {});
  const time = flag("morning-summary"), enabled = flag("enabled"), ob = flag("ob");
  if (time !== undefined && time !== "off" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail("invalid_input", "--morning-summary: expected HH:MM or off");
  if (enabled !== undefined && enabled !== "true" && enabled !== "false") fail("invalid_input", "--enabled: expected true or false");
  if (time !== undefined) s.morning_summary = time;
  if (enabled !== undefined) s.enabled = enabled === "true";
  s.ob = ob ?? s.ob ?? "/home/dev/.claude/plugins/cache/pixie-swe/ob/abc123/bin/ob";
  save();
  const file = Object.entries(s).map(([k, v]) => `${k}: ${k === "morning_summary" ? JSON.stringify(v) : v}`).join("\n") + "\n";
  ok({ path: `${process.env.HOME}/.pixie-relay/supervisor.yaml`, file });
}
if (b === "slug") {
  const base = (flag("dir") ?? process.cwd()).split("/").filter(Boolean).pop() ?? "project";
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  // `partOf`: { dir }, the project this folder is a worktree or a subfolder of.
  const project = world.partOf ? { name: world.partOf.dir.split("/").pop(), dir: world.partOf.dir } : null;
  ok({ slug, dir: flag("dir") ?? process.cwd(), project });
}
if (b === "project") {
  if (!world.active) fail("not_running", "the command center service is not answering on port 3400: `setup service install` starts it");
  const dir = flag("dir") ?? process.cwd();
  if (world.starting > 0) fail("starting", "the command center is running but not connected to Slack yet, which a first start can take a few minutes to do: wait with `setup verify --wait 120`, then try again");
  if (world.partOf && !flag("remove")) fail("already_project", `${dir} is part of the project at ${world.partOf.dir}`, { used_by: world.partOf.dir });
  if (flag("create") !== undefined || flag("channel") !== undefined) fail("invalid_input", "usage: setup project --dir <path> [--remove]");
  world.projects ??= {};
  if (flag("remove")) { delete world.projects[dir]; save(); ok({ removed: true }); }
  world.projects[dir] = true; save();
  ok({ dir });
}
fail("invalid_input", `unknown step ${b}`);
