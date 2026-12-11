/**
 * Worktree fingerprints and tree reads from git (design §7.1). Implements the control plane's
 * Workspace interface structurally; the daemon injects it.
 */
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, realpath as fsRealpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ContextFile, SpecFs, TreeReader } from "@pixie/env-spec";
import type { SourceFingerprint } from "../protocol/types.js";

export type GitRunner = (args: string[], opts: { cwd: string; env?: Record<string, string> }) => Promise<string>;

export const execGit: GitRunner = (args, opts) =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${String(stderr).trim() || err.message}`));
      else resolve(String(stdout));
    });
  });

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class GitWorkspace {
  private readonly trees = new Map<string, { path: string; mode: string; oid: string }[]>();

  constructor(private readonly git: GitRunner = execGit) {}

  async realpath(p: string): Promise<string> {
    return fsRealpath(p).catch(() => p);
  }

  async topLevel(cwd: string): Promise<string> {
    return this.realpath((await this.git(["rev-parse", "--show-toplevel"], { cwd })).trim());
  }

  async mainRepo(worktree: string): Promise<string> {
    const common = (await this.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: worktree })).trim();
    return this.realpath(basename(common) === ".git" ? dirname(common) : common);
  }

  async files(worktree: string, treeId: string): Promise<ContextFile[]> {
    const out = await this.git(["ls-tree", "-r", "-l", "--full-tree", treeId], { cwd: worktree });
    return out.split("\n").filter(Boolean).map((line) => {
      const tab = line.indexOf("\t");
      const size = line.slice(0, tab).trim().split(/\s+/)[3]!;
      return { path: line.slice(tab + 1), bytes: size === "-" ? 0 : Number(size) };
    });
  }

  /** The tree a path names inside `treeId`; `.` is the tree itself. A build context is cut this way (design §9.4). */
  async subtree(worktree: string, treeId: string, path: string): Promise<string> {
    if (path === "." || path === "") return treeId;
    return (await this.git(["rev-parse", "--verify", `${treeId}^{tree}:${path}`], { cwd: worktree })).trim();
  }

  /**
   * Copies the index to a temporary GIT_INDEX_FILE, runs `git add -A`, then `git write-tree`, so
   * dirty and untracked files count exactly without touching the real index. Allowlisted gitignored
   * files are force-added on top, so their content is part of the tree id too.
   */
  async fingerprint(worktree: string, shipIgnored: string[]): Promise<SourceFingerprint> {
    const run = (args: string[], env?: Record<string, string>) => this.git(args, { cwd: worktree, ...(env ? { env } : {}) });
    const headSha = (await run(["rev-parse", "--verify", "-q", "HEAD"]).catch(() => "")).trim();
    let branch = (await run(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD")).trim();
    if (branch === "HEAD") branch = headSha ? headSha.slice(0, 8) : "detached";
    const headTree = headSha ? (await run(["rev-parse", `${headSha}^{tree}`])).trim() : EMPTY_TREE;

    const dir = await mkdtemp(join(tmpdir(), "pixie-idx-"));
    const index = join(dir, "index");
    try {
      const realIndex = (await run(["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
      const st = await stat(realIndex).catch(() => null);
      if (st) {
        await copyFile(realIndex, index);
        // Keep the index's mtime: git re-reads "racily clean" files by comparing their mtime with the
        // index file's, and a fresh copy would hide a same-size edit made in the same second.
        await utimes(index, st.atime, st.mtime);
      }
      const env = { GIT_INDEX_FILE: index };
      await run(["add", "-A"], env);
      const worktreeTree = (await run(["write-tree"], env)).trim();
      const present = [];
      for (const f of shipIgnored) if (await stat(join(worktree, f)).then((s) => s.isFile(), () => false)) present.push(f);
      if (present.length) await run(["add", "-f", "--", ...present], env);
      const treeId = present.length ? (await run(["write-tree"], env)).trim() : worktreeTree;
      return { treeId, headSha, dirty: worktreeTree !== headTree, branch, gitTree: worktreeTree };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  treeReader(worktree: string): TreeReader {
    return {
      entries: async (treeId, pathspecs) => {
        let all = this.trees.get(treeId);
        if (!all) {
          const out = await this.git(["ls-tree", "-r", "--full-tree", treeId], { cwd: worktree });
          all = out.split("\n").filter(Boolean).map((line) => {
            const tab = line.indexOf("\t");
            const [mode, , oid] = line.slice(0, tab).split(" ");
            return { mode: mode!, oid: oid!, path: line.slice(tab + 1) };
          });
          this.trees.set(treeId, all);
        }
        const res = pathspecs.map(pathspecRegex);
        return all.filter((e) => res.some((re) => re.test(e.path)));
      },
    };
  }

  readonly specFs: SpecFs = {
    readFile: async (p) => readFile(p, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
      throw e;
    }),
    realpath: (p) => this.realpath(p),
  };
}

/** Git pathspec subset: `:(glob)` with `**`, `*` and `?`, or a literal path (which also matches below it). */
export function pathspecRegex(spec: string): RegExp {
  const esc = (s: string) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  if (!spec.startsWith(":(glob)")) return new RegExp(`^${esc(spec).replace(/\*/g, "\\*").replace(/\?/g, "\\?")}(/.*)?$`);
  const g = spec.slice(":(glob)".length);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
    else if (g.startsWith("/**", i) && i + 3 === g.length) { re += "/.*"; i += 2; }
    else if (g.startsWith("**", i)) { re += ".*"; i += 1; }
    else if (g[i] === "*") re += "[^/]*";
    else if (g[i] === "?") re += "[^/]";
    else re += esc(g[i]!);
  }
  return new RegExp(`^${re}$`);
}
