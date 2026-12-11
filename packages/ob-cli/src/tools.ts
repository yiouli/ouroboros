/**
 * `ob tools ensure envd` (docs/ouroboros/implementation.md §13): copies envd, the environment tool the plugin
 * carries as bundles in its `bin`, out of the plugin and runs it as the user's service (`ensureEnvd`).
 * `ob` puts the tools bin first on PATH for every command it runs.
 *
 * Exit codes: 0 every tool is present or was installed, 3 a tool is not on the list (nothing is
 * installed), 4 an install failed.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pluginRoot } from "./mcpconfig.js";
import { backgroundPid, restartBackground, userSystemd, waitAnswering } from "./envd-background.js";

export { pluginRoot };

/** The tools `ob tools ensure` installs. */
export const INSTALLED_TOOLS = ["envd"];

/** `~/.ouroboros/tools`, or `OB_TOOLS_DIR` when set. */
export const toolsDir = (env = process.env) => env.OB_TOOLS_DIR ?? join(homedir(), ".ouroboros/tools");
export const toolsBin = (env = process.env) => join(toolsDir(env), "bin");

/** Puts the tools bin first on PATH, once, so every command ob runs finds what `ob tools ensure` installed. */
export function withToolsPath(env = process.env): void {
  const bin = toolsBin(env);
  const rest = (env.PATH ?? "").split(delimiter).filter((d) => d && d !== bin);
  env.PATH = [bin, ...rest].join(delimiter);
}

const run = (cmd: string, args: string[], cwd?: string): string =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 });
const runs = (cmd: string, args: string[], cwd?: string): string | undefined => { try { return run(cmd, args, cwd); } catch { return undefined; } };

/** The three envd bundles the plugin carries in its bin, as `packages/envd/scripts/bundle.mjs` writes them. */
const ENVD_FILES = ["envd", "pixie-env", "pixie-env-hook"];

export interface EnvdOptions {
  /** The folder holding the bundles: the plugin's bin by default. */
  bin?: string;
  platform?: NodeJS.Platform;
}

function envdPlaces(o: EnvdOptions) {
  const bin = o.bin ?? join(pluginRoot(), "bin");
  const platform = o.platform ?? process.platform;
  const version = run(process.execPath, [join(bin, "pixie-env"), "--version"]).trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) throw new Error(`the plugin's pixie-env printed no version (${JSON.stringify(version)})`);
  const home = homedir();
  const unit = platform === "darwin" ? join(home, "Library/LaunchAgents/com.pixie.envd.plist") : join(home, ".config/systemd/user/pixie-envd.service");
  return { bin, platform, version, copy: join(toolsDir(), "envd", envdCopyName(bin, version)), links: join(home, ".local/bin"), unit };
}

/**
 * The copy folder's name for a bundle folder: its version, then the first 8 hex of SHA-256 over the three
 * bundles, each as its name and bytes. A bundle rebuilt without a version bump is a new copy (GH-972).
 */
export function envdCopyName(bin: string, version: string): string {
  const h = createHash("sha256");
  for (const f of ENVD_FILES) { h.update(f); h.update("\0"); h.update(readFileSync(join(bin, f))); h.update("\0"); }
  return `${version}-${h.digest("hex").slice(0, 8)}`;
}

const linkTarget = (p: string) => { try { return readlinkSync(p); } catch { return undefined; } };
const uid = () => process.getuid?.() ?? 0;
/** Whether envd's service runs: launchd's job, systemd's user unit, or, with no user systemd, envd in the background. */
const serviceActive = (platform: NodeJS.Platform, unit: string) =>
  platform === "darwin" ? runs("launchctl", ["print", `gui/${uid()}/com.pixie.envd`]) !== undefined
  : userSystemd() ? runs("systemctl", ["--user", "is-active", "--quiet", "pixie-envd"]) !== undefined
  : backgroundPid(unit) !== undefined;
/** How long `ob tools ensure envd` waits for a background envd to answer on its socket. */
const BACKGROUND_WAIT_MS = 30_000;

/** Whether envd's service runs the plugin's bundled version: its copy, the links to it, the unit naming it, and the service up. */
export function envdCurrent(o: EnvdOptions = {}): boolean {
  const p = envdPlaces(o);
  if (!ENVD_FILES.every((f) => existsSync(join(p.copy, f)) && linkTarget(join(p.links, f)) === join(p.copy, f))) return false;
  let unit = "";
  try { unit = readFileSync(p.unit, "utf8"); } catch { return false; }
  return unit.includes(join(p.copy, "envd")) && serviceActive(p.platform, p.unit);
}

/**
 * `ob tools ensure envd`: copies the plugin's bundles to `~/.ouroboros/tools/envd/<version>-<hash>` (envdCopyName), so a plugin update
 * never pulls them from under the running service, links them into `~/.local/bin`, writes the user service with
 * `pixie-env install-service --envd <copy>/envd` and starts it. A service already running, an older copy's,
 * is restarted once; older copies stay. On Linux with no user systemd, it runs the unit's start line as a
 * background process instead (`envd-background.ts`) and waits for envd to answer on its socket.
 */
export function ensureEnvd(o: EnvdOptions = {}): void {
  const p = envdPlaces(o);
  if (!ENVD_FILES.every((f) => existsSync(join(p.copy, f)))) {
    mkdirSync(dirname(p.copy), { recursive: true });
    const tmp = mkdtempSync(`${p.copy}.tmp-`);
    for (const f of ENVD_FILES) { copyFileSync(join(p.bin, f), join(tmp, f)); chmodSync(join(tmp, f), 0o755); }
    rmSync(p.copy, { recursive: true, force: true });
    renameSync(tmp, p.copy);
  }
  mkdirSync(p.links, { recursive: true });
  for (const f of ENVD_FILES) {
    const link = join(p.links, f);
    if (linkTarget(link) === join(p.copy, f)) continue;
    const tmp = `${link}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    symlinkSync(join(p.copy, f), tmp);
    renameSync(tmp, link);
  }
  const wasActive = serviceActive(p.platform, p.unit);
  run(process.execPath, [join(p.copy, "pixie-env"), "install-service", "--envd", join(p.copy, "envd")], p.copy);
  if (p.platform === "darwin") {
    if (wasActive) runs("launchctl", ["bootout", `gui/${uid()}/com.pixie.envd`]);
    run("launchctl", ["bootstrap", `gui/${uid()}`, p.unit]);
    return;
  }
  if (!userSystemd()) {
    // A container or WSL without systemd: run the unit's start line in the background, replacing an older one.
    const state = restartBackground(p.unit);
    if (!waitAnswering(state, BACKGROUND_WAIT_MS)) throw new Error(`envd started in the background but does not answer on ${join(state, "envd.sock")} after ${BACKGROUND_WAIT_MS / 1000} s; see ${join(state, "envd.stderr.log")}`);
    return;
  }
  run("systemctl", ["--user", "daemon-reload"]);
  if (wasActive) run("systemctl", ["--user", "restart", "pixie-envd"]);
  else run("systemctl", ["--user", "enable", "--now", "pixie-envd"]);
}


export interface ToolDeps {
  present: (tool: string) => boolean;
  /** Installs the tool, throwing with the reason when it can't. */
  install: (tool: string) => void;
}

/** Whether a listed tool is ready, looking in the tools bin first. */
function present(tool: string): boolean {
  withToolsPath();
  switch (tool) {
    case "envd": try { return envdCurrent(); } catch { return false; }
    default: return false;
  }
}

function install(tool: string): void {
  switch (tool) {
    case "envd": ensureEnvd(); return;
  }
}

export interface EnsureResult { code: 0 | 3 | 4; lines: string[] }

/** `ob tools ensure`: one line per tool, `<tool>: present`, `installed` or `install failed: <why>`. */
export function ensureTools(tools: string[], deps: Partial<ToolDeps> = {}): EnsureResult {
  const unknown = tools.filter((t) => !INSTALLED_TOOLS.includes(t));
  if (unknown.length) return { code: 3, lines: unknown.map((t) => `${t}: not on ob's list (${INSTALLED_TOOLS.join(", ")})`) };
  const has = deps.present ?? present;
  const add = deps.install ?? install;
  const lines: string[] = [];
  let failed = false;
  for (const t of tools) {
    if (has(t)) { lines.push(`${t}: present`); continue; }
    let why: string | undefined;
    try { add(t); } catch (e) { why = ((e as { stderr?: string }).stderr?.trim() || (e as Error).message).split("\n").at(-1); }
    if (!why && !has(t)) why = "the install ran but the tool is still missing";
    if (why) { failed = true; lines.push(`${t}: install failed: ${why}`); } else lines.push(`${t}: installed`);
  }
  return { code: failed ? 4 : 0, lines };
}
