import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prBaseHook } from "../src/hooks.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

/** A checkout on branch `on` whose profile names trunk dev and repo acme/app, and whose origin's default branch is main. */
function repo(on = "feature"): string {
  const root = mkdtempSync(join(tmpdir(), "ob-pr-base-"));
  git(root, "init", "-q", "-b", on);
  mkdirSync(join(root, ".ouroboros"));
  writeFileSync(join(root, ".ouroboros", "profile.yaml"), "schema_version: 8\nproject:\n  repo: acme/app\nsource_control:\n  trunk: dev\n");
  git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return root;
}

/** Open pull requests by head branch: each maps to the base it targets. */
const stacks: Record<string, string> = { "gh-7/step-1": "dev", "gh-7/step-2": "gh-7/step-1", "lost/step": "main" };
const stackBase = (_repo: string, branch: string) => stacks[branch];

const bash = (cwd: string, command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } });
const run = (cwd: string, command: string) => prBaseHook(bash(cwd, command), { stackBase });

describe("ob hook pr-base", () => {
  const root = repo();

  it("lets a pull request into the trunk through", () => {
    expect(run(root, 'gh pr create --base dev --title "x" --body-file b.md').code).toBe(0);
    expect(run(root, "gh pr create --base=dev --fill").code).toBe(0);
  });

  it("refuses a pull request into another branch, naming the trunk", () => {
    const r = run(root, 'gh pr create --base main --title "x" --body-file b.md');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("main");
    expect(r.stderr).toContain("--base dev");
  });

  it("reads a missing --base as the remote's default branch", () => {
    expect(run(root, "gh pr create --fill").code).toBe(2);
  });

  it("lets a stacked pull request through when its chain of bases reaches the trunk", () => {
    expect(run(root, "gh pr create -B gh-7/step-1 --fill").code).toBe(0);
    expect(run(root, "gh pr create -B gh-7/step-2 --fill").code).toBe(0);
    expect(run(root, "gh pr create -B lost/step --fill").code).toBe(2);
  });

  it("lets a release from the trunk through, named by --head or by the branch it runs on", () => {
    expect(run(root, "gh pr create --head dev --base main --fill").code).toBe(0);
    expect(run(repo("dev"), "gh pr create --base main --fill").code).toBe(0);
  });

  it("refuses a pull request moved onto another base, by gh pr edit or gh api", () => {
    expect(run(root, "gh pr edit 12 --base main").code).toBe(2);
    expect(run(root, "gh pr edit 12 --title y").code).toBe(0);
    expect(run(root, "gh api repos/acme/app/pulls -f head=feature -f base=main -f title=x").code).toBe(2);
    expect(run(root, "gh api repos/acme/app/pulls/12 -X PATCH -f base=main").code).toBe(2);
    expect(run(root, "gh api repos/acme/app/pulls -f head=feature -f base=dev -f title=x").code).toBe(0);
  });

  it("refuses a GitHub tool's pull request into another branch", () => {
    const r = prBaseHook({ hook_event_name: "PreToolUse", tool_name: "mcp__github__create_pull_request", cwd: root, tool_input: { owner: "acme", repo: "app", head: "feature", base: "main", title: "x" } }, { stackBase });
    expect(r.code).toBe(2);
  });

  it("leaves another repository's pull requests and other commands alone", () => {
    expect(run(root, "gh pr create -R someone/else --base main --fill").code).toBe(0);
    expect(run(root, "gh api repos/someone/else/pulls -f head=x -f base=main").code).toBe(0);
    expect(run(root, "git push origin feature && gh pr view 12").code).toBe(0);
  });
});
