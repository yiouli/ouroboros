import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ObjectCache, TREE_KEEP_MS } from "../src/agent/object-cache.js";
import { GitWorkspace } from "../src/agent/source.js";
import type { SourcePushHeader } from "../src/protocol/live.js";
import { pushSource } from "../src/local/source-push.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

/** The object types in a pack, by indexing it on its own. */
function packTypes(pack: Buffer): Record<string, number> {
  if (!pack.length) return {};
  const dir = mkdtempSync(join(tmpdir(), "pixie-pk-"));
  writeFileSync(join(dir, "p.pack"), pack);
  g(dir, "init", "-q");
  g(dir, "index-pack", join(dir, "p.pack"));
  const out: Record<string, number> = {};
  for (const line of g(dir, "verify-pack", "-v", join(dir, "p.idx")).split("\n")) {
    const t = / (blob|tree|commit|tag) /.exec(line)?.[1];
    if (t) out[t] = (out[t] ?? 0) + 1;
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

describe("hosted source delivery (design §9.4)", () => {
  const root = mkdtempSync(join(tmpdir(), "pixie-src-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const wt = join(root, "wt");
  g(root, "init", "-q", "--bare", "-b", "main", origin);
  g(root, "clone", "-q", origin, wt);
  mkdirSync(join(wt, "a", "b"), { recursive: true });
  writeFileSync(join(wt, "a", "b", "c.txt"), "one\n");
  writeFileSync(join(wt, "README.md"), "hello\n");
  for (let i = 0; i < 20; i++) writeFileSync(join(wt, `f${i}.txt`), `file ${i}\n`.repeat(50));
  writeFileSync(join(wt, ".gitignore"), ".env\n");
  writeFileSync(join(wt, ".env"), "TOKEN=abc\n");
  g(wt, "add", "-A");
  g(wt, "commit", "-q", "-m", "first");
  g(wt, "push", "-q", "origin", "main");
  g(wt, "remote", "set-head", "origin", "main");

  const ws = new GitWorkspace();
  let now = 1_800_000_000_000;
  const packs: { header: SourcePushHeader; pack: Buffer }[] = [];
  const cache = (name = "cache") => new ObjectCache({ root: join(root, name), now: () => now });
  const rpcOf = (c: ObjectCache) => ({
    sourceKnown: (p: string, cands: string[]) => c.sourceKnown(p, cands),
    pushSource: (p: string, h: SourcePushHeader, pack: Uint8Array) => { packs.push({ header: h, pack: Buffer.from(pack) }); return c.pushSource(p, h, pack); },
  });
  const push = async (c: ObjectCache, lastPushed?: string) => {
    const fp = await ws.fingerprint(wt, [".env"]);
    return { fp, r: await pushSource(rpcOf(c), { project: "hello", worktree: wt, treeId: fp.treeId, gitTree: fp.gitTree!, shipIgnored: [".env"], ...(lastPushed ? { lastPushed } : {}) }) };
  };

  it("RLY-10: a one-file change pushes one blob plus its path's trees, and ship_ignored files inline", async () => {
    const c = cache();
    const first = await push(c);
    expect(first.r.pushed).toBe(true);
    expect(packTypes(packs.at(-1)!.pack).blob).toBe(23);
    expect(packs.at(-1)!.header.ignored).toEqual([{ path: ".env", mode: 0o644, content: Buffer.from("TOKEN=abc\n").toString("base64") }]);
    // Nothing changed: the executor holds the tree, and nothing is sent.
    expect((await push(c, first.fp.treeId)).r).toMatchObject({ pushed: false, bytes: 0 });
    writeFileSync(join(wt, "a", "b", "c.txt"), "two\n");
    const second = await push(c, first.fp.treeId);
    expect(second.r.pushed).toBe(true);
    // One blob, and the trees on its path: a/b, a and the root.
    expect(packTypes(packs.at(-1)!.pack)).toEqual({ blob: 1, tree: 3 });
    const co = await c.checkout("hello", "key", second.fp.treeId);
    expect(readFileSync(join(co.dir, "a", "b", "c.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(co.dir, ".env"), "utf8")).toBe("TOKEN=abc\n");
    expect(g(co.dir, "rev-list", "--objects", second.fp.treeId).split("\n").length).toBeGreaterThan(20);
    g(wt, "checkout", "-q", "--", "a/b/c.txt");
  });

  it("RLY-10: the executor checks the tree id before acknowledging a push", async () => {
    const c = cache("cache-check");
    const fp = await ws.fingerprint(wt, [".env"]);
    const header = { treeId: fp.treeId, gitTree: fp.gitTree!, ignored: [{ path: ".env", mode: 0o644, content: Buffer.from("TOKEN=forged\n").toString("base64") }] };
    const { packMissing } = await import("../src/local/source-push.js");
    const { pack } = await packMissing(wt, fp.gitTree!, []);
    await expect(c.pushSource("hello", header, pack)).rejects.toThrow(/hashes to/);
    await expect(c.checkout("hello", "k", fp.treeId)).rejects.toMatchObject({ error: { code: "source_missing" } });
    await expect(c.pushSource("hello", { ...header, ignored: [] }, pack.subarray(0, 40))).rejects.toThrow();
  });

  it("RLY-11: trees no environment serves are pruned after 7 days; a lost tree fails with source_missing until the next push", async () => {
    const c = cache();
    writeFileSync(join(wt, "f1.txt"), "pruned soon\n");
    const { fp } = await push(c);
    const keep = await ws.fingerprint(wt, []);
    await c.checkout("hello", "k", fp.treeId);
    // Seven days, by the clock: one second short of them the tree stays, two seconds later it goes.
    expect(TREE_KEEP_MS).toBe(7 * 86_400_000);
    now += 7 * 86_400_000 - 1000;
    expect(await c.prune()).toEqual([]);
    now += 2000;
    expect(await c.prune()).toContain(fp.treeId);
    await expect(c.checkout("hello", "k", fp.treeId)).rejects.toMatchObject({ error: { code: "source_missing" } });
    const again = await push(c);
    expect(again.r.pushed).toBe(true);
    expect((await c.checkout("hello", "k", fp.treeId)).treeId).toBe(fp.treeId);
    // A tree an environment serves is kept whatever its age.
    const served = new ObjectCache({ root: join(root, "cache"), now: () => now + 30 * 86_400_000, served: async () => new Set([fp.treeId]) });
    expect(await served.prune()).not.toContain(fp.treeId);
    expect(keep.treeId).toBeTruthy();
    g(wt, "checkout", "-q", "--", "f1.txt");
  });
});
