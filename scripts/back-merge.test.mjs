// back-merge.sh on fixture repos: after a release, the trunk holds the release branch; on a conflict nothing is pushed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "back-merge.sh");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const commit = (cwd, file, text) => { writeFileSync(join(cwd, file), text); git(cwd, "add", file); git(cwd, "commit", "-q", "-m", `${file}: ${text}`); };

/** An origin with main and dev, a working clone to change it, and a clone of dev where the script runs. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "back-merge-"));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "work");
  const work = join(root, "work");
  commit(work, "a.txt", "one");
  git(work, "push", "-q", "origin", "HEAD:main", "HEAD:dev");
  return { root, work, origin: join(root, "origin.git") };
}
const runner = (root) => {
  git(root, "clone", "-q", "-b", "dev", "origin.git", "runner");
  const dir = join(root, "runner");
  git(dir, "config", "user.name", "bot");
  git(dir, "config", "user.email", "bot@example.com");
  return dir;
};
const isAncestor = (cwd, a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd }).status === 0;

test("after a release merged with a merge commit, and work merged into dev since, dev holds main", () => {
  const { root, work, origin } = fixture();
  git(work, "checkout", "-q", "-B", "dev", "origin/dev");
  commit(work, "b.txt", "released");
  git(work, "push", "-q", "origin", "dev");
  git(work, "checkout", "-q", "-B", "main", "origin/main");
  git(work, "merge", "-q", "--no-ff", "-m", "release", "origin/dev");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "dev");
  commit(work, "c.txt", "after the release");
  git(work, "push", "-q", "origin", "dev");
  const r = spawnSync("bash", [script, "main", "dev"], { cwd: runner(root), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(isAncestor(origin, "main", "dev"), "main is not inside dev");
  assert.ok(isAncestor(origin, git(work, "rev-parse", "dev"), "dev"), "dev lost its own work");
});

test("a squash release, conflicting with dev's later work, fails and pushes nothing", () => {
  const { root, work, origin } = fixture();
  git(work, "checkout", "-q", "-B", "main", "origin/main");
  commit(work, "a.txt", "two, on main");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-B", "dev", "origin/dev");
  commit(work, "a.txt", "three, on dev");
  git(work, "push", "-q", "origin", "dev");
  const before = git(origin, "rev-parse", "dev");
  const r = spawnSync("bash", [script, "main", "dev"], { cwd: runner(root), encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /conflicts/);
  assert.equal(git(origin, "rev-parse", "dev"), before);
});

test("a dev that already holds main is left as it is", () => {
  const { root, origin } = fixture();
  const before = git(origin, "rev-parse", "dev");
  const r = spawnSync("bash", [script, "main", "dev"], { cwd: runner(root), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already holds/);
  assert.equal(git(origin, "rev-parse", "dev"), before);
});
