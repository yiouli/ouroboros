// No test may read or write this repository's own profile. A run of this branch's ob once read the
// worktree's profile, migrated it, and wrote the main checkout's personal part back at a version
// the installed plugin refused, which stopped every ob on the machine.
//
// So every test starts with OB_PROFILE_DIR naming a scratch copy of this checkout's profile, unless
// it names one of its own; a test of how ob finds a profile with no OB_PROFILE_DIR clears it first. The copy
// names no ticket adapter, so no test reaches the repository's real tracker.
// And when the run ends, each profile file of this checkout and of the main checkout must hold the
// bytes it held when the run began: one that changed is put back, and the run fails, naming it.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach } from "vitest";
import { parseDocument } from "yaml";

const here = import.meta.dirname;
const git = (args: string[]) => { try { return execFileSync("git", args, { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const top = git(["rev-parse", "--show-toplevel"]);
const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const main = common ? dirname(common) : "";
const files = [...new Set([top, main].filter(Boolean).flatMap((root) => ["profile.yaml", "profile.local.yaml"].map((f) => join(root, ".ouroboros", f))))];
const before = new Map(files.map((f) => [f, existsSync(f) ? readFileSync(f) : null]));

const scratch = join(mkdtempSync(join(tmpdir(), "ob-test-profile-")), ".ouroboros");
mkdirSync(scratch, { recursive: true });
for (const f of ["profile.yaml", "profile.local.yaml"]) {
  const from = [top, main].map((root) => join(root, ".ouroboros", f)).find((p) => p && existsSync(p));
  if (from) copyFileSync(from, join(scratch, f));
}
// The copy names no ticket adapter, so a test that writes a work record on a ticket never syncs the repository's
// real issues; a test of the sync names a profile of its own, with the fake gh first on PATH.
for (const f of ["profile.yaml", "profile.local.yaml"]) {
  const file = join(scratch, f);
  if (!existsSync(file)) continue;
  const doc = parseDocument(readFileSync(file, "utf8"));
  if (doc.hasIn(["tickets", "adapter"])) doc.deleteIn(["tickets", "adapter"]);
  writeFileSync(file, doc.toString());
}

beforeEach(() => { if (process.env.OB_PROFILE_DIR === undefined) process.env.OB_PROFILE_DIR = scratch; });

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
