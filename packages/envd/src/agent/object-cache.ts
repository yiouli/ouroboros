/**
 * The account executor's SourceStore (design §5.5, §9.4): a bare repository per project, `sources/<project>.git`,
 * fed by source pushes. A push is a pack of the tree's objects the cache lacked plus the shipped ignored files
 * inline; the cache indexes it, rebuilds the tree id from the git tree and the files, and acknowledges only when it
 * matches. Trees no environment serves and unused for 7 days are pruned, and a lost tree fails sync with
 * `source_missing` until the next push.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StepError } from "../protocol/jobs.js";
import type { SourceCheckout, SourcePushHeader, SourceStore } from "../protocol/live.js";

export const TREE_KEEP_MS = 7 * 86_400_000;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** git with optional stdin; resolves stdout, rejects with stderr. */
export function git(args: string[], o: { cwd: string; env?: Record<string, string>; input?: Uint8Array | string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    // A git that exits before reading all its input reports why itself.
    child.stdin.on("error", () => {});
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(`git ${args[0]}: ${Buffer.concat(err).toString().trim()}`)));
    child.stdin.end(o.input ?? "");
  });
}

interface TreeMeta { treeId: string; gitTree: string; usedAt: number }

export interface ObjectCacheDeps {
  /** /var/lib/pixie-executor/sources */
  root: string;
  now: () => number;
  /** Trees some environment serves, which pruning keeps whatever their age. */
  served?: () => Promise<Set<string>>;
}

const missing = (message: string) => new StepError({ code: "source_missing", message, retryable: false });

export class ObjectCache implements SourceStore {
  /** The checkout each env key last compiled from, as the compiler registers it. */
  private readonly dirs = new Map<string, string>();

  constructor(private readonly d: ObjectCacheDeps) {}

  register(envKey: string, dir: string): void {
    if (dir) this.dirs.set(envKey, dir);
  }

  path(envKey: string): string | undefined {
    return this.dirs.get(envKey);
  }

  private repo(project: string): string {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(project)) throw new Error(`no such project ${project}`);
    const r = join(this.d.root, `${project}.git`);
    if (!existsSync(join(r, "HEAD"))) {
      mkdirSync(r, { recursive: true, mode: 0o700 });
      writeFileSync(join(r, "HEAD"), "ref: refs/heads/main\n");
      for (const d of ["objects/info", "objects/pack", "refs/heads", "refs/pixie/trees"]) mkdirSync(join(r, d), { recursive: true });
      writeFileSync(join(r, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
    }
    return r;
  }

  private metaPath(project: string, treeId: string) { return join(this.repo(project), "pixie-trees", `${treeId}.json`); }

  private meta(project: string, treeId: string): TreeMeta | null {
    try { return JSON.parse(readFileSync(this.metaPath(project, treeId), "utf8")) as TreeMeta; } catch { return null; }
  }

  private writeMeta(project: string, m: TreeMeta): void {
    mkdirSync(join(this.repo(project), "pixie-trees"), { recursive: true });
    writeFileSync(this.metaPath(project, m.treeId), JSON.stringify(m));
  }

  /** Whether every object of a tree is in the cache. */
  private async complete(repo: string, tree: string): Promise<boolean> {
    if (!OID.test(tree)) return false;
    return git(["rev-list", "--objects", "--quiet", tree], { cwd: repo }).then(() => true, () => false);
  }

  /** I5 sourceKnown: which of the candidates the cache holds whole. */
  async sourceKnown(project: string, candidates: string[]): Promise<string[]> {
    const repo = this.repo(project);
    const out: string[] = [];
    for (const c of candidates) if (await this.complete(repo, c)) out.push(c);
    return out;
  }

  /** I5 pushSource: indexes the pack, rebuilds the tree id with the ignored files, and refuses one that doesn't match. */
  async pushSource(project: string, push: SourcePushHeader, pack: Uint8Array): Promise<{ stored: true }> {
    const repo = this.repo(project);
    if (!OID.test(push.treeId) || !OID.test(push.gitTree)) throw new Error("invalid: the push names no tree");
    if (pack.length > 32) await git(["index-pack", "--stdin", "--fix-thin"], { cwd: repo, input: pack });
    if (!(await this.complete(repo, push.gitTree))) throw new Error(`invalid: the pack doesn't complete tree ${push.gitTree.slice(0, 12)}`);
    const index = join(repo, `pixie-index-${process.pid}-${Date.now()}`);
    let got: string;
    try {
      const env = { GIT_INDEX_FILE: index };
      await git(["read-tree", push.gitTree], { cwd: repo, env });
      for (const f of push.ignored) {
        if (f.path.startsWith("/") || f.path.split("/").includes("..")) throw new Error(`invalid: ${f.path} isn't a path inside the tree`);
        const blob = (await git(["hash-object", "-w", "--stdin"], { cwd: repo, input: Buffer.from(f.content, "base64") })).trim();
        await git(["update-index", "--add", "--cacheinfo", `${f.mode & 0o111 ? "100755" : "100644"},${blob},${f.path}`], { cwd: repo, env });
      }
      got = (await git(["write-tree"], { cwd: repo, env })).trim();
    } finally {
      rmSync(index, { force: true });
    }
    if (got !== push.treeId) throw new Error(`invalid: the pushed source hashes to ${got.slice(0, 12)}, not ${push.treeId.slice(0, 12)}`);
    await git(["update-ref", `refs/pixie/trees/${push.treeId}`, push.treeId], { cwd: repo });
    this.writeMeta(project, { treeId: push.treeId, gitTree: push.gitTree, usedAt: this.d.now() });
    return { stored: true };
  }

  /** A checkout of the tree: a directory whose git objects come from the cache, so a VM sync can pack from it. */
  async checkout(project: string, _envKey: string, treeId: string): Promise<SourceCheckout> {
    const repo = this.repo(project);
    const m = this.meta(project, treeId);
    if (!m || !(await this.complete(repo, treeId))) throw missing(`the executor no longer holds tree ${treeId.slice(0, 12)} of ${project}; run env_up again to send it`);
    const dir = join(this.d.root, "checkouts", project, treeId);
    if (!existsSync(join(dir, ".git"))) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      await git(["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, ".git", "objects", "info", "alternates"), `${join(repo, "objects")}\n`);
      await git(["read-tree", "--reset", "-u", treeId], { cwd: dir });
    }
    this.writeMeta(project, { ...m, usedAt: this.d.now() });
    return { dir, treeId };
  }

  /** The tree of a project used most recently, whose spec the executor's sync plan reads when the profile has none. */
  /**
   * Deletes the source of every project whose name starts with `prefix`: its objects and its checkouts. For an
   * organization's projects, named `<organization>.<project>`, when its account is deleted. Returns how many.
   */
  purge(prefix: string): number {
    if (!prefix.endsWith(".") || prefix.includes("/")) throw new Error(`refusing to delete source under ${JSON.stringify(prefix)}`);
    let n = 0;
    for (const name of existsSync(this.d.root) ? readdirSync(this.d.root) : []) {
      if (!name.startsWith(prefix) || !name.endsWith(".git")) continue;
      rmSync(join(this.d.root, name), { recursive: true, force: true });
      rmSync(join(this.d.root, "checkouts", name.slice(0, -".git".length)), { recursive: true, force: true });
      n++;
    }
    return n;
  }

  latest(project: string): string | null {
    const dir = join(this.repo(project), "pixie-trees");
    const metas = (existsSync(dir) ? readdirSync(dir) : []).map((f) => this.meta(project, f.replace(/\.json$/, ""))).filter((m): m is TreeMeta => !!m);
    return metas.sort((a, b) => b.usedAt - a.usedAt)[0]?.treeId ?? null;
  }

  /** Drops trees unused for 7 days that no environment serves, with their checkouts and unreachable objects. */
  async prune(): Promise<string[]> {
    const served = (await this.d.served?.()) ?? new Set<string>();
    const dropped: string[] = [];
    if (!existsSync(this.d.root)) return dropped;
    for (const name of readdirSync(this.d.root).filter((n) => n.endsWith(".git"))) {
      const project = name.slice(0, -4);
      const repo = this.repo(project);
      const dir = join(repo, "pixie-trees");
      for (const f of existsSync(dir) ? readdirSync(dir) : []) {
        const m = this.meta(project, f.replace(/\.json$/, ""));
        if (!m || served.has(m.treeId) || this.d.now() - m.usedAt < TREE_KEEP_MS) continue;
        await git(["update-ref", "-d", `refs/pixie/trees/${m.treeId}`], { cwd: repo }).catch(() => {});
        rmSync(join(dir, f), { force: true });
        rmSync(join(this.d.root, "checkouts", project, m.treeId), { recursive: true, force: true });
        dropped.push(m.treeId);
      }
      if (dropped.length) await git(["-c", "gc.reflogExpire=now", "gc", "-q", "--prune=now"], { cwd: repo }).catch(() => {});
    }
    return dropped;
  }
}
