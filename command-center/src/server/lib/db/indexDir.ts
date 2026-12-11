/* oxlint-disable no-restricted-imports */
/* Exception: the index folder is chosen in main.ts before any Effect service starts. */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir, loadSettings } from "@pixie/command-center-relay";

/** The index's folder before it moved into the state folder, and still the one with no settings. */
const homeIndexDir = (homeDirectory: string) => join(homeDirectory, ".command-center");

const setting = (value: string | undefined): string | null =>
  value === undefined || value === "" ? null : value;

/**
 * Points the index at `<state dir>/index` when a settings file loads and `CC_INDEX_DIR` isn't set,
 * so each service keeps its own `cache.db`, `search.db` and `folders.json` and a test run's service
 * can't rewrite the operator's (design §6.1). Runs before any service starts.
 */
export const chooseIndexDir = (
  configPath: string | undefined,
  // oxlint-disable-next-line node/no-process-env -- configuration boundary
  env: NodeJS.ProcessEnv = process.env,
): void => {
  if (setting(env.CC_INDEX_DIR) !== null) return;
  try {
    loadSettings(configPath ?? env.PIXIE_RELAY_CONFIG ?? join(defaultStateDir(env), "config.yaml"));
  } catch {
    return;
  }
  env.CC_INDEX_DIR = join(defaultStateDir(env), "index");
};

/** The folder the index's files live in: `CC_INDEX_DIR`, else `~/.command-center`. */
export const indexDirectory = (
  homeDirectory: string,
  // oxlint-disable-next-line node/no-process-env -- configuration boundary
  env: NodeJS.ProcessEnv = process.env,
): string => setting(env.CC_INDEX_DIR) ?? homeIndexDir(homeDirectory);

/**
 * Copies `~/.command-center/folders.json` into a new index folder that has none. The cache and the
 * search index are rebuilt from the transcripts, but the folder memory remembers deleted worktrees,
 * which nothing can rebuild. The original stays, for any service still reading it.
 */
export const seedFolderMemory = (indexDir: string, homeDirectory: string): void => {
  const target = join(indexDir, "folders.json");
  const source = join(homeIndexDir(homeDirectory), "folders.json");
  if (target === source || existsSync(target) || !existsSync(source)) return;
  mkdirSync(indexDir, { recursive: true });
  copyFileSync(source, target);
};
