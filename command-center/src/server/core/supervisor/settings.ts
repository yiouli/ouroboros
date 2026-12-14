/* oxlint-disable no-restricted-imports */
/* Exception: the supervisor's settings file sits in the relay's state folder, read outside any Effect fiber. */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The supervisor's settings: `<state dir>/supervisor.yaml`, a file of its own so that `config.yaml`,
 * whose parser refuses unknown keys, stays readable by an earlier release (supervisor design,
 * "Settings"). A missing file, key or unreadable value means its default.
 */
export type SupervisorSettings = {
  /** False turns the supervisor off on this machine. */
  enabled: boolean;
  /** Local `HH:MM`, or `off` for no morning summary. */
  morningSummary: string;
  stallHours: number;
  /** A check unanswered this long is reported as stuck. */
  answerMinutes: number;
  /** Another `ob` than the one beside the command center, for a developer testing it; unset by default. */
  ob?: string;
};

export const DEFAULT_SETTINGS: SupervisorSettings = {
  enabled: true,
  morningSummary: "08:30",
  stallHours: 0.25,
  answerMinutes: 30,
};

export const supervisorSettingsPath = (stateDir: string) => join(stateDir, "supervisor.yaml");

/** A scalar's text: a trailing comment and one pair of quotes removed. */
const scalar = (raw: string): string => {
  const trimmed = raw.trim();
  const quoted = /^(["'])(.*)\1(\s+#.*)?$/.exec(trimmed);
  if (quoted) return quoted[2] ?? "";
  return trimmed.replace(/\s+#.*$/, "").trim();
};

const positive = (text: string): number | null => {
  const n = Number(text);
  return text !== "" && Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * The settings in `text`, a flat file of `key: value` lines, and a line for each value it couldn't
 * read. Unknown keys are left alone, for a later release's settings.
 */
export const parseSupervisorSettings = (
  text: string,
): { settings: SupervisorSettings; problems: string[] } => {
  const settings = { ...DEFAULT_SETTINGS };
  const problems: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^([a-z_]+):(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1] ?? "";
    const value = scalar(m[2] ?? "");
    switch (key) {
      case "enabled":
        if (value === "true" || value === "false") settings.enabled = value === "true";
        else problems.push("enabled: expected true or false");
        break;
      case "morning_summary":
        if (value === "off" || /^([01]\d|2[0-3]):[0-5]\d$/.test(value))
          settings.morningSummary = value;
        else problems.push("morning_summary: expected HH:MM or off");
        break;
      case "stall_hours": {
        const n = positive(value);
        if (n === null) problems.push("stall_hours: expected a positive number");
        else settings.stallHours = n;
        break;
      }
      case "answer_minutes": {
        const n = positive(value);
        if (n === null) problems.push("answer_minutes: expected a positive number");
        else settings.answerMinutes = n;
        break;
      }
      case "ob":
        if (value === "") problems.push("ob: expected a command");
        else settings.ob = value;
        break;
      default:
        break;
    }
  }
  return { settings, problems };
};

/** The settings in `<state dir>/supervisor.yaml`; every default when the file is missing. */
export const loadSupervisorSettings = (
  stateDir: string,
): { settings: SupervisorSettings; problems: string[] } => {
  const file = supervisorSettingsPath(stateDir);
  if (!existsSync(file)) return { settings: { ...DEFAULT_SETTINGS }, problems: [] };
  return parseSupervisorSettings(readFileSync(file, "utf8"));
};

/**
 * The unit names in a project's profile (`.ouroboros/profile.yaml`, which ob writes): the keys
 * under its top-level `units:`. None when the project has no profile.
 */
export const profileUnits = (projectDir: string): string[] => {
  const file = join(projectDir, ".ouroboros", "profile.yaml");
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  const at = lines.indexOf("units:");
  const names: string[] = [];
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    if (/^\S/.test(line)) break;
    const name = /^ {2}([^\s:#][^:]*):\s*$/.exec(line)?.[1];
    if (name !== undefined) names.push(name);
  }
  return names;
};

/** A path in Claude Code's plugin cache: the plugin version an earlier setup saved, stale at the next update. */
const PLUGIN_CACHE = /\/\.claude\/plugins\/cache\//;

/**
 * The `ob` the supervisor runs (supervisor design, Settings): the settings' `ob` when set outside
 * Claude Code's plugin cache, otherwise the `ob` that ships beside this command center. That is the
 * plugin copy's `bin/ob` beside its `command-center/` folder, or, for a command center built in a
 * pixie-swe checkout, that checkout's `plugins/ouroboros/bin/ob`. `ob` on the PATH is the last resort.
 */
export const obCommand = (
  settings: SupervisorSettings,
  from: string = dirname(fileURLToPath(import.meta.url)),
): string => {
  if (settings.ob !== undefined && !PLUGIN_CACHE.test(settings.ob)) return settings.ob;
  for (let dir = from; ; dir = dirname(dir)) {
    const copy = join(dir, "bin", "ob");
    if (existsSync(copy) && existsSync(join(dir, "command-center"))) return copy;
    const checkout = join(dir, "plugins", "ouroboros", "bin", "ob");
    if (existsSync(checkout)) return checkout;
    if (dirname(dir) === dir) return "ob";
  }
};
