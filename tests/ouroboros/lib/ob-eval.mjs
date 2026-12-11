// Fixture helpers for the ob plugin's graded evals and e2e runs: fixture repos, a local bare remote,
// and the fake gh. The runner itself (samples, teeth, reports) is the engine's plugin-session driver,
// run through tests/ouroboros/evals.sh.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

export const REPO = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
export const PLUGIN = join(REPO, "plugins/ouroboros");
/** YAML parsing for graders, through ob-cli's own dependency. */
export const parseYaml = createRequire(join(REPO, "packages/ob-cli/package.json"))("yaml").parse;

export { claudeBin } from "../../../plugins/ouroboros/bin/ob-engine";
/**
 * Flags that keep a live session to the plugin under test: the user's settings are not loaded, and
 * with them the plugins and skills this machine's account installed or synced, so a result does not
 * depend on the machine. Login is not a setting, so the session still authenticates. The fixture
 * project's own and local settings still apply, as they would for a user of that project.
 */
export const ISOLATION_ARGS = ["--setting-sources", "project,local"];

const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "eval", GIT_AUTHOR_EMAIL: "eval@x", GIT_COMMITTER_NAME: "eval", GIT_COMMITTER_EMAIL: "eval@x" }, stdio: ["ignore", "pipe", "ignore"] }).toString();

/**
 * A bin directory with the fake gh, logging to <state>/gh.jsonl. Use as a scenario's env. The fake
 * repository's links never resolve, so ob's rule check runs offline (OB_PROOF_OFFLINE=1). Each
 * sample takes the outside reader's lock in its own state (OB_PROSE_LOCK): the machine's lock is
 * shared with every other session here, and a sample that waited on it ran out of time.
 */
export function fakeGh({ state }) {
  const bin = join(state, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec node ${JSON.stringify(join(REPO, "tests/ouroboros/lib/fake-gh.mjs"))} "$@"\n`, { mode: 0o755 });
  return { PATH_PREPEND: bin, OB_FAKE_GH_LOG: join(state, "gh.jsonl"), OB_PROOF_OFFLINE: "1", OB_PROSE_LOCK: join(state, "prose-read.lock") };
}

/** The fake gh's calls in a finished sample. */
export function ghCalls(state) {
  const f = join(state, "gh.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

/** Points origin's fetches and pushes at a local bare repo (made under base), so pushes land somewhere checkable. */
export function bareRemote(repo, { base = tmpdir() } = {}) {
  const bare = mkdtempSync(join(base, "ob-eval-bare-"));
  git(bare, "init", "-q", "--bare");
  git(repo, "config", `url.${bare}.insteadOf`, "https://github.com/acme/shop.git");
  git(repo, "push", "-q", "origin", "main");
  return bare;
}

export const gitIn = git;

/** A fresh repo under base (default the system temp dir) with the given files committed on main, and a GitHub-shaped origin URL. */
export function fixtureRepo(files = {}, { commit = true, base = tmpdir() } = {}) {
  // The repo sits alone in a fresh parent, so a sibling worktree (../<name>) an agent makes can't
  // collide with another sample's.
  const dir = join(mkdtempSync(join(base, "ob-eval-repo-")), "shop");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  if (commit) { git(dir, "add", "-A"); git(dir, "commit", "-qm", "init", "--allow-empty"); }
  return dir;
}

/** The work records an eval session wrote, from its state home (OB_STATE_HOME). */
export function workRecords(state) {
  if (!existsSync(state)) return [];
  return readdirSync(state).flatMap((repo) => {
    const dir = join(state, repo, "work");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  });
}

/** Narrows a target to the scenarios a comma-separated environment variable names, and its teeth to those among them. */
export function narrowScenarios(target, variable) {
  const only = (process.env[variable] ?? "").split(",").filter(Boolean);
  if (!only.length) return target;
  target.scenarios = target.scenarios.filter((x) => only.includes(x.id));
  target.teeth.mustFail = target.teeth.mustFail.filter((id) => only.includes(id));
  return target;
}
