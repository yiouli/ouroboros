import { existsSync, readFileSync, realpathSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isMap, parse, parseDocument, YAMLSeq } from "yaml";

export const PERMISSION_MODES = ["default", "acceptEdits", "auto", "dontAsk", "plan"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** The app name when no machine is known, such as the manual setup's manifest: "Ouroboros". */
export const DEFAULT_APP_NAME = "Ouroboros";
/** Slack's limit on an app's display name. */
export const MAX_APP_NAME = 35;
/** The app name when the settings set none: "Ouroboros <machine>", the machine shortened so the name fits. */
export function defaultAppName(machine: string): string {
  return `${DEFAULT_APP_NAME} ${machine.slice(0, MAX_APP_NAME - DEFAULT_APP_NAME.length - 1)}`;
}
export const DEFAULT_WEB_PORT = 3400;

/** The state dir when nothing overrides it. */
export const DEFAULT_STATE_DIR = join(homedir(), ".pixie-relay");

/** The state dir: `PIXIE_RELAY_STATE_DIR` if set (for example, a test's own), else `~/.pixie-relay`. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIXIE_RELAY_STATE_DIR ? expandHome(env.PIXIE_RELAY_STATE_DIR) : DEFAULT_STATE_DIR;
}

export function defaultConfigPath(): string {
  return process.env.PIXIE_RELAY_CONFIG ?? join(defaultStateDir(), "config.yaml");
}

class ConfigError extends Error {
  constructor(path: string, msg: string) {
    super(`config: ${path}: ${msg}`);
  }
}

/** One project: a folder, and its name. */
export interface ProjectEntry {
  dir: string;
  name?: string;
}

/** The command center's settings file, with defaults filled in (docs/command-center/config-reference.md). */
/** A Slack command center's app and tokens. */
export interface SlackSettings {
  app_token: string;
  bot_token: string;
  team_id: string;
  /** The app's and bot's display name in the manifest. */
  app_name: string;
}

/** A Discord command center's bot and server (docs/discord-chat/design.md). */
export interface DiscordSettings {
  bot_token: string;
  /** The server the bot talks to its owner in. */
  guild_id: string;
  /** The private channel the owner and the bot talk in. */
  channel_name: string;
}

export interface Settings {
  /** Exactly one of `slack` and `discord` is set: the chat app the command center uses. */
  slack?: SlackSettings;
  discord?: DiscordSettings;
  /** The only people who can chat with sessions and answer their approvals: Slack member ids, or Discord user ids. */
  owners: string[];
  machine: string;
  web: { port: number };
  sessions: {
    max_running: number;
    idle_end_hours: number;
    /** The Claude Code executable; unset resolves `claude` from PATH. */
    claude_path?: string;
    cross_session_messages: boolean;
  };
  /** Read by the updater at each run, never by the service (design §7.7). */
  updates: { auto: boolean };
  projects: Required<ProjectEntry>[];
}

export interface ParsedSettings {
  config: Settings;
  warnings: string[];
}

/** Top-level keys of earlier releases. They are migrated out of the file (`migrateSettings`) and never read. */
export const LEGACY_KEYS = ["owner_destination", "state_dir", "workspaces", "rules", "launch"] as const;
/** `sessions` keys of earlier releases: the command center starts sessions in auto mode itself (GH-449). */
const LEGACY_SESSION_KEYS = ["permission_mode"] as const;

/** Validates a parsed settings file. Unknown keys are errors; keys of earlier releases are ignored with a warning each. */
export function parseSettings(raw: unknown): ParsedSettings {
  const r = obj(raw, "(root)");
  const warnings: string[] = [];
  for (const k of LEGACY_KEYS) if (r[k] !== undefined) warnings.push(`legacy key ${k}: no longer read by the command center; remove it`);
  const legacyProjects = r.projects !== undefined && !Array.isArray(r.projects);
  if (legacyProjects) warnings.push("legacy key projects: a mapping is the earlier relay's project channels; the command center reads a list");
  known(r, "", ["slack", "discord", "owners", "sessions", "updates", "projects", "machine", "web", ...LEGACY_KEYS]);

  const machine = r.machine === undefined ? hostname().split(".")[0]! : str(r.machine, "machine");
  if ((r.slack === undefined) === (r.discord === undefined)) throw new ConfigError("(root)", "expected exactly one of slack and discord");
  const chat = r.slack === undefined ? { discord: parseDiscord(r.discord, machine) } : { slack: parseSlack(r.slack, machine) };
  const owners = list(r.owners, "owners").map((v, i) => str(v, `owners[${i}]`));
  if (owners.length !== 1) throw new ConfigError("owners", "exactly one owner is required");

  const w = r.web === undefined ? {} : obj(r.web, "web");
  known(w, "web.", ["port"]);
  const port = num(w.port, "web.port", DEFAULT_WEB_PORT);
  if (!Number.isInteger(port) || port > 65535) throw new ConfigError("web.port", "expected a port number");

  const s = r.sessions === undefined ? {} : obj(r.sessions, "sessions");
  for (const k of LEGACY_SESSION_KEYS) if (s[k] !== undefined) warnings.push(`legacy key sessions.${k}: no longer read by the command center; remove it`);
  known(s, "sessions.", ["max_running", "idle_end_hours", "claude_path", "cross_session_messages", ...LEGACY_SESSION_KEYS]);
  const maxRunning = num(s.max_running, "sessions.max_running", 16);
  if (!Number.isInteger(maxRunning)) throw new ConfigError("sessions.max_running", "expected a whole number of at least 1");
    if (s.cross_session_messages !== undefined && typeof s.cross_session_messages !== "boolean") {
    throw new ConfigError("sessions.cross_session_messages", "expected true or false");
  }

  const u = r.updates === undefined ? {} : obj(r.updates, "updates");
  known(u, "updates.", ["auto"]);
  if (u.auto !== undefined && typeof u.auto !== "boolean") throw new ConfigError("updates.auto", "expected true or false");

  const projects: Required<ProjectEntry>[] = [];
  const dirs = new Set<string>();
  (legacyProjects || r.projects === undefined ? [] : list(r.projects, "projects")).forEach((v, i) => {
    const at = `projects[${i}]`;
    const p = obj(v, at);
    // A project's `channel`, from when each project had a Slack channel, is read and ignored.
    known(p, `${at}.`, ["dir", "channel", "name"]);
    const given = expandHome(str(p.dir, `${at}.dir`));
    let dir = given;
    if (existsSync(given)) dir = realpathSync(given);
    else warnings.push(`${at}.dir: ${given} does not exist`);
    if (dirs.has(dir)) throw new ConfigError(`${at}.dir`, `${dir} is already a project`);
    dirs.add(dir);
    projects.push({ dir, name: p.name === undefined ? basename(dir) : str(p.name, `${at}.name`) });
  });

  return {
    config: {
      ...chat,
      owners,
      machine,
      web: { port },
      sessions: {
        max_running: maxRunning,
        idle_end_hours: num(s.idle_end_hours, "sessions.idle_end_hours", 4),
        ...(s.claude_path !== undefined ? { claude_path: expandHome(str(s.claude_path, "sessions.claude_path")) } : {}),
        cross_session_messages: s.cross_session_messages === true,
      },
      updates: { auto: u.auto !== false },
      projects,
    },
    warnings,
  };
}

function parseSlack(raw: unknown, machine: string): SlackSettings {
  const slack = obj(raw, "slack");
  known(slack, "slack.", ["app_token", "bot_token", "team_id", "app_name"]);
  const appName = slack.app_name === undefined ? defaultAppName(machine) : str(slack.app_name, "slack.app_name");
  if (appName.length > MAX_APP_NAME) throw new ConfigError("slack.app_name", `expected at most ${MAX_APP_NAME} characters`);
  return { app_token: str(slack.app_token, "slack.app_token"), bot_token: str(slack.bot_token, "slack.bot_token"), team_id: str(slack.team_id, "slack.team_id"), app_name: appName };
}

/** The channel a Discord command center talks in when the settings name none: `cc-` and the machine's name. */
export function defaultChannelName(machine: string): string {
  return `cc-${machine.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`;
}

function parseDiscord(raw: unknown, machine: string): DiscordSettings {
  const discord = obj(raw, "discord");
  known(discord, "discord.", ["bot_token", "guild_id", "channel_name"]);
  return {
    bot_token: str(discord.bot_token, "discord.bot_token"),
    guild_id: str(discord.guild_id, "discord.guild_id"),
    channel_name: discord.channel_name === undefined ? defaultChannelName(machine) : str(discord.channel_name, "discord.channel_name"),
  };
}

/** The Slack settings, for Slack's own setup and launch steps; throws for a Discord command center. */
export function slackSettings(config: Settings): SlackSettings {
  if (config.slack === undefined) throw new ConfigError("slack", "this command center uses Discord, and this step is Slack's");
  return config.slack;
}

export function loadSettings(path = defaultConfigPath()): ParsedSettings {
  return parseSettings(parse(readFileSync(path, "utf8")));
}

/**
 * Removes the keys of earlier releases from the settings file, keeping its comments and the rest of
 * its order; an earlier relay's `projects` mapping goes too. Returns the keys removed.
 */
export function migrateSettings(path: string): string[] {
  if (!existsSync(path)) return [];
  const doc = parseDocument(readFileSync(path, "utf8"));
  const removed: string[] = [];
  for (const k of LEGACY_KEYS) {
    if (doc.has(k)) {
      doc.delete(k);
      removed.push(k);
    }
  }
  for (const k of LEGACY_SESSION_KEYS) {
    if (doc.hasIn(["sessions", k])) {
      doc.deleteIn(["sessions", k]);
      removed.push(`sessions.${k}`);
    }
  }
  const sessions = doc.get("sessions");
  if (isMap(sessions) && sessions.items.length === 0) doc.delete("sessions");
  if (doc.has("projects") && !(doc.get("projects") instanceof YAMLSeq)) {
    doc.delete("projects");
    removed.push("projects");
  }
  if (removed.length > 0) writeAtomically(path, doc.toString());
  return removed;
}

/**
 * Calls `onChange` with each valid save of the settings file, and `onError` with the reason for an invalid one,
 * whose previous settings stay in force. It watches the folder, because editors replace the file on save.
 */
export function watchConfig(
  path: string,
  onChange: (next: ParsedSettings) => void,
  o: { debounceMs?: number; onError?: (message: string) => void } = {},
): () => void {
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(dirname(path), (_event, name) => {
    if (name !== null && name !== basename(path)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        onChange(loadSettings(path));
      } catch (e) {
        o.onError?.(e instanceof Error ? e.message : String(e));
      }
    }, o.debounceMs ?? 500);
  });
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

/** Adds or replaces one project by its folder, keeping the file's comments and order. */
export function writeProject(path: string, entry: ProjectEntry): void {
  editProjects(path, (items) => {
    const at = items.items.findIndex((item) => (item as { get(k: string): unknown }).get("dir") === entry.dir);
    const node = { dir: entry.dir, ...(entry.name ? { name: entry.name } : {}) };
    if (at === -1) items.add(node);
    else items.set(at, node);
  });
}

/** Removes the project for a folder. */
export function removeProject(path: string, dir: string): void {
  editProjects(path, (items) => {
    const at = items.items.findIndex((item) => (item as { get(k: string): unknown }).get("dir") === dir);
    if (at !== -1) items.delete(at);
  });
}

function editProjects(path: string, edit: (items: YAMLSeq) => void): void {
  const doc = parseDocument(readFileSync(path, "utf8"));
  let items = doc.get("projects");
  if (!(items instanceof YAMLSeq)) {
    items = new YAMLSeq();
    doc.set("projects", items);
  }
  edit(items as YAMLSeq);
  writeAtomically(path, doc.toString());
}

function writeAtomically(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Resolves a secret reference: `env:<VAR>` reads the environment (load the env file first); anything else is literal. */
export function resolveSecret(ref: string): string {
  if (!ref.startsWith("env:")) return ref;
  const name = ref.slice(4);
  const v = process.env[name];
  if (!v) throw new Error(`secret ${ref}: ${name} is not set`);
  return v;
}

/** Loads KEY=VALUE lines into process.env. On Linux and macOS the file must be mode 0600 (it holds the chat tokens). */
export function loadEnvFile(path: string): void {
  for (const [key, value] of Object.entries(readEnvFile(path))) process.env[key] ??= value;
}

/** The KEY=VALUE lines of an env file, quotes removed and comments skipped; an absent file has none. */
export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) throw new Error(`${path} must be mode 0600 (it holds the chat tokens)`);
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    vars[m[1]!] ??= m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return vars;
}

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p);
}

/** Where the service keeps its files in a state dir. */
export function statePaths(stateDir: string) {
  return {
    envFile: join(stateDir, "env"),
    log: join(stateDir, "launcher.log"),
    adminToken: join(stateDir, "admin.token"),
    chatDb: join(stateDir, "chat.db"),
    lock: join(stateDir, "service.lock"),
    runnerPids: join(stateDir, "runner.pids"),
    runnerDb: join(stateDir, "runner.db"),
    /** The SHA-256 of the manifest the Slack CLI last applied (the command center design, §12). */
    manifestHash: join(stateDir, "manifest.sha256"),
    /** Changed app settings that wait for the Slack CLI's login. */
    settingsWait: join(stateDir, "settings-wait.json"),
    launchFailure: join(stateDir, "launch-failure.json"),
  };
}

function obj(v: unknown, at: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ConfigError(at, v === undefined ? "required" : "expected a mapping");
  return v as Record<string, unknown>;
}

function list(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) throw new ConfigError(at, v === undefined ? "required" : "expected a list");
  return v;
}

function str(v: unknown, at: string): string {
  if (typeof v !== "string" || v === "") throw new ConfigError(at, v === undefined ? "required" : "expected a string");
  return v;
}

function num(v: unknown, at: string, d: number): number {
  if (v === undefined) return d;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new ConfigError(at, "expected a positive number");
  return v;
}

function known(o: Record<string, unknown>, prefix: string, keys: string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new ConfigError(`${prefix}${k}`, "unknown key");
}
