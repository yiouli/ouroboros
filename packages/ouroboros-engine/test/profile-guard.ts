// No test may read or write this repository's own profile. A run of this branch's ob once read the
// worktree's profile, migrated it, and wrote the main checkout's personal part back at a version
// the installed plugin refused, which stopped every ob on the machine.
//
// The engine's tests read the profile of each fixture repository they make, so OB_PROFILE_DIR stays
// unset here; a test that reads this repository points it at a scratch copy of the profile itself.
// And when the run ends, each profile file of this checkout and of the main checkout must hold the
// bytes it held when the run began: one that changed is put back, and the run fails, naming it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

const here = import.meta.dirname;
const git = (args: string[]) => { try { return execFileSync("git", args, { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const top = git(["rev-parse", "--show-toplevel"]);
const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const main = common ? dirname(common) : "";
const files = [...new Set([top, main].filter(Boolean).flatMap((root) => ["profile.yaml", "profile.local.yaml"].map((f) => join(root, ".ouroboros", f))))];
const before = new Map(files.map((f) => [f, existsSync(f) ? readFileSync(f) : null]));

afterAll(() => {
  const changed: string[] = [];
  for (const [f, bytes] of before) {
    const now = existsSync(f) ? readFileSync(f) : null;
    if (bytes === null ? now === null : now !== null && bytes.equals(now)) continue;
    changed.push(f);
    if (bytes !== null) writeFileSync(f, bytes);
  }
  if (changed.length) throw new Error(`a test changed this repository's profile, put back as it was: ${changed.join(", ")}`);
});
