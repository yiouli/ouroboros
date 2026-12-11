import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { spawn } from "node:child_process";
import { commandCenterPaths, envdCopyName, main, servicesDir, servicesHook, servicesStart } from "../src/index.js";

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

function exe(file: string, body: string) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

/**
 * A machine and a plugin folder in Claude Code's cache: stand-in envd bundles whose pixie-env prints its version,
 * writes the user unit on install-service and answers `ls --json` from $FAKE_ENVS; stand-in command center entries
 * that log their arguments and print $FAKE_OFFER / $FAKE_UPDATE; a systemctl that keeps pixie-envd's state; and a
 * claude whose `plugin list --json` prints $FAKE_PLUGINS.
 */
function machine(o: { envd?: boolean; commandCenter?: boolean; version?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ob-services-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const plugin = join(home, ".claude/plugins/cache/pixie-swe/ob/abc123");
  const bin = join(plugin, "bin");
  const log = join(root, "calls.log");
  exe(join(bin, "pixie-env"), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(${JSON.stringify(o.version ?? "0.2.1")}); process.exit(0); }
if (a[0] === "ls" && a[1] === "--json") { if (process.env.FAKE_ENVD_DOWN) process.exit(1); console.log(process.env.FAKE_ENVS || "[]"); process.exit(0); }
if (a[0] === "install-service") {
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(process.env.HOME, ".config/systemd/user");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pixie-envd.service"), "ExecStart=" + process.execPath + " " + a[a.indexOf("--envd") + 1] + "\\n");
  process.exit(0);
}
process.exit(2);
`);
  exe(join(bin, "envd"), "#!/usr/bin/env node\n// plugin build\n");
  exe(join(bin, "pixie-env-hook"), "#!/usr/bin/env node\n");
  const cc = (file: string, out: string) =>
    exe(file, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(file)} + " " + process.argv.slice(2).join(" ") + "\\n");
console.log(process.env[${JSON.stringify(out)}] || "{}");
`);
  cc(join(plugin, "command-center/relay/dist/bin/command-center.js"), "FAKE_OFFER");
  const current = join(home, ".pixie-relay/install/current/command-center/relay/dist/bin/command-center.js");
  cc(current, "FAKE_UPDATE");
  if (o.commandCenter) writeFileSync(join(home, ".pixie-relay/config.yaml"), "updates:\n  auto: true\n");
  const tools = join(root, "tools");
  exe(join(tools, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> ${log}
[ -n "$FAKE_NO_BUS" ] && { echo "Failed to connect to user scope bus" >&2; exit 1; }
state=${join(root, "envd-active")}
case "$*" in
  *is-active*) [ -f "$state" ] && exit 0 || exit 3 ;;
  *"enable --now"*|*restart*) touch "$state" ;;
esac
exit 0
`);
  exe(join(tools, "claude"), `#!/bin/sh\necho "$FAKE_PLUGINS"\n`);
  Object.assign(process.env, {
    HOME: home,
    OB_TOOLS_DIR: join(home, ".ouroboros/tools"),
    PATH: `${tools}${delimiter}${saved.PATH}`,
    FAKE_OFFER: JSON.stringify({ ok: true, version: "v2", install: "x", copied: true }),
    FAKE_UPDATE: JSON.stringify({ updated: false, state: "current", waited: "current" }),
  });
  delete process.env.PIXIE_RELAY_STATE_DIR;
  delete process.env.PIXIE_RELAY_CONFIG;
  delete process.env.CC_SESSION_TOKEN;
  delete process.env.OB_SERVICES_DIR;
  // An envd already set up from an earlier plugin build of the same version.
  if (o.envd) {
    const old = join(root, "old-bin");
    for (const f of ["pixie-env", "envd", "pixie-env-hook"]) exe(join(old, f), readFileSync(join(bin, f), "utf8").replace("plugin build", "earlier build"));
    const copy = join(home, ".ouroboros/tools/envd", envdCopyName(old, o.version ?? "0.2.1"));
    for (const f of ["pixie-env", "envd", "pixie-env-hook"]) {
      exe(join(copy, f), readFileSync(join(old, f), "utf8"));
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      symlinkSync(join(copy, f), join(home, ".local/bin", f));
    }
    mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(home, ".config/systemd/user/pixie-envd.service"), `ExecStart=node ${join(copy, "envd")}\n`);
    writeFileSync(join(root, "envd-active"), "");
  }
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { root, home, plugin, bin, calls, current };
}

async function ob(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const run = async (...argv: string[]) => {
  const r = await ob("services", "update", "--json", ...argv);
  return { ...r, json: JSON.parse(r.out.trim().split("\n").pop() ?? "{}") };
};

describe("ob services update: envd (GH-972)", () => {
  it("moves envd onto the plugin's bundles when they were rebuilt with the same version", async () => {
    const m = machine({ envd: true });
    const r = await run("--plugin", m.plugin);
    expect(r.code).toBe(0);
    const to = envdCopyName(m.bin, "0.2.1");
    expect(r.json.envd).toMatchObject({ outcome: "updated", to });
    expect(readlinkSync(join(m.home, ".local/bin/envd"))).toBe(join(m.home, ".ouroboros/tools/envd", to, "envd"));
    expect(readFileSync(join(m.home, ".config/systemd/user/pixie-envd.service"), "utf8")).toContain(join(to, "envd"));
    expect(m.calls()).toContain("systemctl --user restart pixie-envd");
    // A second run finds it current and restarts nothing.
    const again = await run("--plugin", m.plugin);
    expect(again.json.envd).toMatchObject({ outcome: "current" });
    expect(m.calls().filter((c) => c.includes("restart"))).toHaveLength(1);
  });

  it("waits while an environment is changing, and updates once none is", async () => {
    const m = machine({ envd: true });
    const before = readlinkSync(join(m.home, ".local/bin/envd"));
    process.env.FAKE_ENVS = JSON.stringify([{ slug: "shop-1", phase: "building" }, { slug: "web-2", phase: "ready" }]);
    const r = await run("--plugin", m.plugin);
    expect(r.json.envd).toMatchObject({ outcome: "waited", waited: "busy" });
    expect(r.json.envd.message).toContain("shop-1 (building)");
    expect(readlinkSync(join(m.home, ".local/bin/envd"))).toBe(before);
    expect(m.calls().filter((c) => c.includes("restart"))).toEqual([]);
    process.env.FAKE_ENVS = JSON.stringify([{ slug: "shop-1", phase: "ready" }]);
    expect((await run("--plugin", m.plugin)).json.envd).toMatchObject({ outcome: "updated" });
  });

  it("leaves a machine without envd's user service alone", async () => {
    const m = machine();
    const r = await run("--plugin", m.plugin);
    expect(r.json.envd).toMatchObject({ outcome: "absent" });
    expect(existsSync(join(m.home, ".ouroboros/tools/envd"))).toBe(false);
  });

  it("fails, exiting 1, when envd doesn't answer after its restart", async () => {
    const m = machine({ envd: true });
    process.env.FAKE_ENVD_DOWN = "1";
    const r = await run("--plugin", m.plugin, "--answer-wait", "1");
    expect(r.code).toBe(1);
    expect(r.json.envd).toMatchObject({ outcome: "failed" });
    expect(r.json.envd.message).toContain("does not answer");
  });
});

describe("ob services update: the command center (GH-972)", () => {
  it("offers the plugin folder, then runs the installed build's automatic update, and reports what it did", async () => {
    const m = machine({ commandCenter: true });
    process.env.FAKE_UPDATE = JSON.stringify({ updated: true, from: "aaa-1", to: "bbb-2" });
    const r = await run("--plugin", m.plugin);
    expect(r.json.command_center).toEqual({ outcome: "updated", from: "aaa-1", to: "bbb-2" });
    const calls = m.calls();
    expect(calls[0]).toBe(`${join(m.plugin, "command-center/relay/dist/bin/command-center.js")} setup offer --from ${m.plugin} --json`);
    expect(calls[1]).toBe(`${m.current} setup update --auto --json`);
  });

  it("reports the update's reason to wait", async () => {
    const m = machine({ commandCenter: true });
    process.env.FAKE_UPDATE = JSON.stringify({ updated: false, state: "update_available", waited: "busy" });
    expect((await run("--plugin", m.plugin)).json.command_center).toEqual({ outcome: "waited", waited: "busy" });
  });

  it("inside a session the command center runs, touches nothing: the restart would end that session", async () => {
    const m = machine({ commandCenter: true });
    process.env.CC_SESSION_TOKEN = "t";
    expect((await run("--plugin", m.plugin)).json.command_center).toEqual({ outcome: "waited", waited: "inside_service" });
    expect(m.calls()).toEqual([]);
  });

  it("leaves a machine without the command center's settings alone", async () => {
    const m = machine();
    expect((await run("--plugin", m.plugin)).json.command_center).toEqual({ outcome: "absent" });
    expect(m.calls()).toEqual([]);
  });
});

describe("ob services update: the run (GH-972)", () => {
  it("finds the plugin's user-scope install by its id when no folder is named", async () => {
    const m = machine({ commandCenter: true });
    process.env.FAKE_PLUGINS = JSON.stringify([
      { id: "ob@pixie-swe", scope: "project", installPath: "/nowhere" },
      { id: "ob@pixie-swe", scope: "user", installPath: m.plugin },
    ]);
    const r = await run("--plugin-id", "ob@pixie-swe");
    expect(r.json.plugin).toBe(m.plugin);
    expect(m.calls()[0]).toContain(`setup offer --from ${m.plugin}`);
  });

  it("waits, exiting 0, when the plugin has no user-scope install", async () => {
    machine();
    process.env.FAKE_PLUGINS = "[]";
    const r = await run("--plugin-id", "ob@pixie-swe");
    expect(r.code).toBe(0);
    expect(r.json.envd).toMatchObject({ outcome: "waited", waited: "no_plugin" });
  });

  it("records the run and appends it to the log", async () => {
    const m = machine({ commandCenter: true });
    await run("--plugin", m.plugin);
    await run("--plugin", m.plugin);
    const dir = join(m.home, ".ouroboros/services");
    expect(JSON.parse(readFileSync(join(dir, "update.json"), "utf8"))).toMatchObject({ plugin: m.plugin, command_center: { outcome: "current" } });
    expect(readFileSync(join(dir, "update.log"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("waits while another run holds the lock", async () => {
    const m = machine({ commandCenter: true });
    mkdirSync(join(m.home, ".ouroboros/services"), { recursive: true });
    writeFileSync(join(m.home, ".ouroboros/services/.lock"), String(process.pid));
    expect((await run("--plugin", m.plugin)).json.command_center).toEqual({ outcome: "waited", waited: "running" });
    expect(m.calls()).toEqual([]);
  });

  it("prints a line per service for a person", async () => {
    const m = machine({ envd: true });
    const r = await ob("services", "update", "--plugin", m.plugin);
    expect(r.out).toMatch(/^envd: updated \(/m);
    expect(r.out).toMatch(/^command center: absent$/m);
  });
});

describe("ob services install (GH-972)", () => {
  const units = (home: string) => join(home, ".config/systemd/user");

  it("writes the launcher and a 30-minute timer, starts it, and removes the command center's own updater", async () => {
    const m = machine({ commandCenter: true });
    mkdirSync(units(m.home), { recursive: true });
    for (const f of ["pixie-relay-update.service", "pixie-relay-update.timer"]) writeFileSync(join(units(m.home), f), "[Unit]\n");
    const r = await ob("services", "install", "--plugin", m.plugin, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ installed: true, changed: true, legacy_removed: true });
    const launcher = readFileSync(join(m.home, ".ouroboros/services/update.sh"), "utf8");
    expect(launcher).toContain(`node=${process.execPath}`);
    expect(launcher).toContain("claude plugin list --json");
    expect(launcher).toContain("ob@pixie-swe");
    expect(launcher).toContain('exec "$node" "$plugin/bin/ob" services update --plugin "$plugin" --json');
    const svc = readFileSync(join(units(m.home), "ob-services-update.service"), "utf8");
    expect(svc).toContain("Type=oneshot");
    expect(svc).toContain(`ExecStart=/bin/sh ${join(m.home, ".ouroboros/services/update.sh")}`);
    expect(svc).toMatch(/^Environment=PATH=.*\/tools:/m);
    const timer = readFileSync(join(units(m.home), "ob-services-update.timer"), "utf8");
    expect(timer).toContain("OnUnitActiveSec=30min");
    expect(timer).toContain("OnActiveSec=10min");
    for (const f of ["pixie-relay-update.service", "pixie-relay-update.timer"]) expect(existsSync(join(units(m.home), f))).toBe(false);
    expect(m.calls()).toContain("systemctl --user disable --now pixie-relay-update.timer");
    expect(m.calls()).toContain("systemctl --user enable --now ob-services-update.timer");
  });

  it("changes nothing the second time, and only makes sure the timer runs", async () => {
    const m = machine({ envd: true });
    await ob("services", "install", "--plugin", m.plugin);
    const before = m.calls().length;
    const r = await ob("services", "install", "--plugin", m.plugin, "--json");
    expect(JSON.parse(r.out)).toMatchObject({ installed: true, changed: false, legacy_removed: false });
    expect(m.calls().slice(before)).toEqual(["systemctl --user enable --now ob-services-update.timer"]);
  });

  it("refuses a plugin folder Claude Code didn't install, unless its id is named", async () => {
    const m = machine();
    const dev = join(m.root, "checkout/plugins/ouroboros");
    mkdirSync(dev, { recursive: true });
    expect((await ob("services", "install", "--plugin", dev)).code).toBe(64);
    expect((await ob("services", "install", "--plugin", dev, "--plugin-id", "ob@pixie-swe")).code).toBe(0);
  });

  it("start --install installs the timer, then has systemd start the updater's own unit", async () => {
    const m = machine({ commandCenter: true });
    const r = await ob("services", "start", "--plugin", m.plugin, "--install", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ started: true });
    expect(existsSync(join(units(m.home), "ob-services-update.timer"))).toBe(true);
    const calls = m.calls();
    const start = calls.indexOf("systemctl --user start --no-block ob-services-update.service");
    expect(start).toBeGreaterThan(calls.indexOf("systemctl --user enable --now ob-services-update.timer"));
    // The run is the unit's: start itself never runs the updater, so no command center entry was called.
    expect(calls.filter((c) => c.includes("command-center.js"))).toEqual([]);
  });

  it("start without --install only starts the unit", async () => {
    const m = machine({ commandCenter: true });
    expect((await ob("services", "start", "--plugin", m.plugin)).code).toBe(0);
    expect(m.calls()).toEqual(["systemctl --user start --no-block ob-services-update.service"]);
  });

  it("start on macOS kickstarts the updater's agent", () => {
    const ran: string[][] = [];
    const r = servicesStart({ platform: "darwin", run: (cmd, args) => { ran.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; } });
    expect(r).toMatchObject({ started: true });
    expect(ran).toEqual([["launchctl", "kickstart", `gui/${process.getuid?.() ?? 0}/com.pixie.ob.services-update`]]);
  });

  it("start --now runs the update now in a transient unit of its own, without the caller's session token", () => {
    process.env.CC_SESSION_TOKEN = "t";
    process.env.PIXIE_RELAY_STATE_DIR = "/state";
    const ran: string[][] = [];
    const r = servicesStart({ platform: "linux", now: { ob: "/cc/bin/ob", pluginId: "ob@pixie-swe", force: true }, run: (cmd, args) => { ran.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; } });
    expect(r).toMatchObject({ started: true, unit: expect.stringMatching(/^ob-services-update-now-\d+$/) });
    const [cmd, ...args] = ran[0]!;
    expect(cmd).toBe("systemd-run");
    expect(args.slice(0, 3)).toEqual(["--user", "--no-block", "--collect"]);
    expect(args).toContain(`--setenv=PATH=${process.env.PATH}`);
    expect(args).toContain("--setenv=PIXIE_RELAY_STATE_DIR=/state");
    expect(args.join(" ")).not.toContain("CC_SESSION_TOKEN");
    expect(args.slice(-9)).toEqual([process.execPath, "/cc/bin/ob", "services", "update", "--plugin-id", "ob@pixie-swe", "--now", "--force", "--json"]);
  });

  it("start --now without --force leaves --force off the run", () => {
    const ran: string[][] = [];
    servicesStart({ platform: "linux", now: { ob: "/cc/bin/ob", pluginId: "ob@pixie-swe", force: false }, run: (cmd, args) => { ran.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; } });
    expect(ran[0]!.slice(-7)).toEqual(["/cc/bin/ob", "services", "update", "--plugin-id", "ob@pixie-swe", "--now", "--json"]);
  });

  it("start --now on macOS starts nothing and says so", () => {
    const ran: string[][] = [];
    const r = servicesStart({ platform: "darwin", now: { ob: "/cc/bin/ob", pluginId: "ob@pixie-swe", force: false }, run: (cmd, args) => { ran.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; } });
    expect(r).toEqual({ started: false, message: expect.stringContaining("macOS") });
    expect(ran).toEqual([]);
  });

  it("start says why when the service manager refuses", async () => {
    machine({ commandCenter: true });
    process.env.FAKE_NO_BUS = "1";
    const r = await ob("services", "start", "--json");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ started: false, message: expect.stringContaining("user scope bus") });
  });
});

describe("ob hook services (GH-972)", () => {
  function hookWorld(o: { envd?: boolean; commandCenter?: boolean; installed?: boolean; dev?: boolean; auto?: boolean | null }) {
    const m = machine({ envd: o.envd, commandCenter: o.commandCenter });
    if (o.auto !== null) { mkdirSync(servicesDir(), { recursive: true }); writeFileSync(join(servicesDir(), "auto.json"), JSON.stringify({ auto: o.auto ?? true })); }
    const root = o.dev ? join(m.root, "checkout/plugins/ouroboros") : m.plugin;
    exe(join(root, "bin/ob"), "#!/bin/sh\n");
    if (o.installed) { mkdirSync(join(m.home, ".config/systemd/user"), { recursive: true }); writeFileSync(join(m.home, ".config/systemd/user/ob-services-update.timer"), ""); }
    const started: string[][] = [];
    const fake = ((cmd: string, args: string[]) => { started.push([cmd, ...args]); return { unref: () => undefined }; }) as unknown as typeof spawn;
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: root };
    return { ...m, root, started, fake, env };
  }

  it("has the service manager start the updater's unit, installing the timer first when it is missing", () => {
    const w = hookWorld({ commandCenter: true });
    expect(servicesHook(w.env, w.fake)).toEqual({ code: 0 });
    expect(w.started).toEqual([[process.execPath, join(w.root, "bin/ob"), "services", "start", "--plugin", w.root, "--json", "--install"]]);
  });

  it("leaves out --install once the timer is there, and runs for envd alone too", () => {
    const w = hookWorld({ envd: true, installed: true });
    servicesHook(w.env, w.fake);
    expect(w.started).toEqual([[process.execPath, join(w.root, "bin/ob"), "services", "start", "--plugin", w.root, "--json"]]);
  });

  it("does nothing on a machine with neither service, in a session whose plugin is a checkout, or with auto-update not turned on", () => {
    for (const o of [{}, { commandCenter: true, dev: true }, { commandCenter: true, auto: null }, { commandCenter: true, auto: false }]) {
      const w = hookWorld(o);
      servicesHook(w.env, w.fake);
      expect(w.started).toEqual([]);
    }
  });

  it("finds the command center's settings at PIXIE_RELAY_CONFIG", () => {
    const env = { HOME: "/h", PIXIE_RELAY_CONFIG: "/elsewhere.yaml" };
    expect(commandCenterPaths(env)).toEqual({ stateDir: "/h/.pixie-relay", config: "/elsewhere.yaml" });
  });
});

describe("ob services auto on|off|status (GH-972 follow-up)", () => {
  function claudeHome(o: { settings?: unknown; known?: boolean; commandCenter?: boolean; envd?: boolean } = {}) {
    const m = machine({ commandCenter: o.commandCenter, envd: o.envd });
    mkdirSync(join(m.home, ".claude/plugins"), { recursive: true });
    if (o.known !== false) {
      writeFileSync(join(m.home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({
        "pixie-swe": { source: { source: "github", repo: "yiouli/pixie-swe", ref: "main" }, installLocation: "/x", lastUpdated: "2026-12-01T00:00:00Z" },
      }));
    }
    if (o.settings !== undefined) writeFileSync(join(m.home, ".claude/settings.json"), JSON.stringify(o.settings, null, 2));
    const settings = () => JSON.parse(readFileSync(join(m.home, ".claude/settings.json"), "utf8"));
    const ccConfig = () => readFileSync(join(m.home, ".pixie-relay/config.yaml"), "utf8");
    const timer = join(m.home, ".config/systemd/user/ob-services-update.timer");
    return { ...m, settings, ccConfig, timer };
  }
  const auto = async (m: { plugin: string }, ...a: string[]) => {
    const r = await ob("services", "auto", ...a, "--plugin", m.plugin, "--json");
    return { ...r, json: r.code === 0 ? JSON.parse(r.out) : null };
  };

  it("status is undecided on a machine that never chose", async () => {
    const m = claudeHome();
    expect((await auto(m, "status")).json).toEqual({ auto: null });
  });

  it("on: the marketplace's auto-update, ob's updater and the command center's updates, keeping every other setting", async () => {
    const m = claudeHome({ commandCenter: true, settings: { enabledPlugins: { "ob@pixie-swe": true }, extraKnownMarketplaces: { other: { source: { source: "github", repo: "a/b" } } } } });
    writeFileSync(join(m.home, ".pixie-relay/config.yaml"), "# my settings\nowners: [U1]\nupdates:\n  auto: false\n");
    const r = await auto(m, "on");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ auto: true, marketplace: "pixie-swe", updater: { installed: true }, command_center: "on" });
    expect(m.settings()).toEqual({
      enabledPlugins: { "ob@pixie-swe": true },
      extraKnownMarketplaces: {
        other: { source: { source: "github", repo: "a/b" } },
        "pixie-swe": { source: { source: "github", repo: "yiouli/pixie-swe", ref: "main" }, autoUpdate: true },
      },
    });
    expect(existsSync(m.timer)).toBe(true);
    expect(m.ccConfig()).toBe("# my settings\nowners: [U1]\nupdates:\n  auto: true\n");
    expect((await auto(m, "status")).json).toEqual({ auto: true });
  });

  it("off: turns all three off, and the session start hook then starts nothing", async () => {
    const m = claudeHome({ commandCenter: true });
    await auto(m, "on");
    const r = await auto(m, "off");
    expect(r.json).toMatchObject({ auto: false, command_center: "off" });
    expect(m.settings().extraKnownMarketplaces["pixie-swe"].autoUpdate).toBe(false);
    expect(existsSync(m.timer)).toBe(false);
    expect(m.calls()).toContain("systemctl --user disable --now ob-services-update.timer");
    expect(m.ccConfig()).toContain("auto: false");
    expect((await auto(m, "status")).json).toEqual({ auto: false });
    exe(join(m.plugin, "bin/ob"), "#!/bin/sh\n");
    const started: string[][] = [];
    const fake = ((cmd: string, args: string[]) => { started.push([cmd, ...args]); return { unref: () => undefined }; }) as unknown as typeof spawn;
    servicesHook({ ...process.env, CLAUDE_PLUGIN_ROOT: m.plugin }, fake);
    expect(started).toEqual([]);
  });

  it("on a machine without the command center, leaves its settings alone", async () => {
    const m = claudeHome();
    expect((await auto(m, "on")).json).toMatchObject({ command_center: "absent" });
    expect(existsSync(join(m.home, ".pixie-relay/config.yaml"))).toBe(false);
  });

  it("refuses, writing nothing, when Claude Code doesn't know the marketplace or its settings don't parse", async () => {
    const m = claudeHome({ known: false });
    expect((await auto(m, "on")).code).toBe(1);
    expect(existsSync(join(m.home, ".claude/settings.json"))).toBe(false);
    expect(existsSync(m.timer)).toBe(false);
    const bad = claudeHome();
    writeFileSync(join(bad.home, ".claude/settings.json"), "{ not json");
    expect((await auto(bad, "on")).code).toBe(1);
    expect(readFileSync(join(bad.home, ".claude/settings.json"), "utf8")).toBe("{ not json");
  });
});

describe("ob services update when the service manager can't be reached (GH-972 follow-up)", () => {
  it("waits instead of taking envd for out of date", async () => {
    const m = machine({ envd: true });
    process.env.FAKE_NO_BUS = "1";
    const r = await run("--plugin", m.plugin);
    expect(r.json.envd).toMatchObject({ outcome: "waited", waited: "no_service_manager" });
    expect(m.calls().filter((c) => c.includes("restart"))).toEqual([]);
  });
});

describe("ob services status and update --now (GH-972 follow-up)", () => {
  /**
   * A machine whose plugin marketplace is a real git clone, a claude that records `plugin marketplace update` and
   * moves the user-scope install to a newer plugin folder on `plugin update`, and a curl that prints $FAKE_STATUS
   * as the command center's /api/chat/status.
   */
  function world(o: { behind?: boolean; envd?: boolean; commandCenter?: boolean; ccBundle?: string; installedBundle?: string } = {}) {
    const m = machine({ envd: o.envd, commandCenter: o.commandCenter });
    const market = join(m.root, "marketplace");
    mkdirSync(market, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", ["-C", market, ...a], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    const head = git("rev-parse", "HEAD").slice(0, 12);
    mkdirSync(join(m.home, ".claude/plugins"), { recursive: true });
    writeFileSync(join(m.home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ "pixie-swe": { source: { source: "github", repo: "yiouli/pixie-swe" }, installLocation: market } }));
    const installed = o.behind ? "000000000000" : head;
    const state = join(m.root, "claude-state");
    mkdirSync(state, { recursive: true });
    // The newer plugin folder `plugin update` moves the install to: a copy of the plugin under the marketplace's head.
    const newer = join(m.home, ".claude/plugins/cache/pixie-swe/ob", head);
    if (o.behind) execFileSync("cp", ["-r", m.plugin, newer]);
    const entry = (path: string, version: string) => JSON.stringify([{ id: "ob@pixie-swe", scope: "user", version, installPath: path }]);
    writeFileSync(join(state, "list.json"), entry(m.plugin, installed));
    writeFileSync(join(state, "next.json"), entry(o.behind ? newer : m.plugin, head));
    const tools = join(m.root, "tools");
    exe(join(tools, "claude"), `#!/bin/sh
echo "claude $*" >> ${join(m.root, "calls.log")}
case "$*" in
  "plugin list --json") cat ${join(state, "list.json")} ;;
  "plugin marketplace update pixie-swe") : ;;
  "plugin update ob@pixie-swe --scope user") cp ${join(state, "next.json")} ${join(state, "list.json")} ;;
esac
`);
    exe(join(tools, "curl"), `#!/bin/sh\necho "curl $*" >> ${join(m.root, "calls.log")}\necho "$FAKE_STATUS"\n`);
    // The command center's bundle version in the plugin, and the one its install runs.
    const stamp = (dir: string, v: object) => { mkdirSync(join(dir, "command-center/dist"), { recursive: true }); writeFileSync(join(dir, "command-center/dist/build-info.json"), JSON.stringify(v)); };
    stamp(m.plugin, { version: o.ccBundle ?? "b1" });
    if (o.behind) stamp(newer, { version: o.ccBundle ?? "b1" });
    stamp(join(m.home, ".pixie-relay/install/current"), { version: `${o.installedBundle ?? "b1"}-abcd1234`, bundle: o.installedBundle ?? "b1" });
    process.env.FAKE_STATUS = JSON.stringify({ connected: true, activity: { open_turns: 0, last_turn_ended_at: null } });
    return { ...m, head, newer };
  }
  const status = async () => {
    const r = await ob("services", "status", "--plugin-id", "ob@pixie-swe", "--json");
    return { ...r, json: r.code === 0 ? JSON.parse(r.out) : null };
  };

  it("says ob is current when the plugin, envd and the command center all are", async () => {
    const m = world({ envd: true, commandCenter: true });
    await ob("services", "update", "--plugin", m.plugin);
    const r = await status();
    expect(r.json).toMatchObject({ outdated: false, auto: null, plugin: { outdated: false, installed: m.head, latest: m.head }, envd: { outdated: false }, command_center: { outdated: false } });
    expect(m.calls()).toContain("claude plugin marketplace update pixie-swe");
  });

  it("says ob is outdated when the plugin is behind its marketplace", async () => {
    world({ behind: true });
    expect((await status()).json).toMatchObject({ outdated: true, plugin: { outdated: true, installed: "000000000000" } });
  });

  it("says ob is outdated when envd's copy or the command center's build differs from the plugin's", async () => {
    world({ envd: true });
    expect((await status()).json).toMatchObject({ outdated: true, envd: { outdated: true } });
    world({ commandCenter: true, ccBundle: "b2", installedBundle: "b1" });
    expect((await status()).json).toMatchObject({ outdated: true, command_center: { outdated: true } });
  });

  it("leaves out what the machine hasn't set up", async () => {
    world();
    expect((await status()).json).toMatchObject({ outdated: false, envd: { outdated: false, absent: true }, command_center: { outdated: false, absent: true } });
  });

  it("update --now updates the plugin first, then the services from its new folder", async () => {
    const m = world({ behind: true, envd: true });
    const r = await run("--plugin-id", "ob@pixie-swe", "--now");
    expect(r.code).toBe(0);
    expect(r.json.plugin).toBe(m.newer);
    expect(r.json.plugin_update).toEqual({ outcome: "updated", from: "000000000000", to: m.head });
    expect(m.calls()).toContain("claude plugin update ob@pixie-swe --scope user");
    expect(r.json.envd).toMatchObject({ outcome: "updated" });
  });

  it("update --now runs the command center's update with auto-update off, once no turn of its own is open", async () => {
    const m = world({ commandCenter: true });
    writeFileSync(join(m.home, ".pixie-relay/config.yaml"), "updates:\n  auto: false\nweb:\n  port: 3999\n");
    process.env.FAKE_UPDATE = JSON.stringify({ ok: true, updated: true, from: "a", to: "b" });
    const r = await run("--plugin", m.plugin, "--now");
    expect(r.json.command_center).toEqual({ outcome: "updated", from: "a", to: "b" });
    expect(m.calls()).toContain(`${m.current} setup update --json`);
    expect(m.calls().some((c) => c.startsWith("curl") && c.includes("http://127.0.0.1:3999/api/chat/status"))).toBe(true);
  });

  it("update --now --force updates the command center while a turn of its own is open", async () => {
    const m = world({ commandCenter: true });
    process.env.FAKE_STATUS = JSON.stringify({ connected: true, activity: { open_turns: 2, last_turn_ended_at: null } });
    process.env.FAKE_UPDATE = JSON.stringify({ ok: true, updated: true, from: "a", to: "b" });
    const r = await run("--plugin", m.plugin, "--now", "--force");
    expect(r.json.command_center).toEqual({ outcome: "updated", from: "a", to: "b" });
    expect(m.calls()).toContain(`${m.current} setup update --json`);
  });

  it("update --now leaves the command center alone while a turn of its own is open", async () => {
    const m = world({ commandCenter: true });
    process.env.FAKE_STATUS = JSON.stringify({ connected: true, activity: { open_turns: 1, last_turn_ended_at: null } });
    const r = await run("--plugin", m.plugin, "--now");
    expect(r.json.command_center).toEqual({ outcome: "waited", waited: "busy" });
    expect(m.calls().some((c) => c.includes("setup update"))).toBe(false);
  });
});

describe("ob services update --if-auto (GH-972 follow-up)", () => {
  it("does nothing until auto-update is turned on, then updates", async () => {
    const m = machine({ envd: true });
    const off = await run("--plugin", m.plugin, "--if-auto");
    expect(off.json.envd).toEqual({ outcome: "waited", waited: "auto_off" });
    expect(m.calls().filter((c) => c.includes("restart"))).toEqual([]);
    mkdirSync(servicesDir(), { recursive: true });
    writeFileSync(join(servicesDir(), "auto.json"), JSON.stringify({ auto: true }));
    expect((await run("--plugin", m.plugin, "--if-auto")).json.envd).toMatchObject({ outcome: "updated" });
  });

  it("the timer's launcher passes it", async () => {
    const m = machine({ commandCenter: true });
    await ob("services", "install", "--plugin", m.plugin);
    expect(readFileSync(join(servicesDir(), "update.sh"), "utf8")).toContain("services update --plugin \"$plugin\" --json --if-auto");
  });
});
