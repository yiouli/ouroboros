import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package root: `src/launch` or `dist/launch`, two levels up. */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The command's entry point, which the launch hooks and the service run. */
export const RELAY_JS = join(PACKAGE_ROOT, "dist", "bin", "command-center.js");
/** The app project template shipped with the package. */
export const APP_TEMPLATE = join(PACKAGE_ROOT, "slack-app");

/** Where the app project lives in a state dir. */
export function appProjectDir(stateDir: string): string {
  return join(stateDir, "slack-app");
}

/** The Slack CLI's record of the app it created, per team, so a restart reuses it. */
export function appsFile(stateDir: string): string {
  return join(appProjectDir(stateDir), ".slack", "apps.dev.json");
}

/**
 * The app id the Slack CLI recorded for a team, or undefined before the first launch. The file is
 * keyed by team id, but its shape is the CLI's own, so this looks for `{ app_id, team_id }` anywhere.
 */
export function readAppId(stateDir: string, teamId: string): string | undefined {
  const file = appsFile(stateDir);
  if (!existsSync(file)) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const walk = (o: unknown): string | undefined => {
    if (Array.isArray(o)) return o.map(walk).find(Boolean);
    if (!o || typeof o !== "object") return undefined;
    const r = o as Record<string, unknown>;
    if (typeof r.app_id === "string" && r.app_id && r.team_id === teamId) return r.app_id;
    return Object.values(r).map(walk).find(Boolean);
  };
  return walk(data);
}

/** The Slack CLI's hooks file (the command center design, §12). Absolute paths, because the service manager's PATH is narrow. */
export function renderHooks(node = process.execPath, relayJs = RELAY_JS): object {
  const relay = `${quote(node)} ${quote(relayJs)}`;
  return {
    hooks: {
      "get-manifest": `${relay} hook get-manifest`,
      start: `${relay} hook start`,
    },
    config: {
      "protocol-version": ["default"],
      "sdk-managed-connection-enabled": true,
    },
  };
}

/**
 * Renders `<state_dir>/slack-app/` from the template. Safe to repeat: the project id and the CLI's
 * app record are kept, and the hooks file is rewritten (it holds the paths to node and the command).
 */
export function renderAppProject(stateDir: string, opts: { node?: string; relayJs?: string } = {}): string {
  const dir = appProjectDir(stateDir);
  const dotSlack = join(dir, ".slack");
  mkdirSync(dotSlack, { recursive: true, mode: 0o700 });
  const configFile = join(dotSlack, "config.json");
  let projectId: string | undefined;
  if (existsSync(configFile)) {
    try {
      projectId = (JSON.parse(readFileSync(configFile, "utf8")) as { project_id?: string }).project_id;
    } catch {
      projectId = undefined;
    }
  }
  const template = JSON.parse(readFileSync(join(APP_TEMPLATE, ".slack", "config.json"), "utf8")) as Record<string, unknown>;
  writeIfChanged(configFile, JSON.stringify({ ...template, project_id: projectId && projectId !== "__PROJECT_ID__" ? projectId : randomUUID() }, null, 2) + "\n");
  // Inline rather than a template file: npm leaves .gitignore files out of a package.
  writeIfChanged(join(dotSlack, ".gitignore"), "apps.dev.json\ncache/\n");
  writeIfChanged(join(dotSlack, "hooks.json"), JSON.stringify(renderHooks(opts.node, opts.relayJs), null, 2) + "\n");
  return dir;
}

function writeIfChanged(file: string, content: string): void {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  writeFileSync(file, content);
}

/** Quotes a path for the shell the Slack CLI runs hooks in, when it needs it. */
function quote(p: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}
