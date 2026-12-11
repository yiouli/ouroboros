/**
 * Builds section 18's fixture repository (docs/ouroboros/implementation.md §18) once, into a folder
 * that holds `repo` and its bare `origin.git`. Building it takes about 25 git processes, which under
 * a loaded machine took most of a test's 5 seconds, so the global setup builds it once per run and
 * each test copies it.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** git with no config of the developer's, as the tests' own git calls run. */
export function fixtureGitEnv(configFile: string): NodeJS.ProcessEnv {
  writeFileSync(configFile, "");
  return {
    GIT_CONFIG_GLOBAL: configFile, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
}

/**
 * `main`, and branches `feature` (src/a.ts), `skill` (only a SKILL.md), `docs` (only docs/x.md),
 * `comment` (only a comment line in src/a.ts) and `mode` (only src/a.ts's file mode), all pushed to
 * a bare clone as `origin`, under `base`.
 */
export function buildFixtureRepo(base: string, env: NodeJS.ProcessEnv): string {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  const commit = (root: string, files: Record<string, string>, msg: string) => {
    for (const [rel, text] of Object.entries(files)) put(root, rel, text);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", msg);
  };
  const root = join(base, "repo");
  git(base, "init", "-q", "-b", "main", root);
  commit(root, { "src/a.ts": "export const a = 1;\n", "docs/x.md": "# X\n\nOld words.\n", "skills/x/SKILL.md": "---\nname: x\n---\nDo x.\n" }, "main");
  const branch = (name: string, files: Record<string, string>) => {
    git(root, "checkout", "-q", "-b", name, "main");
    commit(root, files, name);
    git(root, "checkout", "-q", "main");
  };
  branch("feature", { "src/a.ts": "export const a = 2;\n", "docs/x.md": "# X\n\nNew words.\n" });
  branch("skill", { "skills/x/SKILL.md": "---\nname: x\n---\nDo x twice.\n" });
  branch("docs", { "docs/x.md": "# X\n\nNew words.\n" });
  branch("comment", { "src/a.ts": "// a is the answer\nexport const a = 1;\n" });
  git(root, "checkout", "-q", "-b", "mode", "main");
  chmodSync(join(root, "src/a.ts"), 0o755);
  git(root, "commit", "-q", "-a", "-m", "mode");
  git(root, "checkout", "-q", "main");
  git(base, "clone", "-q", "--bare", root, join(base, "origin.git"));
  git(root, "remote", "add", "origin", join(base, "origin.git"));
  git(root, "fetch", "-q", "origin");
  return base;
}
