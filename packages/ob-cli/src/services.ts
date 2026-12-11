/**
 * `ob services update` (GH-972, docs/ouroboros/work/gh-972-service-updater/design.md): one run of the updater that
 * keeps the machine's envd and command center on the builds the installed ob plugin carries. It updates only what
 * the machine has set up, never restarts envd while an environment is changing, and leaves the command center's own
 * update rules (`setup update --auto`) to decide when its service may restart.
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { ensureEnvd, envdCopyName, envdCurrent } from "./tools.js";

/** Where the command center's settings file is: `$PIXIE_RELAY_CONFIG`, or `<state dir>/config.yaml`, as `command-center/relay/src/config.ts` finds it. */
export function commandCenterPaths(env: NodeJS.ProcessEnv = process.env): { stateDir: string; config: string } {
  const stateDir = env.PIXIE_RELAY_STATE_DIR?.trim() || join(env.HOME ?? homedir(), ".pixie-relay");
  return { stateDir, config: env.PIXIE_RELAY_CONFIG?.trim() || join(stateDir, "config.yaml") };
}

/** The phases of an environment that is changing: a restart of envd would cut its work off. */
export const CHANGING_PHASES = ["requested", "provisioning", "syncing", "building", "starting", "seeding", "waking", "destroying"];
const ANSWER_WAIT_MS = 30_000;

export type Outcome = "updated" | "current" | "waited" | "absent" | "failed";
export interface ServiceResult { outcome: Outcome; waited?: string; from?: string | null; to?: string | null; message?: string }
export interface UpdateRun { at: string; plugin: string | null; plugin_update?: ServiceResult; envd: ServiceResult; command_center: ServiceResult }

export interface UpdateOptions {
  /** The plugin folder to update from; otherwise the user-scope install of `pluginId`, from `claude plugin list --json`. */
  plugin?: string;
  /** `<plugin>@<marketplace>`, such as `ob@pixie-swe`. */
  pluginId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** How long to wait for envd to answer after its restart. */
  answerWaitMs?: number;
  /**
   * Update once now, whatever the automatic-update settings say (GH-972 follow-up): the plugin first, when
   * `pluginId` names it, then envd, then the command center's operator update once no turn of its own is open.
   */
  now?: boolean;
  /** Do nothing unless the engineer turned automatic updates on (`ob services auto on`): what the timer and the hook pass. */
  ifAuto?: boolean;
  /** With `now`, update the command center even while its turns are open: its restart ends the sessions it runs. */
  force?: boolean;
}

const home = (env: NodeJS.ProcessEnv) => env.HOME ?? homedir();
/** Where the updater keeps its lock, record and log: `$OB_SERVICES_DIR`, else `~/.ouroboros/services`. */
export const servicesDir = (env: NodeJS.ProcessEnv = process.env): string => env.OB_SERVICES_DIR ?? join(home(env), ".ouroboros", "services");

const sh = (cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, timeout: timeoutMs });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") || (r.error?.message ?? "") };
};
const lastJson = (out: string): Record<string, unknown> | null => {
  const line = out.trim().split("\n").filter(Boolean).pop();
  if (!line) return null;
  try { const v = JSON.parse(line) as unknown; return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
};
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The user-scope install folder of `pluginId`, as `claude plugin list --json` gives it, or null. */
export function installedPlugin(pluginId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const r = sh("claude", ["plugin", "list", "--json"], env, 60_000);
  if (r.code !== 0) return null;
  try {
    const list = JSON.parse(r.stdout) as { id?: string; scope?: string; installPath?: string }[];
    const hit = list.find((p) => p.id === pluginId && p.scope === "user" && typeof p.installPath === "string");
    return hit?.installPath && existsSync(hit.installPath) ? hit.installPath : null;
  } catch {
    return null;
  }
}

/** `<plugin>@<marketplace>` for a plugin folder in Claude Code's cache, `.../cache/<marketplace>/<plugin>/<version>`. */
export function pluginIdOf(pluginFolder: string): string | null {
  const parts = pluginFolder.split("/").filter(Boolean);
  const i = parts.lastIndexOf("cache");
  return i >= 0 && parts.length >= i + 4 ? `${parts[i + 2]}@${parts[i + 1]}` : null;
}

const envdUnit = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  platform === "darwin" ? join(home(env), "Library/LaunchAgents/com.pixie.envd.plist") : join(home(env), ".config/systemd/user/pixie-envd.service");

/** The changing environments envd reports, through the plugin's own `pixie-env`, or null when envd doesn't answer. */
function changingEnvs(pixieEnv: string, env: NodeJS.ProcessEnv): string[] | null {
  const r = sh(process.execPath, [pixieEnv, "ls", "--json"], env, 30_000);
  if (r.code !== 0) return null;
  try {
    const list = JSON.parse(r.stdout.trim().split("\n").pop() ?? "[]") as { slug?: string; phase?: string }[];
    return list.filter((e) => CHANGING_PHASES.includes(String(e.phase))).map((e) => `${e.slug ?? "?"} (${e.phase})`);
  } catch {
    return null;
  }
}

function updateEnvd(plugin: string, o: Required<Pick<UpdateOptions, "platform" | "answerWaitMs">> & { env: NodeJS.ProcessEnv }): ServiceResult {
  if (!existsSync(envdUnit(o.env, o.platform))) return { outcome: "absent" };
  const bin = join(plugin, "bin");
  if (!existsSync(join(bin, "envd")) || !existsSync(join(bin, "pixie-env"))) return { outcome: "absent", message: `${plugin} carries no envd` };
  let from: string | null = null;
  try { from = basename(dirname(readlinkSync(join(home(o.env), ".local/bin/envd")))); } catch { /* not linked yet */ }
  // Without the user's service manager (no XDG_RUNTIME_DIR, say) envd's state can't be read: wait, never take it for out of date.
  if (o.platform !== "darwin" && sh("systemctl", ["--user", "show-environment"], o.env, 30_000).code !== 0) return { outcome: "waited", waited: "no_service_manager", from };
  try {
    if (envdCurrent({ bin, platform: o.platform })) return { outcome: "current", from, to: from };
    const version = sh(process.execPath, [join(bin, "pixie-env"), "--version"], o.env, 30_000).stdout.trim();
    const to = envdCopyName(bin, version);
    const busy = changingEnvs(join(bin, "pixie-env"), o.env);
    if (busy && busy.length) return { outcome: "waited", waited: "busy", from, to, message: `environments changing: ${busy.join(", ")}` };
    ensureEnvd({ bin, platform: o.platform });
    const end = Date.now() + o.answerWaitMs;
    for (;;) {
      if (changingEnvs(join(bin, "pixie-env"), o.env) !== null) return { outcome: "updated", from, to };
      if (Date.now() >= end) return { outcome: "failed", from, to, message: `envd was restarted on ${to} but does not answer after ${o.answerWaitMs / 1000} s` };
      sleep(500);
    }
  } catch (err) {
    return { outcome: "failed", from, message: (err as Error).message.trim().slice(0, 400) };
  }
}

/** The port the command center's web app listens on: `web.port` in its settings file, or 3400. */
export function commandCenterPort(env: NodeJS.ProcessEnv = process.env): number {
  try {
    const p = (parseDocument(readFileSync(commandCenterPaths(env).config, "utf8")).toJS() as { web?: { port?: unknown } } | null)?.web?.port;
    if (typeof p === "number") return p;
  } catch { /* the default port */ }
  return 3400;
}

/** Whether a turn of a session the command center runs is open, from its /api/chat/status; null when it doesn't answer. */
function commandCenterBusy(env: NodeJS.ProcessEnv): boolean | null {
  const r = sh("curl", ["-s", "-m", "5", `http://127.0.0.1:${commandCenterPort(env)}/api/chat/status`], env, 15_000);
  const status = lastJson(r.stdout) as { activity?: { open_turns?: number } } | null;
  if (r.code !== 0 || !status) return null;
  // The runner counts only its own processes, so a session started elsewhere never holds the update.
  return !status.activity || (status.activity.open_turns ?? 0) > 0;
}

function updateCommandCenter(plugin: string, env: NodeJS.ProcessEnv, now = false, force = false): ServiceResult {
  const { stateDir, config } = commandCenterPaths(env);
  if (!existsSync(config)) return { outcome: "absent" };
  const offered = join(plugin, "command-center", "relay", "dist", "bin", "command-center.js");
  if (!existsSync(offered)) return { outcome: "absent", message: `${plugin} carries no command center` };
  // A run inside a session the command center runs would end with the service it restarts.
  if (env.CC_SESSION_TOKEN) return { outcome: "waited", waited: "inside_service" };
  const stateArgs = env.PIXIE_RELAY_STATE_DIR?.trim() ? ["--state-dir", stateDir] : [];
  const offer = sh(process.execPath, [offered, "setup", "offer", "--from", plugin, "--json", ...stateArgs], env, 300_000);
  const o = lastJson(offer.stdout);
  if (offer.code !== 0 || !o || o.ok === false) {
    const msg = String(o?.message ?? offer.stderr ?? "").trim();
    // Another update holds the install folder: the next run offers again.
    if (o?.error === "update_running") return { outcome: "waited", waited: "update_running", message: msg };
    return { outcome: "failed", message: `setup offer failed: ${msg}`.slice(0, 400) };
  }
  const current = join(stateDir, "install", "current", "command-center", "relay", "dist", "bin", "command-center.js");
  if (now && !force) {
    const busy = commandCenterBusy(env);
    if (busy === null) return { outcome: "waited", waited: "stopped" };
    if (busy) return { outcome: "waited", waited: "busy" };
  }
  const up = sh(process.execPath, [current, "setup", "update", ...(now ? [] : ["--auto"]), "--json", ...stateArgs], env, 900_000);
  const u = lastJson(up.stdout);
  if (!u || up.code !== 0 || u.ok === false) return { outcome: "failed", message: String(u?.message ?? up.stderr ?? "setup update printed nothing").trim().slice(0, 400) };
  if (u.updated === true) return { outcome: "updated", from: (u.from as string) ?? null, to: (u.to as string) ?? null };
  if (u.waited === "current" || u.state === "current") return { outcome: "current" };
  return { outcome: "waited", waited: String(u.waited ?? "unknown") };
}

/** Takes the updater's lock, a file holding this process's pid; null when a live process holds it. */
function takeLock(dir: string): (() => void) | null {
  const file = join(dir, ".lock");
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch {
      let pid = 0;
      try { pid = Number(readFileSync(file, "utf8").trim()); } catch { continue; /* gone meanwhile: take it */ }
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; }
      if (alive) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/** One run: envd, then the command center, recorded in `<services dir>/update.json` and appended to `update.log`. */
export function servicesUpdate(o: UpdateOptions = {}): UpdateRun {
  const env = o.env ?? process.env;
  const dir = servicesDir(env);
  mkdirSync(dir, { recursive: true });
  const at = () => new Date().toISOString();
  const unlock = takeLock(dir);
  if (!unlock) {
    const waited: ServiceResult = { outcome: "waited", waited: "running" };
    return { at: at(), plugin: null, envd: waited, command_center: waited };
  }
  try {
    if (o.ifAuto && readAuto(env) !== true) {
      const off: ServiceResult = { outcome: "waited", waited: "auto_off" };
      return { at: at(), plugin: o.plugin ?? null, envd: off, command_center: off };
    }
    const plugin_update = o.now && o.pluginId && !o.plugin ? pluginUpdate(o.pluginId, env) : undefined;
    const plugin = o.plugin ?? (o.pluginId ? installedPlugin(o.pluginId, env) : null);
    let run: UpdateRun;
    if (!plugin || !existsSync(plugin)) {
      const none: ServiceResult = { outcome: "waited", waited: "no_plugin", message: o.pluginId ? `no user-scope install of ${o.pluginId}` : "no plugin folder given" };
      run = { at: at(), plugin: null, envd: none, command_center: none };
    } else {
      const envd = updateEnvd(plugin, { env, platform: o.platform ?? process.platform, answerWaitMs: o.answerWaitMs ?? ANSWER_WAIT_MS });
      const command_center = updateCommandCenter(plugin, env, o.now, o.force);
      run = { at: at(), plugin, ...(plugin_update ? { plugin_update } : {}), envd, command_center };
    }
    const tmp = join(dir, `update.json.${process.pid}`);
    writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n");
    renameSync(tmp, join(dir, "update.json"));
    appendFileSync(join(dir, "update.log"), JSON.stringify(run) + "\n");
    return run;
  } finally {
    unlock();
  }
}

/** One line per service, for a person. */
export function describeRun(r: UpdateRun): string[] {
  const line = (name: string, s: ServiceResult) => {
    const move = s.from || s.to ? ` (${s.from ?? "none"} -> ${s.to ?? "?"})` : "";
    const why = s.waited ? `: ${s.waited}` : "";
    return `${name}: ${s.outcome}${why}${move}${s.message ? `; ${s.message}` : ""}`;
  };
  return [line("envd", r.envd), line("command center", r.command_center)];
}

/** The updater's units: a oneshot service and its timer on Linux, an agent on macOS. */
export const SERVICES_UNITS = { service: "ob-services-update.service", timer: "ob-services-update.timer", label: "com.pixie.ob.services-update" };
/** The command center's own updater before GH-972, which `ob services install` removes. */
const LEGACY_UNITS = { service: "pixie-relay-update.service", timer: "pixie-relay-update.timer", label: "com.pixie.relay.update" };
/** Settings the updater's runs must see as the session that installed it saw them. */
const PASSTHROUGH = ["PIXIE_RELAY_STATE_DIR", "PIXIE_RELAY_CONFIG", "PIXIE_ENV_HOME", "OB_TOOLS_DIR", "OB_SERVICES_DIR"];

const unitPaths = (env: NodeJS.ProcessEnv) => {
  const systemd = join(home(env), ".config/systemd/user");
  const agents = join(home(env), "Library/LaunchAgents");
  return {
    service: join(systemd, SERVICES_UNITS.service), timer: join(systemd, SERVICES_UNITS.timer), plist: join(agents, `${SERVICES_UNITS.label}.plist`),
    legacyService: join(systemd, LEGACY_UNITS.service), legacyTimer: join(systemd, LEGACY_UNITS.timer), legacyPlist: join(agents, `${LEGACY_UNITS.label}.plist`),
  };
};

/** Whether the updater's timer (Linux) or agent (macOS) file is there. */
export function servicesInstalled(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const p = unitPaths(env);
  return platform === "darwin" ? existsSync(p.plist) : existsSync(p.timer);
}

/** Whether the machine has envd's user service or the command center's settings: the only machines the updater serves. */
export function servicesSetUp(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return existsSync(envdUnit(env, platform)) || existsSync(commandCenterPaths(env).config);
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const d of (env.PATH ?? "").split(":")) {
    if (!d) continue;
    const f = join(d, name);
    try { if (statSync(f).isFile()) { accessSync(f, constants.X_OK); return f; } } catch { /* not here */ }
  }
  return null;
}

const shq = (x: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`);
const unitq = (x: string) => {
  const e = x.replace(/\$/g, "$$$$").replace(/%/g, "%%");
  return /^[A-Za-z0-9_./:@+=,-]+$/.test(e) ? e : `"${e.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};
const xml = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The launcher the timer runs: it finds the plugin's current install, so the timer outlives plugin versions. */
function launcherScript(node: string, pluginId: string): string {
  const pick = 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{const p=JSON.parse(s).find((p)=>p.id===process.argv[1]&&p.scope==="user");if(p&&p.installPath)console.log(p.installPath)}catch{}})';
  return [
    "#!/bin/sh",
    "# Written by `ob services install` (GH-972): one run of ob's service updater, from the plugin's current install.",
    `node=${shq(node)}`,
    `plugin=$(claude plugin list --json 2>/dev/null | "$node" -e ${shq(pick)} ${shq(pluginId)})`,
    `if [ -z "$plugin" ] || [ ! -f "$plugin/bin/ob" ]; then echo '{"plugin":null,"waited":"no_plugin","id":${JSON.stringify(pluginId).replace(/'/g, "")}}'; exit 0; fi`,
    'exec "$node" "$plugin/bin/ob" services update --plugin "$plugin" --json --if-auto',
    "",
  ].join("\n");
}

function writeIfChanged(file: string, content: string, mode = 0o644): boolean {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode });
  return true;
}

export interface InstallResult { installed: boolean; changed: boolean; launcher: string; units: string[]; legacy_removed: boolean; message?: string }

/**
 * `ob services install`: writes the launcher and the timer (Linux) or agent (macOS) that run `ob services update`
 * every 30 minutes, starts it, and removes the command center's own updater from before GH-972. Changes nothing
 * when the files are already as written.
 */
export function servicesInstall(o: { pluginId: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): InstallResult {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const dir = servicesDir(env);
  const p = unitPaths(env);
  const node = process.execPath;
  const claude = onPath("claude", env);
  const path = [...new Set([dirname(node), ...(claude ? [dirname(claude)] : []), "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  const vars: Record<string, string> = { PATH: path };
  for (const k of PASSTHROUGH) if (env[k]) vars[k] = env[k]!;
  const launcher = join(dir, "update.sh");
  const log = join(dir, "timer.log");
  let changed = writeIfChanged(launcher, launcherScript(node, o.pluginId), 0o755);
  const run = (cmd: string, args: string[]) => sh(cmd, args, env, 60_000);
  let legacy = false;
  if (platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    if (existsSync(p.legacyPlist)) { run("launchctl", ["bootout", `${domain}/${LEGACY_UNITS.label}`]); rmSync(p.legacyPlist, { force: true }); legacy = true; }
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by \`ob services install\` (GH-972). Rerun it instead of editing this file. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICES_UNITS.label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xml(launcher)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(vars).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>StartInterval</key><integer>1800</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
    const plistChanged = writeIfChanged(p.plist, plist);
    changed = plistChanged || changed;
    const loaded = run("launchctl", ["print", `${domain}/${SERVICES_UNITS.label}`]).code === 0;
    if (loaded && plistChanged) run("launchctl", ["bootout", `${domain}/${SERVICES_UNITS.label}`]);
    if (!loaded || plistChanged) {
      const r = run("launchctl", ["bootstrap", domain, p.plist]);
      if (r.code !== 0) return { installed: false, changed, launcher, units: [p.plist], legacy_removed: legacy, message: `launchctl bootstrap failed: ${r.stderr.trim().slice(0, 200)}` };
    }
    return { installed: true, changed, launcher, units: [p.plist], legacy_removed: legacy };
  }
  if (existsSync(p.legacyTimer) || existsSync(p.legacyService)) {
    // Stopping the old timer never stops its service, so an update it is running finishes.
    run("systemctl", ["--user", "disable", "--now", LEGACY_UNITS.timer]);
    rmSync(p.legacyTimer, { force: true });
    rmSync(p.legacyService, { force: true });
    legacy = true;
  }
  const service = [
    "# Written by `ob services install` (GH-972). Rerun it instead of editing this file.",
    "[Unit]",
    "Description=ob's service updater: envd and the command center on the ob plugin's build",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=/bin/sh ${unitq(launcher)}`,
    ...Object.entries(vars).map(([k, v]) => `Environment=${unitq(`${k}=${v}`)}`),
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
  ].join("\n");
  const timer = [
    "# Written by `ob services install` (GH-972). Rerun it instead of editing this file.",
    "[Unit]",
    "Description=Run ob's service updater every 30 minutes",
    "",
    "[Timer]",
    "OnActiveSec=10min",
    "OnUnitActiveSec=30min",
    "RandomizedDelaySec=5min",
    `Unit=${SERVICES_UNITS.service}`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
  const serviceChanged = writeIfChanged(p.service, service);
  const timerChanged = writeIfChanged(p.timer, timer);
  const unitsChanged = serviceChanged || timerChanged;
  changed = unitsChanged || changed;
  if (unitsChanged || legacy) run("systemctl", ["--user", "daemon-reload"]);
  const r = run("systemctl", ["--user", "enable", "--now", SERVICES_UNITS.timer]);
  if (r.code !== 0) return { installed: false, changed, launcher, units: [p.service, p.timer], legacy_removed: legacy, message: `systemctl enable failed: ${r.stderr.trim().slice(0, 200)}` };
  return { installed: true, changed, launcher, units: [p.service, p.timer], legacy_removed: legacy };
}

/**
 * `ob services start`: asks the service manager to start one run of the updater's own unit, the one its timer runs
 * (Linux), or its agent (macOS), and returns without waiting. The run never belongs to the caller, so a caller inside
 * a service the update restarts, such as a session the command center started, doesn't end it. A start while a run
 * is going joins that run.
 *
 * With `now` (`ob services start --now [--force]`), it starts `ob services update --now [--force]` instead, with the
 * `ob` given, as a transient unit of its own: the update the owner asked for, run outside the caller and without its
 * session token, whatever the automatic-update settings say. Linux only.
 */
export function servicesStart(o: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; run?: typeof sh; now?: { ob: string; pluginId: string; force: boolean } } = {}): { started: boolean; unit?: string; message?: string } {
  const env = o.env ?? process.env;
  const run = o.run ?? sh;
  if (o.now) {
    if ((o.platform ?? process.platform) === "darwin") return { started: false, message: "an update started from here isn't supported on macOS yet: type `! ob services update --now` in Claude Code" };
    const unit = `ob-services-update-now-${Date.now()}`;
    const setenv = ["PATH", ...PASSTHROUGH].filter((k) => env[k]).map((k) => `--setenv=${k}=${env[k]}`);
    const update = [o.now.ob, "services", "update", "--plugin-id", o.now.pluginId, "--now", ...(o.now.force ? ["--force"] : []), "--json"];
    const r = run("systemd-run", ["--user", "--no-block", "--collect", `--unit=${unit}`, ...setenv, process.execPath, ...update], env, 30_000);
    return r.code === 0 ? { started: true, unit } : { started: false, message: r.stderr.trim().slice(0, 300) };
  }
  const r = (o.platform ?? process.platform) === "darwin"
    ? run("launchctl", ["kickstart", `gui/${process.getuid?.() ?? 0}/${SERVICES_UNITS.label}`], env, 30_000)
    : run("systemctl", ["--user", "start", "--no-block", SERVICES_UNITS.service], env, 30_000);
  return r.code === 0 ? { started: true } : { started: false, message: r.stderr.trim().slice(0, 300) };
}

/**
 * The session start hook (`ob hook services`): on a machine with envd or the command center set up, and in a
 * session whose plugin is Claude Code's install of it (never a checkout loaded with --plugin-dir, whose builds are
 * not the user's), starts `ob services start` in the background, installing the timer first when it is missing.
 */
export function servicesHook(env: NodeJS.ProcessEnv = process.env, start: typeof spawn = spawn): { code: 0 } {
  const root = env.CLAUDE_PLUGIN_ROOT?.trim();
  if (!root || !pluginIdOf(root) || !existsSync(join(root, "bin", "ob"))) return { code: 0 };
  if (!servicesSetUp(env) || readAuto(env) !== true) return { code: 0 };
  try {
    const dir = servicesDir(env);
    mkdirSync(dir, { recursive: true });
    const log = openSync(join(dir, "hook.log"), "a");
    const install = servicesInstalled(env) ? [] : ["--install"];
    const child = start(process.execPath, [join(root, "bin", "ob"), "services", "start", "--plugin", root, "--json", ...install], { detached: true, stdio: ["ignore", log, log], env });
    child.unref();
  } catch {
    /* a start that fails waits for the timer or the next session start */
  }
  return { code: 0 };
}

/**
 * Turns Claude Code's auto-update for the plugin's marketplace on or off (GH-972; on is what `ob services auto on` asks), which
 * Claude Code leaves off for third-party marketplaces, through the route its docs give: `autoUpdate` on the
 * marketplace's `extraKnownMarketplaces` entry in the user's `~/.claude/settings.json`, with the source Claude Code
 * records for it in `known_marketplaces.json` (read, never written). Every other setting is kept.
 */
export function autoUpdatePlugin(marketplace: string, env: NodeJS.ProcessEnv = process.env, on = true): { marketplace: string; changed: boolean } {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home(env), ".claude");
  let source: unknown;
  try {
    source = (JSON.parse(readFileSync(join(claudeDir, "plugins", "known_marketplaces.json"), "utf8")) as Record<string, { source?: unknown }>)[marketplace]?.source;
  } catch { /* no record */ }
  if (!source || typeof source !== "object") throw new Error(`Claude Code has no marketplace named ${marketplace} (${join(claudeDir, "plugins", "known_marketplaces.json")})`);
  const file = join(claudeDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} holds no settings object`);
    settings = parsed as Record<string, unknown>;
  }
  const extra = (settings.extraKnownMarketplaces && typeof settings.extraKnownMarketplaces === "object" ? settings.extraKnownMarketplaces : {}) as Record<string, Record<string, unknown>>;
  if (extra[marketplace]?.autoUpdate === on) return { marketplace, changed: false };
  settings.extraKnownMarketplaces = { ...extra, [marketplace]: { source, ...(extra[marketplace] ?? {}), autoUpdate: on } };
  mkdirSync(claudeDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  renameSync(tmp, file);
  return { marketplace, changed: true };
}

const autoFile = (env: NodeJS.ProcessEnv) => join(servicesDir(env), "auto.json");

/** The engineer's choice about automatic updates: true, false, or null when they never chose. */
export function readAuto(env: NodeJS.ProcessEnv = process.env): boolean | null {
  try {
    const v = (JSON.parse(readFileSync(autoFile(env), "utf8")) as { auto?: unknown }).auto;
    return typeof v === "boolean" ? v : null;
  } catch {
    return null;
  }
}

/** Removes the updater's timer (Linux) or agent (macOS). */
export function servicesUninstall(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { removed: boolean } {
  const p = unitPaths(env);
  if (platform === "darwin") {
    if (!existsSync(p.plist)) return { removed: false };
    sh("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${SERVICES_UNITS.label}`], env, 60_000);
    rmSync(p.plist, { force: true });
    return { removed: true };
  }
  if (!existsSync(p.timer) && !existsSync(p.service)) return { removed: false };
  sh("systemctl", ["--user", "disable", "--now", SERVICES_UNITS.timer], env, 60_000);
  rmSync(p.timer, { force: true });
  rmSync(p.service, { force: true });
  sh("systemctl", ["--user", "daemon-reload"], env, 60_000);
  return { removed: true };
}

/** Sets the command center's `updates.auto`, keeping the rest of its settings file as written: "on", "off", or "absent" with no command center. */
function commandCenterAuto(on: boolean, env: NodeJS.ProcessEnv): "on" | "off" | "absent" {
  const { config } = commandCenterPaths(env);
  if (!existsSync(config)) return "absent";
  const text = readFileSync(config, "utf8");
  const doc = parseDocument(text);
  if (doc.getIn(["updates", "auto"]) !== on) {
    doc.setIn(["updates", "auto"], on);
    const tmp = `${config}.${process.pid}.tmp`;
    writeFileSync(tmp, doc.toString({ flowCollectionPadding: false }));
    renameSync(tmp, config);
  }
  return on ? "on" : "off";
}

/**
 * `ob services auto on|off` (GH-972 follow-up): everything ob updates by itself, on or off at once: Claude Code's
 * auto-update for the plugin's marketplace, ob's updater timer, and the command center's `updates.auto`. The choice
 * is kept in `<services dir>/auto.json`, so the session start hook never brings the timer back after an off.
 */
export function servicesAuto(on: boolean, o: { pluginId: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }) {
  const env = o.env ?? process.env;
  const marketplace = o.pluginId.split("@")[1] ?? "";
  // First, since it can refuse: an unknown marketplace or unreadable settings change nothing else.
  autoUpdatePlugin(marketplace, env, on);
  const updater = on ? servicesInstall({ pluginId: o.pluginId, env, ...(o.platform ? { platform: o.platform } : {}) }) : servicesUninstall(env, o.platform);
  const command_center = commandCenterAuto(on, env);
  mkdirSync(servicesDir(env), { recursive: true });
  writeFileSync(autoFile(env), JSON.stringify({ auto: on, at: new Date().toISOString() }) + "\n");
  return { auto: on, marketplace, updater, command_center };
}

/** The user-scope install of `pluginId`: its folder and version, from `claude plugin list --json`. */
function installedEntry(pluginId: string, env: NodeJS.ProcessEnv): { path: string; version: string } | null {
  const r = sh("claude", ["plugin", "list", "--json"], env, 60_000);
  if (r.code !== 0) return null;
  try {
    const hit = (JSON.parse(r.stdout) as { id?: string; scope?: string; installPath?: string; version?: string }[]).find((p) => p.id === pluginId && p.scope === "user");
    return hit?.installPath ? { path: hit.installPath, version: String(hit.version ?? "") } : null;
  } catch {
    return null;
  }
}

/** Fetches the plugin's marketplace, then updates its user-scope install. */
function pluginUpdate(pluginId: string, env: NodeJS.ProcessEnv): ServiceResult {
  const marketplace = pluginId.split("@")[1] ?? "";
  const before = installedEntry(pluginId, env);
  const m = sh("claude", ["plugin", "marketplace", "update", marketplace], env, 300_000);
  if (m.code !== 0) return { outcome: "failed", from: before?.version ?? null, message: `claude plugin marketplace update failed: ${m.stderr.trim().slice(0, 300)}` };
  const u = sh("claude", ["plugin", "update", pluginId, "--scope", "user"], env, 300_000);
  if (u.code !== 0) return { outcome: "failed", from: before?.version ?? null, message: `claude plugin update failed: ${u.stderr.trim().slice(0, 300)}` };
  const after = installedEntry(pluginId, env);
  return { outcome: before?.version === after?.version ? "current" : "updated", from: before?.version ?? null, to: after?.version ?? null };
}

export interface ServicesStatus {
  outdated: boolean;
  auto: boolean | null;
  plugin: { outdated: boolean; installed: string | null; latest: string | null };
  envd: { outdated: boolean; absent?: true };
  command_center: { outdated: boolean; absent?: true };
}

/**
 * `ob services status` (GH-972 follow-up): whether ob is out of date on this machine: the plugin behind its
 * marketplace's newest commit (fetched first), envd's copy unlike the plugin's bundles, or the command center's
 * installed build unlike the plugin's bundle. Only what the machine has set up counts.
 */
export function servicesStatus(o: { pluginId: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): ServicesStatus {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const marketplace = o.pluginId.split("@")[1] ?? "";
  sh("claude", ["plugin", "marketplace", "update", marketplace], env, 300_000);
  const entry = installedEntry(o.pluginId, env);
  let latest: string | null = null;
  try {
    const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home(env), ".claude");
    const loc = (JSON.parse(readFileSync(join(claudeDir, "plugins", "known_marketplaces.json"), "utf8")) as Record<string, { installLocation?: string }>)[marketplace]?.installLocation;
    if (loc) { const r = sh("git", ["-C", loc, "rev-parse", "HEAD"], env, 30_000); if (r.code === 0) latest = r.stdout.trim().slice(0, 12); }
  } catch { /* unknown */ }
  const plugin = { outdated: !!entry && !!latest && entry.version !== latest, installed: entry?.version ?? null, latest };
  const bin = entry ? join(entry.path, "bin") : null;
  const envd = !existsSync(envdUnit(env, platform)) ? { outdated: false, absent: true as const }
    : { outdated: !!bin && existsSync(join(bin, "envd")) && !envdCurrent({ bin, platform }) };
  let command_center: ServicesStatus["command_center"] = { outdated: false, absent: true };
  const { stateDir, config } = commandCenterPaths(env);
  if (existsSync(config)) {
    const stamp = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")) as { version?: string; bundle?: string }; } catch { return null; } };
    const offered = entry ? stamp(join(entry.path, "command-center", "dist", "build-info.json"))?.version ?? null : null;
    const installed = stamp(join(stateDir, "install", "current", "command-center", "dist", "build-info.json"));
    command_center = { outdated: !!offered && (installed?.bundle ?? installed?.version ?? null) !== offered };
  }
  return { outdated: plugin.outdated || envd.outdated || command_center.outdated, auto: readAuto(env), plugin, envd, command_center };
}
