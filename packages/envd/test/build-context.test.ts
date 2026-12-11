/**
 * Build contexts (design §5.7 Contexts, Part 3 C.3), against real git: the builder fetches the commit,
 * envd packs only the objects it lacks from a blobless or shallow clone, and inline files are
 * content-addressed.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ContextError, materialize } from "../src/agent/build/context.js";
import { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import type { InlineFile } from "../src/protocol/images.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=e@x", "-c", "user.name=e", ...a], { cwd }).toString().trim();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const files = (dir: string, base = ""): string[] => readdirSync(join(dir, base), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(dir, join(base, e.name)) : [join(base, e.name)])).sort();

/** A worktree's tree id with its dirty edits, as envd's fingerprint writes it. */
const dirtyTree = (wt: string) => {
  const idx = join(mkdtempSync(join(tmpdir(), "ctx-idx-")), "index");
  writeFileSync(idx, readFileSync(join(wt, ".git/index")));
  execFileSync("git", ["add", "-A"], { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: idx } });
  return execFileSync("git", ["write-tree"], { cwd: wt, env: { ...process.env, GIT_INDEX_FILE: idx } }).toString().trim();
};

let root: string;
let origin: string;
let head: string;
let first: string;
const logs: string[] = [];
const host = () => ({ root: mkdtempSync(join(root, "builder-")), log: (m: string) => logs.push(m) });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ctx-"));
  origin = join(root, "origin");
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  git(origin, "config", "uploadpack.allowFilter", "true");
  for (let i = 1; i <= 3; i++) {
    // Random content, so a pack of the whole tree can't compress below the one-edit bound.
    writeFileSync(join(origin, `f${i}.txt`), randomBytes(3000).toString("hex"));
    execFileSync("mkdir", ["-p", join(origin, "svc")]);
    writeFileSync(join(origin, "svc", `s${i}.ts`), `export const v = ${i};\n`);
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", `c${i}`);
  }
  head = git(origin, "rev-parse", "HEAD");
  first = git(origin, "rev-parse", "HEAD~2");
});

describe("git contexts (IMG-16, IMG-17)", { timeout: 30_000 }, () => {
  it.each(["--filter=blob:none", "--depth=1"])("from a %s clone with a dirty edit: fetches the commit, sends only the edit, and archives the dirty tree", async (flag) => {
    const wt = join(root, `wt${flag.replace(/\W/g, "")}`);
    execFileSync("git", ["clone", "-q", flag, `file://${origin}`, wt]);
    writeFileSync(join(wt, "svc/s1.ts"), "export const v = 'dirty';\n");
    writeFileSync(join(wt, "new.txt"), "untracked\n");
    const tree = dirtyTree(wt);
    const dest = join(root, `out${flag.replace(/\W/g, "")}`);
    const r = await materialize({ git: { url: `file://${origin}`, commit: head, tree, localRepo: wt } }, dest, host());
    expect(files(dest)).toEqual(["f1.txt", "f2.txt", "f3.txt", "new.txt", "svc/s1.ts", "svc/s2.ts", "svc/s3.ts"]);
    expect(readFileSync(join(dest, "svc/s1.ts"), "utf8")).toBe("export const v = 'dirty';\n");
    // Two new blobs and the trees on their path, never the 18 KB of files the commit already has.
    expect(r.packBytes).toBeGreaterThan(0);
    expect(r.packBytes).toBeLessThan(1500);
  });

  it("refuses a tree named by an abbreviated id, which could resolve to any object the mirror or localRepo holds (design §14.5)", async () => {
    const tree = git(origin, "rev-parse", "HEAD^{tree}");
    await expect(materialize({ git: { tree: tree.slice(0, 4), localRepo: origin } }, join(root, "short"), host())).rejects.toThrow(/full object id/);
    await expect(materialize({ git: { tree: "HEAD", localRepo: origin } }, join(root, "short2"), host())).rejects.toThrow(/full object id/);
  });

  it("archives only the request's paths", async () => {
    const dest = join(root, "paths");
    await materialize({ git: { url: `file://${origin}`, commit: head, tree: git(origin, "rev-parse", "HEAD^{tree}"), paths: ["svc"] } }, dest, host());
    expect(files(dest)).toEqual(["svc/s1.ts", "svc/s2.ts", "svc/s3.ts"]);
  });

  it("with no url, packs the whole tree once from localRepo", async () => {
    const h = host();
    const tree = git(origin, "rev-parse", "HEAD^{tree}");
    const r = await materialize({ git: { tree, localRepo: origin } }, join(root, "nourl"), h);
    expect(r.packBytes).toBeGreaterThan(100);
    expect(files(join(root, "nourl"))).toHaveLength(6);
    // The mirror holds it now: the next build of the same tree sends nothing.
    expect((await materialize({ git: { tree, localRepo: origin } }, join(root, "nourl2"), h)).packBytes).toBe(0);
  });

  it("with no url, a later build of a one-file change sends only the difference, against the tree the builder holds (BLD-10)", async () => {
    const h = host();
    const wt = join(root, "one-file");
    execFileSync("git", ["clone", "-q", `file://${origin}`, wt]);
    const first = await materialize({ git: { tree: dirtyTree(wt), commit: head, localRepo: wt } }, join(root, "one-file-1"), h);
    expect(first.packBytes).toBeGreaterThan(9000);
    writeFileSync(join(wt, "svc/s2.ts"), "export const v = 'edited';\n");
    const second = await materialize({ git: { tree: dirtyTree(wt), commit: head, localRepo: wt } }, join(root, "one-file-2"), h);
    // One blob and the two trees on its path, never the 18 KB of random files the first tree carried.
    expect(second.packBytes).toBeGreaterThan(0);
    expect(second.packBytes).toBeLessThan(1500);
    expect(readFileSync(join(root, "one-file-2/svc/s2.ts"), "utf8")).toBe("export const v = 'edited';\n");
    expect(files(join(root, "one-file-2"))).toEqual(files(join(root, "one-file-1")));
  });

  it("falls back to the whole tree when localRepo lacks the commit the builder fetched (a shallow clone past it)", async () => {
    const wt = join(root, "shallow-newer");
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${origin}`, wt]);
    writeFileSync(join(wt, "f1.txt"), "edited\n");
    const tree = dirtyTree(wt);
    logs.length = 0;
    const dest = join(root, "fallback");
    await materialize({ git: { url: `file://${origin}`, commit: first, tree, localRepo: wt } }, dest, host());
    expect(readFileSync(join(dest, "f1.txt"), "utf8")).toBe("edited\n");
    expect(logs.join("\n")).toMatch(/packing against .* failed .*sending the whole tree/);
  });

  it("ends as a context error when the builder lacks the tree and nothing can send it", async () => {
    await expect(materialize({ git: { url: `file://${origin}`, commit: head, tree: "1".repeat(40) } }, join(root, "none"), host()))
      .rejects.toThrow(ContextError);
    await expect(materialize({ git: { url: `file://${root}/no-such-repo`, commit: head, tree: git(origin, "rev-parse", "HEAD^{tree}") } }, join(root, "none2"), host()))
      .rejects.toThrow(/lacks objects of tree/);
  });

  it("names no path when packing the whole tree from localRepo fails, since a build's error reaches the control plane (SEAM-10)", async () => {
    const notRepo = join(root, "not-a-repo");
    mkdirSync(notRepo, { recursive: true });
    const err = await materialize({ git: { tree: git(origin, "rev-parse", "HEAD^{tree}"), localRepo: notRepo } }, join(root, "none3"), host()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ContextError);
    expect((err as Error).message).toMatch(/couldn't pack tree [0-9a-f]{40} from the request's localRepo/);
    expect((err as Error).message).not.toContain(notRepo);
  });

  it("lets git index-pack verify the objects: a blob whose content doesn't hash to its name never satisfies the tree", async () => {
    const bad = join(root, "tampered");
    execFileSync("git", ["clone", "-q", `file://${origin}`, bad]);
    writeFileSync(join(bad, "svc/s1.ts"), "honest\n");
    const tree = dirtyTree(bad);
    const blob = execFileSync("git", ["hash-object", "-w", "svc/s1.ts"], { cwd: bad }).toString().trim();
    // Swap the loose object's bytes for another blob's, keeping its name.
    const path = join(bad, ".git/objects", blob.slice(0, 2), blob.slice(2));
    const evil = execFileSync("sh", ["-c", "printf 'evil\\n' | git hash-object -w --stdin"], { cwd: bad }).toString().trim();
    execFileSync("chmod", ["u+w", path]);
    writeFileSync(path, readFileSync(join(bad, ".git/objects", evil.slice(0, 2), evil.slice(2))));
    const dest = join(root, "tampered-out");
    const err = await materialize({ git: { url: `file://${origin}`, commit: head, tree, localRepo: bad } }, dest, host()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ContextError);
    // A build's error reaches the control plane, which never stores a path (SEAM-10).
    expect((err as Error).message).not.toContain(bad);
    expect(existsSync(join(dest, "svc/s1.ts"))).toBe(false);
  });

  it("ends the build as infrastructure/context_unavailable when the context can't be materialized", async () => {
    const b = new LocalImageBuilder({ root: join(root, "lb"), recordsDir: join(root, "lb-records"), run: async () => ({ code: 1, stdout: "", stderr: "", truncated: false }), secrets: async () => null });
    const ended = await b.build({ buildId: "bld_ctx", requestHash: "h", region: "local", secrets: {}, sshKeys: {}, request: {
      project: "shop", output: { load: { ref: "rbb/x:1" } }, context: { git: { url: `file://${origin}`, commit: head, tree: "1".repeat(40) } },
      dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 60 } }, { log: () => {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() });
    expect(ended).toMatchObject({ outcome: "infrastructure", reason: "context_unavailable", detail: expect.stringMatching(/lacks objects of tree 1{40}/) });
  });
});

describe("inline files", () => {
  const file = (path: string, content: string, mode: InlineFile["mode"] = "100644"): InlineFile => ({ path, mode, sha256: sha(content), content: Buffer.from(content).toString("base64") });

  it("writes them over the tree with their modes and links, and caches each by hash", async () => {
    const h = host();
    const dest = join(root, "inline");
    await materialize({ git: { tree: git(origin, "rev-parse", "HEAD^{tree}"), localRepo: origin }, files: [file("f1.txt", "over\n"), file("bin/run", "#!/bin/sh\n", "100755"), file("link", "f2.txt", "120000")] }, dest, h);
    expect(readFileSync(join(dest, "f1.txt"), "utf8")).toBe("over\n");
    expect(statSync(join(dest, "bin/run")).mode & 0o777).toBe(0o755);
    expect(readlinkSync(join(dest, "link"))).toBe("f2.txt");
    // Sent by hash alone the second time.
    const { content: _, ...byHash } = file("Dockerfile.extra", "FROM x\n");
    await materialize({ files: [file("Dockerfile.extra", "FROM x\n")] }, join(root, "inline2"), h);
    await materialize({ files: [byHash] }, join(root, "inline3"), h);
    expect(readFileSync(join(root, "inline3/Dockerfile.extra"), "utf8")).toBe("FROM x\n");
  });

  it.each<[string, InlineFile]>([
    ["content that doesn't match its hash", { path: "a", mode: "100644", sha256: sha("x"), content: Buffer.from("y").toString("base64") }],
    ["a hash the builder doesn't hold", { path: "a", mode: "100644", sha256: sha("never sent") }],
    ["a path outside the context", { path: "../escape", mode: "100644", sha256: sha("x"), content: Buffer.from("x").toString("base64") }],
  ])("refuses %s", async (_n, f) => {
    await expect(materialize({ files: [f] }, join(mkdtempSync(join(root, "bad-"))), host())).rejects.toThrow(ContextError);
  });
});
