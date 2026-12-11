/**
 * An environment VM's sync as git (design §9.4 To an environment's VM): the VM keeps a mirror of the
 * project's objects and is sent a pack of only the tree's objects it lacks, which it checks out with `git read-tree -mu`, so a one-file
 * change sends one blob and the trees on its path.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { jobError } from "../../protocol/jobs.js";
import type { ExecResult, SourceSnapshot } from "../../protocol/types.js";
import { shq } from "../compose-stack.js";

type Run = (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<ExecResult>;

export interface GitSyncHost {
  /** A command on this machine. */
  local: Run;
  /** A command on the VM. */
  remote: Run;
  /** Runs `argv` on the VM with `file`, on this machine, as its stdin. */
  remoteFromFile(argv: string[], file: string): Promise<ExecResult>;
}

/** The VM's mirror and index for an env whose checkout is `root`. */
export function vmGitPaths(root: string): { mirror: string; index: string } {
  const dir = posix.dirname(root);
  return { mirror: posix.join(dir, "source.git"), index: posix.join(dir, "source.index") };
}

/** sync.exclude, rsync-style, as non-cone sparse-checkout patterns: `dir/` any such directory, `*.ext` any such file, anything else a path from the root. */
export function sparsePatterns(exclude: string[]): string[] {
  return ["/*", ...exclude.map((p) => (p.endsWith("/") || p.startsWith("*") ? `!${p}` : `!/${p.replace(/^\/+/, "")}`))];
}

/**
 * Syncs `src.treeId` into `root` on the VM. Returns the bytes of the pack sent, 0 when the VM held every object.
 * The worktree's repository holds the tree's objects: fingerprinting wrote them with a temporary index.
 */
export async function gitSync(h: GitSyncHost, src: SourceSnapshot, root: string): Promise<{ bytes: number }> {
  for (const f of src.shipIgnored) {
    if (!existsSync(join(src.worktree, f))) {
      throw jobError("policy", `sync.ship_ignored lists ${f}, which isn't in the worktree`, { retryable: false, needsHuman: `create ${f} in the worktree, or take it out of the spec's sync.ship_ignored` });
    }
  }
  const { mirror, index } = vmGitPaths(root);
  const must = async (r: Promise<ExecResult>, what: string, retryable = true) => {
    const res = await r;
    if (res.code !== 0) throw jobError("host_lost", `${what} failed: ${(res.stderr || res.stdout).trim().split("\n").slice(-3).join(" ")}`, { retryable });
    return res.stdout.trim();
  };
  const git = (...args: string[]) => h.local(["git", "-C", src.worktree, ...args], { timeoutMs: 10 * 60_000 });

  // The mirror, and the tree the VM last checked out, which the pack can leave out.
  const last = await must(h.remote(["sh", "-c", `m=$1; [ -f "$m/HEAD" ] || git init -q --bare "$m"; git -C "$m" rev-parse -q --verify 'refs/pixie/last^{tree}' || true`, "sh", mirror], { timeoutMs: 120_000 }), "preparing the VM's git mirror");

  // Objects of the tree not reachable from the last tree, packed on this machine.
  const known = /^[0-9a-f]{40,64}$/.test(last) && (await git("cat-file", "-e", last)).code === 0 ? [`${last}^{tree}`] : [];
  const tmp = await mkdtemp(join(tmpdir(), "pixie-pack-"));
  let bytes = 0;
  try {
    const pack = join(tmp, "objects.pack");
    await must(h.local(["sh", "-c", 'wt=$1 out=$2; shift 2; git -C "$wt" rev-list --objects "$@" | git -C "$wt" pack-objects -q --stdout > "$out"',
      "sh", src.worktree, pack, src.treeId, ...(known.length ? ["--not", ...known] : [])], { timeoutMs: 30 * 60_000 }), "packing the tree's objects", false);
    bytes = (await stat(pack)).size;
    // An empty pack still has its header and checksum: 32 bytes.
    if (bytes > 32) await must(h.remoteFromFile(["git", "-C", mirror, "index-pack", "--stdin"], pack), "sending the pack to the VM");
    else bytes = 0;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  // Check the tree out, writing only changed files, and check the index against the tree id.
  const sparse = sparsePatterns(src.exclude).map(shq).join(" ");
  await must(h.remote(["sh", "-c", [
    'm=$1 r=$2 idx=$3 t=$4; mkdir -p "$r" "$m/info"',
    `git -C "$m" config core.sparseCheckout true; printf '%s\\n' ${sparse} > "$m/info/sparse-checkout"`,
    'export GIT_DIR="$m" GIT_WORK_TREE="$r" GIT_INDEX_FILE="$idx"',
    // A first checkout, or one a file the stack wrote stands in the way of, writes the whole tree.
    'if [ ! -f "$idx" ] || ! git read-tree -m -u "$t" 2>/dev/null; then git read-tree --reset -u "$t" || exit 1; fi',
    'got=$(git write-tree); [ "$got" = "$t" ] || { echo "the checkout\'s index is $got, not the tree $t" >&2; exit 3; }',
    'git update-ref refs/pixie/last "$t"',
  ].join("\n"), "sh", mirror, root, index, src.treeId], { timeoutMs: 30 * 60_000 }), `checking out tree ${src.treeId.slice(0, 12)}`);
  return { bytes };
}
