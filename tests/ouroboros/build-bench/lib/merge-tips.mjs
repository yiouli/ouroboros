// An agent's change as one patch when it left branches that conflict (changes.patch then holds each branch's diff in
// turn). Merges them from the commits in its repo.bundle, so branches built on each other keep their shared history:
// what it left checked out first, then the newest branch first, and on a conflict the earlier one's lines stay.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function mergeTips(bundle, repoUrl, base, dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=build-bench", "-c", "user.email=build-bench@invalid", ...a], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("remote", "add", "origin", repoUrl);
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.partialclonefilter", "blob:none");
  git("fetch", "-q", "--depth", "300", "--filter=blob:none", "origin", base);
  git("fetch", "-q", bundle, "refs/*:refs/agent/*");
  const left = git("rev-parse", "refs/agent/bench/0").trim();
  const tips = git("for-each-ref", "--sort=-committerdate", "--format=%(objectname)", "refs/agent").trim().split("\n");
  git("checkout", "-q", "--detach", left);
  for (const tip of new Set(tips)) git("merge", "-q", "-X", "ours", "--no-edit", tip);
  return git("diff", "--binary", base, "HEAD");
}
