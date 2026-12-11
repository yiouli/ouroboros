import { describe, expect, it } from "vitest";
import {
  findWorktreeRecordFor,
  isInsideFolder,
  parseWorktreeList,
  pickMainWorktree,
} from "./repoIdentity.ts";

describe("parseWorktreeList", () => {
  it("parses main, linked, detached and prunable entries", () => {
    const output = [
      "worktree /home/me/repo",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /home/me/repo-wt/feature",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/feature",
      "",
      "worktree /home/me/repo-wt/gone",
      "HEAD 3333333333333333333333333333333333333333",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");

    expect(parseWorktreeList(output)).toEqual([
      { path: "/home/me/repo", bare: false, prunable: false, branch: "main" },
      { path: "/home/me/repo-wt/feature", bare: false, prunable: false, branch: "feature" },
      { path: "/home/me/repo-wt/gone", bare: false, prunable: true, branch: null },
    ]);
  });

  it("marks a bare main entry", () => {
    const output = [
      "worktree /srv/repo.git",
      "bare",
      "",
      "worktree /srv/wt/a",
      "HEAD 1",
      "branch refs/heads/a",
      "",
    ].join("\n");
    expect(parseWorktreeList(output)).toEqual([
      { path: "/srv/repo.git", bare: true, prunable: false, branch: null },
      { path: "/srv/wt/a", bare: false, prunable: false, branch: "a" },
    ]);
  });

  it("returns nothing for empty output", () => {
    expect(parseWorktreeList("")).toEqual([]);
  });
});

describe("pickMainWorktree", () => {
  it("is the first entry when it is not bare", () => {
    const entries = parseWorktreeList("worktree /r\nHEAD 1\n\nworktree /w\nHEAD 2\n");
    expect(pickMainWorktree(entries, new Map())).toBe("/r");
  });

  it("is the most recently modified linked worktree of a bare repository", () => {
    const entries = parseWorktreeList(
      "worktree /r.git\nbare\n\nworktree /w1\nHEAD 1\n\nworktree /w2\nHEAD 2\n",
    );
    const mtimes = new Map([
      ["/w1", 100],
      ["/w2", 200],
    ]);
    expect(pickMainWorktree(entries, mtimes)).toBe("/w2");
  });

  it("is null for a bare repository with no worktree", () => {
    expect(pickMainWorktree(parseWorktreeList("worktree /r.git\nbare\n"), new Map())).toBeNull();
  });
});

describe("isInsideFolder", () => {
  it("accepts the folder itself and its descendants only", () => {
    expect(isInsideFolder("/a/b", "/a/b")).toBe(true);
    expect(isInsideFolder("/a/b/c", "/a/b")).toBe(true);
    expect(isInsideFolder("/a/bc", "/a/b")).toBe(false);
    expect(isInsideFolder("/a", "/a/b")).toBe(false);
  });
});

describe("findWorktreeRecordFor", () => {
  const entries = parseWorktreeList(
    "worktree /r\nHEAD 1\n\nworktree /r/.claude/worktrees/x\nHEAD 2\n\nworktree /wt/gone\nprunable gone\n",
  );

  it("picks the deepest record that holds the folder", () => {
    expect(findWorktreeRecordFor("/r/.claude/worktrees/x/sub", entries)?.path).toBe(
      "/r/.claude/worktrees/x",
    );
  });

  it("matches a prunable record for a deleted folder", () => {
    expect(findWorktreeRecordFor("/wt/gone", entries)?.path).toBe("/wt/gone");
  });

  it("returns undefined when no record holds the folder", () => {
    expect(findWorktreeRecordFor("/elsewhere", entries)).toBeUndefined();
  });
});
