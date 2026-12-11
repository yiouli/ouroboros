/**
 * Build contexts on the builder (design §5.7 Contexts, §9.4 To the builder). A git context is
 * materialized in three steps: the builder fetches `url` at `commit` into its mirror; the objects of
 * `tree` it still lacks are packed from `localRepo` and verified by `git index-pack`; and the tree's
 * `paths` are archived out, with the inline files written over them. Inline files are content-addressed
 * and cached, so a file the builder holds is sent by hash alone.
 *
 * Everything that touches the builder's state runs as a command through the host, so the same code
 * serves the local builder and the builder VM, where each command crosses SSH over SSM.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { normalize } from "node:path";
import { posix } from "node:path";
import { FULL_OBJECT_ID, type ContextSource, type InlineFile } from "../../protocol/images.js";
import type { ExecResult } from "../../protocol/types.js";

/** A context that can't be materialized: the build ends as infrastructure/context_unavailable. */
export class ContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextError";
  }
}

type Run = (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<ExecResult>;

export interface ContextHost {
  /** The builder's state directory: git/<sha(url)>.git mirrors and files/<sha256>. */
  root: string;
  log: (msg: string) => void;
  /** Runs a command on the builder. Default: on this machine. */
  run?: Run;
  /** The command, run from this machine, that feeds its stdin to `git index-pack --stdin` in the builder's mirror. */
  indexPack?: (mirror: string) => string[];
}

/** Inline contexts hold at most this much in total (design §5.7). */
export const MAX_INLINE_BYTES = 8 * 1024 * 1024;
/** How many recently materialized trees a mirror remembers, as bases the next pack can leave out. */
const RECENT_TREES = 8;

/** What materializing a context sent to the builder: the pack and the inline files' content. */
export interface Materialized { packBytes: number; inlineBytes: number }

/** Writes the context into `dest`, which must not exist yet. */
export async function materialize(src: ContextSource, dest: string, host: ContextHost): Promise<Materialized> {
  const run = host.run ?? localRun;
  const sh = async (script: string, args: string[], what: string, opts: { stdin?: string } = {}) => {
    const r = await run(["bash", "-c", `set -eo pipefail; ${script}`, "bash", ...args], { timeoutMs: 30 * 60_000, ...opts });
    if (r.code !== 0) throw new ContextError(`${what} failed: ${r.stderr.trim().split("\n").slice(-3).join(" ") || `exit ${r.code}`}`);
    return r.stdout;
  };
  await sh(`mkdir -p "$1"`, [dest], "creating the context directory");
  let packBytes = 0;
  if ("git" in src) {
    const g = src.git;
    if (!FULL_OBJECT_ID.test(g.tree)) throw new ContextError(`a git context names its tree by its full object id, not ${JSON.stringify(g.tree)}`);
    const mirror = posix.join(host.root, "git", `${sha256(g.url ?? `local:${g.localRepo ?? ""}`)}.git`);
    await sh(`[ -f "$1/HEAD" ] || { mkdir -p "$(dirname "$1")"; git init -q --bare "$1"; }`, [mirror], "creating the builder's mirror");
    if (g.url && g.commit && !(await has(run, mirror, g.commit))) {
      const f = await run(["git", "-C", mirror, "fetch", "-q", "--depth=1", g.url, g.commit], { timeoutMs: 30 * 60_000 });
      host.log(f.code === 0 ? `fetched ${g.commit.slice(0, 12)} from ${g.url}` : `the builder couldn't fetch ${g.commit.slice(0, 12)}: ${f.stderr.trim().split("\n").pop()}`);
    }
    if ((await missing(run, mirror, g.tree)).length) {
      if (!g.localRepo) throw new ContextError(`the builder lacks objects of tree ${g.tree} and the request names no localRepo to pack them from`);
      packBytes = await sendPack(g.localRepo, mirror, g.tree, await bases(run, mirror, g.localRepo, g.commit), host);
      const left = await missing(run, mirror, g.tree);
      if (left.length) throw new ContextError(`tree ${g.tree} is still missing ${left.length} objects after the pack, e.g. ${left[0]}`);
    }
    await sh(`m=$1 t=$2 d=$3; shift 3; git -C "$m" archive --format=tar "$t" "$@" | tar -x -C "$d"`, [mirror, g.tree, dest, ...(g.paths?.length ? ["--", ...g.paths] : [])], `git archive of ${g.tree}`);
    // Remembered, with a ref so the mirror keeps its objects: the next pack leaves out what this tree holds.
    await sh(`m=$1 t=$2 n=$3; git -C "$m" update-ref "refs/pixie/trees/$t" "$t"; f="$m/pixie-trees"
      { echo "$t"; [ -f "$f" ] && grep -vx "$t" "$f" || true; } > "$f.tmp"
      head -n "$n" "$f.tmp" > "$f.new"; tail -n +"$((n + 1))" "$f.tmp" | while read -r old; do git -C "$m" update-ref -d "refs/pixie/trees/$old"; done
      mv "$f.new" "$f"; rm -f "$f.tmp"`, [mirror, g.tree, String(RECENT_TREES)], "recording the tree");
  }
  const inlineBytes = await writeInline(src.files ?? [], dest, host.root, run);
  return { packBytes, inlineBytes };
}

/**
 * Trees the builder holds that the pack can leave out: the commit's tree when the builder fetched the
 * commit, and the trees it materialized lately. Only those `localRepo` has too, or pack-objects refuses.
 */
async function bases(run: Run, mirror: string, localRepo: string, commit: string | undefined): Promise<string[]> {
  const out: string[] = [];
  if (commit && (await has(run, mirror, commit))) out.push(`${commit}^{tree}`);
  const recent = await run(["sh", "-c", `cat "$1/pixie-trees" 2>/dev/null || true`, "sh", mirror]);
  for (const t of recent.stdout.split("\n").filter((l) => /^[0-9a-f]{40,64}$/.test(l))) {
    if ((await localRun(["git", "-C", localRepo, "cat-file", "-e", `${t}^{tree}`])).code === 0) out.push(t);
  }
  return out;
}

/**
 * Packs the objects reachable from `tree` but from none of `bases` and streams them into the mirror's
 * `git index-pack`, whose hashes verify them. When the exclusion fails, as it can in a blobless or
 * shallow `localRepo`, the whole tree goes once instead (design Part 3 C.3).
 */
async function sendPack(localRepo: string, mirror: string, tree: string, bases: string[], host: ContextHost): Promise<number> {
  const index = host.indexPack?.(mirror) ?? ["git", "-C", mirror, "index-pack", "--stdin"];
  if (bases.length) {
    const thin = await pipePack(localRepo, index, `${tree}\n${bases.map((b) => `^${b}\n`).join("")}`);
    if (thin.ok) {
      host.log(`sent ${thin.bytes} bytes of objects for tree ${tree.slice(0, 12)} beyond ${bases.length} tree(s) the builder holds`);
      return thin.bytes;
    }
    host.log(`packing against the builder's trees failed (${thin.error}); sending the whole tree`);
  }
  const whole = await pipePack(localRepo, index, `${tree}\n`);
  if (!whole.ok) throw new ContextError(`couldn't pack tree ${tree} from the request's localRepo: ${whole.error.split(localRepo).join("<localRepo>")}`);
  host.log(`sent ${whole.bytes} bytes: the whole tree ${tree.slice(0, 12)}`);
  return whole.bytes;
}

function pipePack(localRepo: string, index: string[], revs: string): Promise<{ ok: true; bytes: number } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const pack = spawn("git", ["-C", localRepo, "pack-objects", "--revs", "--stdout", "-q"], { stdio: ["pipe", "pipe", "pipe"] });
    const idx = spawn(index[0]!, index.slice(1), { stdio: ["pipe", "ignore", "pipe"] });
    let bytes = 0;
    let err = "";
    pack.stdout.on("data", (c: Buffer) => (bytes += c.length));
    pack.stdout.pipe(idx.stdin);
    pack.stderr.on("data", (c) => (err += c));
    idx.stderr.on("data", (c) => (err += c));
    // pack-objects can exit before reading its revs (not a repository, say): a write to its closed stdin then
    // fails with EPIPE, which unhandled would take the whole process down.
    pack.stdin.on("error", (e) => (err += e.message));
    pack.stdin.end(revs);
    pack.on("error", (e) => (err += e.message));
    idx.on("error", (e) => (err += e.message));
    idx.stdin.on("error", (e) => (err += e.message));
    // Both must have exited: index-pack can finish before pack-objects reports its own exit.
    const exited = (p: typeof pack | typeof idx) => new Promise<number | null>((r) => p.on("close", (c) => r(c)));
    void Promise.all([exited(pack), exited(idx)]).then(([pc, ic]) => {
      if (pc === 0 && ic === 0) resolve({ ok: true, bytes });
      else resolve({ ok: false, error: err.trim().split("\n").pop() || `pack-objects exit ${pc}, index-pack exit ${ic}` });
    });
  });
}

/**
 * Writes inline files over the context. A file's content goes to the builder's cache under its sha256
 * once; a request that leaves the content out uses the cached copy. Returns the content bytes sent.
 */
async function writeInline(files: InlineFile[], dest: string, root: string, run: Run): Promise<number> {
  let sent = 0;
  const triplets: string[] = [];
  for (const f of files) {
    const rel = normalize(f.path);
    if (rel.startsWith("/") || rel === ".." || rel.startsWith("../")) throw new ContextError(`inline file ${f.path} is outside the context`);
    if (f.content !== undefined) {
      const data = Buffer.from(f.content, "base64");
      if (sha256(data) !== f.sha256) throw new ContextError(`inline file ${f.path} doesn't hash to ${f.sha256}`);
      if (data.length > MAX_INLINE_BYTES) throw new ContextError(`inline files exceed ${MAX_INLINE_BYTES} bytes`);
      const r = await run(["bash", "-c", `set -e; c="$1/files/$2"; [ -f "$c" ] && exit 0; mkdir -p "$1/files"; base64 -d > "$c.tmp"; mv "$c.tmp" "$c"; echo sent`, "bash", root, f.sha256], { stdin: f.content });
      if (r.code !== 0) throw new ContextError(`caching inline file ${f.path} failed: ${r.stderr.trim()}`);
      if (r.stdout.includes("sent")) sent += f.content.length;
    }
    triplets.push(rel, f.mode, f.sha256);
  }
  if (!triplets.length) return 0;
  const place = `set -e; root=$1 dest=$2 max=$3; shift 3; total=0
    while [ $# -gt 0 ]; do p=$1 m=$2 s=$3; shift 3; c="$root/files/$s"
      [ -f "$c" ] || { echo "inline file $p was sent by hash, and the builder doesn't hold $s" >&2; exit 4; }
      total=$((total + $(wc -c < "$c"))); [ "$total" -le "$max" ] || { echo "inline files exceed $max bytes" >&2; exit 5; }
      mkdir -p "$dest/$(dirname "$p")"; rm -f "$dest/$p"
      if [ "$m" = 120000 ]; then ln -s "$(cat "$c")" "$dest/$p"; else cp "$c" "$dest/$p"; if [ "$m" = 100755 ]; then chmod 755 "$dest/$p"; else chmod 644 "$dest/$p"; fi; fi
    done`;
  const r = await run(["bash", "-c", place, "bash", root, dest, String(MAX_INLINE_BYTES), ...triplets]);
  if (r.code !== 0) throw new ContextError(r.stderr.trim() || `writing inline files failed (exit ${r.code})`);
  return sent;
}

async function has(run: Run, repo: string, oid: string): Promise<boolean> {
  return (await run(["git", "-C", repo, "cat-file", "-e", `${oid}^{commit}`])).code === 0;
}

/** Objects of the tree the mirror lacks, the first 20; the tree itself when it is absent. Only the missing ones cross back. */
async function missing(run: Run, repo: string, tree: string): Promise<string[]> {
  const r = await run(["bash", "-c", `git -C "$1" cat-file -e "$2^{tree}" 2>/dev/null || { echo "?$2"; exit 0; }
    out=$(git -C "$1" rev-list --objects --missing=print "$2") || { echo "?$2"; exit 0; }
    printf '%s\\n' "$out" | grep -m 20 '^?' || true`, "bash", repo, tree]);
  if (r.code !== 0) return [tree];
  return r.stdout.split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1));
}

/** A command on this machine, for the local builder and for git in the worktree's repository. */
export function localRun(argv: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const p = spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const t = opts.timeoutMs ? setTimeout(() => p.kill("SIGKILL"), opts.timeoutMs) : null;
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("error", (e) => {
      if (t) clearTimeout(t);
      resolve({ code: 127, stdout, stderr: stderr + e.message, truncated: false });
    });
    p.on("close", (code) => {
      if (t) clearTimeout(t);
      resolve({ code: code ?? 1, stdout, stderr, truncated: false });
    });
    p.stdin.on("error", () => {});
    p.stdin.end(opts.stdin ?? "");
  });
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
