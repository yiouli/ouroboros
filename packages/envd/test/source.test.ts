import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitWorkspace, pathspecRegex } from "../src/agent/source.js";

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "envd-git-")));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).toString();
  git("init", "-q", "-b", "feat/login");
  mkdirSync(join(dir, "api"));
  writeFileSync(join(dir, "api/index.ts"), "v1");
  writeFileSync(join(dir, ".gitignore"), "*.env\nnode_modules/\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return { dir, git };
}

describe("GitWorkspace (design §7.1)", () => {
  const ws = new GitWorkspace();

  it("fingerprints a clean tree as HEAD's tree, stable across calls", async () => {
    const { dir, git } = repo();
    const a = await ws.fingerprint(dir, []);
    expect(a).toEqual({ treeId: git("rev-parse", "HEAD^{tree}").trim(), headSha: git("rev-parse", "HEAD").trim(), dirty: false, branch: "feat/login", gitTree: git("rev-parse", "HEAD^{tree}").trim() });
    expect(await ws.fingerprint(dir, [])).toEqual(a);
  });

  it("counts modified and untracked files, and leaves the real index alone", async () => {
    const { dir, git } = repo();
    const clean = await ws.fingerprint(dir, []);
    writeFileSync(join(dir, "api/index.ts"), "v2");
    const edited = await ws.fingerprint(dir, []);
    writeFileSync(join(dir, "api/new.ts"), "n");
    const untracked = await ws.fingerprint(dir, []);
    expect(new Set([clean.treeId, edited.treeId, untracked.treeId]).size).toBe(3);
    expect(edited.dirty).toBe(true);
    expect(git("status", "--porcelain")).toBe(" M api/index.ts\n?? api/new.ts\n");
  });

  it("ignores gitignored files unless they are in ship_ignored", async () => {
    const { dir } = repo();
    const base = await ws.fingerprint(dir, []);
    writeFileSync(join(dir, "api.env"), "KEY=1");
    expect((await ws.fingerprint(dir, [])).treeId).toBe(base.treeId);
    const shipped = await ws.fingerprint(dir, ["api.env"]);
    expect(shipped.treeId).not.toBe(base.treeId);
    writeFileSync(join(dir, "api.env"), "KEY=2");
    expect((await ws.fingerprint(dir, ["api.env"])).treeId).not.toBe(shipped.treeId);
    expect((await ws.fingerprint(dir, ["missing.env"])).treeId).toBe(base.treeId);
  });

  it("reads tree entries for glob pathspecs, including dirty files", async () => {
    const { dir } = repo();
    writeFileSync(join(dir, "api/new.ts"), "n");
    writeFileSync(join(dir, "README.md"), "r");
    const fp = await ws.fingerprint(dir, []);
    const entries = await ws.treeReader(dir).entries(fp.treeId, [":(glob)api/**"]);
    expect(entries.map((e) => e.path).sort()).toEqual(["api/index.ts", "api/new.ts"]);
  });

  it("finds the top level and the main repo of a linked worktree", async () => {
    const { dir, git } = repo();
    const wt = join(realpathSync(mkdtempSync(join(tmpdir(), "envd-wt-"))), "wt");
    git("worktree", "add", "-q", wt, "-b", "other");
    expect(await ws.topLevel(join(dir, "api"))).toBe(dir);
    expect(await ws.topLevel(wt)).toBe(wt);
    expect(await ws.mainRepo(wt)).toBe(dir);
    expect(readFileSync(join(wt, "api/index.ts"), "utf8")).toBe("v1");
  });

  it.each([
    [":(glob)api/**", "api/a/b.ts", true],
    [":(glob)api/**", "apix/b.ts", false],
    [":(glob)**/*.ts", "a/b/c.ts", true],
    [":(glob)packages/*/package.json", "packages/x/package.json", true],
    [":(glob)packages/*/package.json", "packages/x/y/package.json", false],
    ["pnpm-lock.yaml", "pnpm-lock.yaml", true],
    ["api", "api/x.ts", true],
  ])("pathspec %s matches %s: %s", (spec, path, ok) => {
    expect(pathspecRegex(spec).test(path)).toBe(ok);
  });
});
