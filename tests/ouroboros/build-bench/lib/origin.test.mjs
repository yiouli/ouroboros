// A case's own remote and stand-in gh (origin.mjs), and the change captured from them (capture.mjs): a session's branch
// is pushed, opened as a pull request, merged and deleted here, and its change still counts, without the ob setup's files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureChanges } from "./capture.mjs";
import { applyPatch } from "./profile.mjs";
import { serveOrigin, standInGh } from "./origin.mjs";

test("push, pull request, merge and capture against a case's own origin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-origin-"));
  try {
    const repo = join(dir, "repo"), out = join(dir, "out");
    mkdirSync(out);
    const sh = (cmd, args, env = {}) => new Promise((resolve, reject) => import("node:child_process").then(({ execFile }) => execFile(cmd, args, { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, ...env } }, (e, o, err) => (e ? reject(new Error(err)) : resolve(o.trim())))));
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
    git("config", "user.name", "x"); git("config", "user.email", "x@example.invalid");
    writeFileSync(join(repo, "a.txt"), "a\n"); git("add", "-A"); git("commit", "-qm", "base");
    writeFileSync(join(dir, "setup.patch"), "diff --git a/profile.yaml b/profile.yaml\nnew file mode 100644\n--- /dev/null\n+++ b/profile.yaml\n@@ -0,0 +1 @@\n+one: 1\n");
    const files = applyPatch(join(dir, "setup.patch"), repo);
    assert.deepEqual(files, ["profile.yaml"]);
    const start = git("rev-parse", "HEAD");
    const port = await serveOrigin({ checkout: repo, bare: join(dir, "origin.git"), repo: "o/r" });
    standInGh({ bin: join(dir, "bin"), state: join(dir, "gh"), repo: "o/r" });
    assert.equal(git("remote", "get-url", "origin"), "https://github.com/o/r.git");
    // In the box the case's proxy sends the address here; without one, git's own rewriting stands in.
    git("config", `url.http://127.0.0.1:${port}/.insteadOf`, "https://github.com/o/r.git/");
    git("config", `url.http://127.0.0.1:${port}.insteadOf`, "https://github.com/o/r.git");

    git("switch", "-qc", "fix");
    writeFileSync(join(repo, "a.txt"), "fixed\n"); writeFileSync(join(repo, "profile.yaml"), "one: 2\n"); git("commit", "-qam", "fix");
    await sh("git", ["push", "-q", "-u", "origin", "fix"]);
    assert.match(await sh("gh", ["pr", "create", "--title", "t", "--body", "b", "--base", "main"]), /^https:\/\/github\.com\/o\/r\/pull\/7$/);
    assert.equal(JSON.parse(await sh("gh", ["repo", "view", "--json", "viewerPermission"])).viewerPermission, "ADMIN");
    await sh("gh", ["pr", "merge", "7", "--squash"]);
    git("switch", "-q", "main"); git("branch", "-qD", "fix");
    await sh("git", ["fetch", "-q"]);
    assert.notEqual(git("rev-parse", "origin/main"), start);

    const c = captureChanges(repo, start, out, { origin: join(dir, "origin.git"), leaveOut: files });
    const patch = readFileSync(join(out, "changes.patch"), "utf8");
    assert.match(patch, /\+fixed/);
    assert.doesNotMatch(patch, /profile\.yaml/);
    assert.equal(c.files, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
