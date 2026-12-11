/** Where the graph commands find the project: the repository, and the records folder that holds the ontology and the backup. */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The repository a command runs in: the nearest folder at or above `cwd` that holds a profile or a `.git`. */
export function repoRoot(cwd = process.cwd()): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".ouroboros", "profile.yaml")) || existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

/** Where the records are: the records worktree `ob` names in OB_STORE_ROOT when the project keeps them on ob-records, else the repository. */
export const storeRoot = (cwd = process.cwd()): string => process.env.OB_STORE_ROOT || repoRoot(cwd);

/** The folder of the records that hold the areas, under the store root. */
export const DOCS_DIR = "docs";
