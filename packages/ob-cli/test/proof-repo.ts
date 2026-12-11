/**
 * Section 18's fixture repository and the helpers that run ob in it, shared by the proof, hook and
 * CI tests (docs/ouroboros/implementation.md §18).
 */
import { expect, inject } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../src/index.js";
import { fixture } from "./helpers.js";
import { buildFixtureRepo } from "./fixture-repo-build.js";

// The fixture repository's git, and ob's own git calls, never read the developer's config.
const gitEnv = join(mkdtempSync(join(tmpdir(), "ob-proof-gitconfig-")), "config");
writeFileSync(gitEnv, "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitEnv, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
});

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
export const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
export const commit = (root: string, files: Record<string, string>, msg: string) => {
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", msg);
};

/**
 * Section 18's fixture repository: `main`, and branches `feature` (src/a.ts), `skill` (only a
 * SKILL.md), `docs` (only docs/x.md), `comment` (only a comment line in src/a.ts) and `mode` (only
 * src/a.ts's file mode), all pushed to a bare clone as `origin`. It is a copy of the one the global
 * setup built, with its `origin` pointed at the copy's own bare clone.
 */
export function fixtureRepo(): string {
  let template: string | undefined;
  try { template = inject("fixtureTemplate"); } catch { /* run outside the configured setup */ }
  template ??= buildFixtureRepo(mkdtempSync(join(tmpdir(), "ob-fixture-template-")), {});
  const base = mkdtempSync(join(tmpdir(), "ob-proof-"));
  cpSync(join(template, "repo"), join(base, "repo"), { recursive: true });
  cpSync(join(template, "origin.git"), join(base, "origin.git"), { recursive: true });
  const root = join(base, "repo");
  git(root, "remote", "set-url", "origin", join(base, "origin.git"));
  return root;
}

/** The profile directory of the repository that holds `cwd`, which a test names for each run of ob there. */
export function profileOf(cwd: string): string {
  let top = cwd;
  try { top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* not a repository */ }
  return join(top, ".ouroboros");
}

/** Runs `ob` in a directory, collecting what it prints, with OB_PROFILE_DIR naming that repository's profile. */
export function ob(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const here = process.cwd();
  const dir = process.env.OB_PROFILE_DIR;
  process.chdir(cwd);
  process.env.OB_PROFILE_DIR = profileOf(cwd);
  try {
    const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.chdir(here);
    if (dir === undefined) delete process.env.OB_PROFILE_DIR; else process.env.OB_PROFILE_DIR = dir;
  }
}

/** A fixture body with {{FP}} replaced by `ob proof fingerprint --base main --head <head>`, as a file. */
export function bodyFile(root: string, name: string, head: string): string {
  const fp = ob(root, "proof", "fingerprint", "--base", "main", "--head", head);
  expect(fp.code).toBe(0);
  const file = join(mkdtempSync(join(tmpdir(), "ob-proof-body-")), name);
  writeFileSync(file, fixture(`proof/${name}`).replaceAll("{{FP}}", fp.out.trim()));
  return file;
}

export const check = (root: string, name: string, head: string) =>
  ob(root, "proof", "check", "--offline", "--body", bodyFile(root, name, head), "--base", "main", "--head", head);

