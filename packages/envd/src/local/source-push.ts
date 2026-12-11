/**
 * The first hop of hosted source delivery (design §9.4): before an `up` with a tree the environment isn't serving,
 * the local API asks the executor which of a few candidate trees it holds (the environment's served tree, the last
 * tree this machine pushed, and the trees of the default branch's recent commits), then sends a pack of the new tree's
 * objects in none of them, plus the spec's ship_ignored files, with the base commit. A one-file change sends one blob
 * and the trees on its path.
 */
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HostedRpc, IgnoredFile, SourcePushHeader } from "../protocol/live.js";

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function run(args: string[], cwd: string, input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", reject);
    // A git that exits before reading all its input reports why itself.
    child.stdin.on("error", () => {});
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]}: ${Buffer.concat(err).toString().trim()}`))));
    child.stdin.end(input ?? "");
  });
}

export interface PushInput {
  project: string;
  worktree: string;
  treeId: string;
  gitTree: string;
  shipIgnored: string[];
  /** The tree the environment serves now, if any. */
  served?: string | null;
  /** The last tree this machine pushed for the project. */
  lastPushed?: string | null;
}

export interface PushResult { pushed: boolean; known: string[]; objects: number; bytes: number }

/** The trees of the default branch's last commits, newest first: what an executor fetching it, or an earlier push, holds. */
async function defaultBranchTrees(worktree: string, n = 20): Promise<string[]> {
  const out = await run(["log", `--max-count=${n}`, "--format=%T", "refs/remotes/origin/HEAD"], worktree).catch(() => Buffer.alloc(0));
  return out.toString().split("\n").filter((t) => OID.test(t));
}

/** The pack of `tree`'s objects not reachable from any of `known`, and how many objects it holds. */
export async function packMissing(worktree: string, tree: string, known: string[]): Promise<{ pack: Buffer; objects: number }> {
  const list = (await run(["rev-list", "--objects", tree, ...(known.length ? ["--not", ...known] : [])], worktree)).toString();
  const ids = list.split("\n").map((l) => l.split(" ")[0]!).filter((x) => OID.test(x));
  if (!ids.length) return { pack: Buffer.alloc(0), objects: 0 };
  return { pack: await run(["pack-objects", "-q", "--stdout"], worktree, `${ids.join("\n")}\n`), objects: ids.length };
}

export async function pushSource(rpc: Pick<HostedRpc, "sourceKnown" | "pushSource">, i: PushInput): Promise<PushResult> {
  const candidates = [...new Set([i.treeId, i.served, i.lastPushed, ...(await defaultBranchTrees(i.worktree))].filter((t): t is string => !!t && OID.test(t)))];
  const known = await rpc.sourceKnown(i.project, candidates);
  if (known.includes(i.treeId)) return { pushed: false, known, objects: 0, bytes: 0 };
  // Trees only: rev-list leaves out what a tree reaches.
  const { pack, objects } = await packMissing(i.worktree, i.gitTree, known.filter((k) => k !== i.treeId));
  const ignored: IgnoredFile[] = [];
  for (const path of i.shipIgnored) {
    const p = join(i.worktree, path);
    const st = await stat(p).catch(() => null);
    if (st?.isFile()) ignored.push({ path, mode: st.mode & 0o111 ? 0o755 : 0o644, content: (await readFile(p)).toString("base64") });
  }
  const header: SourcePushHeader = { treeId: i.treeId, gitTree: i.gitTree, ignored };
  await rpc.pushSource(i.project, header, pack);
  return { pushed: true, known, objects, bytes: pack.length };
}
