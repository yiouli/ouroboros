/**
 * The EC2 runtime's sync as git (design §9.4, increment 13), with real git on both ends: the "VM" is a
 * directory on this machine, and ssh runs its command here. A first sync sends the tree as one pack, a
 * one-file change sends only that blob and its trees, the checkout writes only changed files, skips
 * sync.exclude and hashes to the tree id.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GitWorkspace } from "../src/agent/source.js";
import type { ExecResult, SourceSnapshot } from "../src/protocol/types.js";
import { gitSync, sparsePatterns, vmGitPaths, type GitSyncHost } from "../src/runtime/ec2/git-sync.js";
import { SshSsmTransport, type LocalRunner } from "../src/runtime/ec2/ssh-ssm.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";

// Every case here runs real git: repositories, packs and checkouts take 2 to 4.5 s each while the whole suite runs, against a 5 s default;
// 30 s per case still fails one that hangs.
vi.setConfig({ testTimeout: 30_000 });

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env: { ...process.env, ...GIT_ENV } }).toString().trim();

/** A worktree with a large file git can't compress, so the whole tree is far over a one-file change. */
function worktree(): string {
  const wt = mkdtempSync(join(tmpdir(), "gitsync-wt-"));
  git(wt, "init", "-q", "-b", "main");
  mkdirSync(join(wt, "api"), { recursive: true });
  mkdirSync(join(wt, "node_modules/x"), { recursive: true });
  writeFileSync(join(wt, "api/index.ts"), "export const v = 1;\n");
  writeFileSync(join(wt, "api/old.ts"), "old\n");
  writeFileSync(join(wt, "blob.bin"), randomBytes(300 * 1024));
  writeFileSync(join(wt, "node_modules/x/index.js"), "vendored\n");
  writeFileSync(join(wt, ".gitignore"), ".env\n");
  writeFileSync(join(wt, ".env"), "SECRET_VALUE=hunter2-ship-ignored\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-qm", "init");
  return wt;
}

/** What the "VM" ran: each remote command, with its stdin. */
class Vm implements GitSyncHost {
  readonly remotes: { argv: string[]; stdin?: string }[] = [];
  private readonly real = new LocalTransport();
  local = (argv: string[], o?: { stdin?: string; timeoutMs?: number }) => this.real.run(argv, o);
  remote = (argv: string[], o?: { stdin?: string; timeoutMs?: number }) => {
    this.remotes.push({ argv, ...(o?.stdin !== undefined ? { stdin: o.stdin } : {}) });
    return this.real.run(argv, o);
  };
  remoteFromFile = (argv: string[], file: string) => {
    this.remotes.push({ argv });
    return this.real.run(["sh", "-c", 'f=$1; shift; exec "$@" < "$f"', "sh", file, ...argv]);
  };
}

async function snapshot(wt: string, o: Partial<SourceSnapshot> = {}): Promise<SourceSnapshot> {
  const fp = await new GitWorkspace().fingerprint(wt, o.shipIgnored ?? [".env"]);
  return { worktree: wt, treeId: fp.treeId, headSha: fp.headSha, dirty: fp.dirty, exclude: ["node_modules/"], shipIgnored: [".env"], ...o };
}

const vmRoot = () => join(mkdtempSync(join(tmpdir(), "gitsync-vm-")), "env_1", "src");

describe("the EC2 sync as git (design §9.4)", () => {
  it("sends the whole tree as one pack first, then only a one-file change's blob and trees, and checks the checkout against the tree id (GIT-2, GIT-4)", async () => {
    const wt = worktree();
    const root = vmRoot();
    const vm = new Vm();
    const first = await gitSync(vm, await snapshot(wt), root);
    expect(first.bytes).toBeGreaterThan(300 * 1024);
    expect(readFileSync(join(root, "api/index.ts"), "utf8")).toBe("export const v = 1;\n");
    // sync.exclude is skipped in the checkout, and the ship_ignored file is in it.
    expect(existsSync(join(root, "node_modules/x/index.js"))).toBe(false);
    expect(readFileSync(join(root, ".env"), "utf8")).toContain("hunter2-ship-ignored");
    const { mirror, index } = vmGitPaths(root);
    expect(execFileSync("git", ["--git-dir", mirror, "rev-parse", "refs/pixie/last"]).toString().trim()).toBe((await snapshot(wt)).treeId);

    // A one-file change, uncommitted: only its blob and the trees on its path cross.
    writeFileSync(join(wt, "api/index.ts"), "export const v = 2;\n");
    rmSync(join(wt, "api/old.ts"));
    const blobMtime = statSync(join(root, "blob.bin")).mtimeMs;
    const src = await snapshot(wt);
    const second = await gitSync(vm, src, root);
    expect(second.bytes).toBeGreaterThan(0);
    expect(second.bytes).toBeLessThan(2_000);
    expect(readFileSync(join(root, "api/index.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(existsSync(join(root, "api/old.ts"))).toBe(false);
    // read-tree -mu wrote only what changed.
    expect(statSync(join(root, "blob.bin")).mtimeMs).toBe(blobMtime);
    expect(execFileSync("git", ["--git-dir", mirror, "write-tree"], { env: { ...process.env, GIT_INDEX_FILE: index } }).toString().trim()).toBe(src.treeId);

    // The same tree again sends nothing.
    expect((await gitSync(vm, src, root)).bytes).toBe(0);
  });

  it("fails naming a ship_ignored file that doesn't exist, and never puts a ship_ignored file's content in a command (GIT-5)", async () => {
    const wt = worktree();
    const vm = new Vm();
    await expect(gitSync(vm, await snapshot(wt, { shipIgnored: [".env", "api/.env.local"] }), vmRoot())).rejects.toMatchObject({
      error: { code: "policy", message: "sync.ship_ignored lists api/.env.local, which isn't in the worktree", retryable: false },
    });
    expect(vm.remotes).toEqual([]);
    const ok = new Vm();
    await gitSync(ok, await snapshot(wt), vmRoot());
    expect(JSON.stringify(ok.remotes)).not.toContain("hunter2-ship-ignored");
  });

  it("refuses a checkout whose index doesn't hash to the tree id (GIT-2)", async () => {
    const wt = worktree();
    const src = await snapshot(wt);
    const vm = new Vm();
    const remote = vm.remote;
    // A VM whose read-tree writes another tree into the index, as a corrupt mirror would.
    vm.remote = (argv, o) => remote(argv[2]?.includes("write-tree") ? [...argv.slice(0, 2), argv[2]!.replace('git write-tree', 'echo 0000000000000000000000000000000000000000'), ...argv.slice(3)] : argv, o);
    await expect(gitSync(vm, src, vmRoot())).rejects.toMatchObject({ error: { message: expect.stringMatching(/the checkout's index is 0{40}, not the tree/) } });
  });

  it("maps sync.exclude onto sparse-checkout patterns", () => {
    expect(sparsePatterns(["node_modules/", "*.tsbuildinfo", "apps/web/.cache"])).toEqual(["/*", "!node_modules/", "!*.tsbuildinfo", "!/apps/web/.cache"]);
  });

  it("runs through the SSH transport: remote commands over ssh, and the pack fed to index-pack from a file", async () => {
    const wt = worktree();
    const root = vmRoot();
    const dir = mkdtempSync(join(tmpdir(), "gitsync-ssh-"));
    // ssh, here, runs its remote command on this machine.
    const real = new LocalTransport();
    const asVm = (argv: string[]) => (argv[0] === "ssh" ? ["bash", "-c", argv[argv.indexOf("--") + 1]!] : argv);
    const local: LocalRunner = {
      run: (argv, o) => (argv[0] === "sh" && argv[2]?.startsWith("f=$1") ? real.run([...argv.slice(0, 5), ...asVm(argv.slice(5))], o) : real.run(asVm(argv), o)) as Promise<ExecResult>,
    };
    const t = new SshSsmTransport({ instanceId: "i-1", region: "us-west-2", dir }, local);
    const r = await t.sync(await snapshot(wt), root);
    expect(r.bytes).toBeGreaterThan(300 * 1024);
    expect(readFileSync(join(root, "api/index.ts"), "utf8")).toBe("export const v = 1;\n");
  });
});

describe("a ship_ignored file through a whole bring-up (design §9.4)", () => {
  it("ships the file to the VM, and no job event, job record or log of the env holds its content (GIT-5)", async () => {
    const { COMPOSE, harness, SPEC } = await import("./fakes.js");
    const SECRET = "STRIPE_LIVE=sk_live_ship-ignored-content-0042";
    const wt = mkdtempSync(join(tmpdir(), "gitsync-env-"));
    git(wt, "init", "-q", "-b", "feat/login");
    const files: Record<string, string> = {
      "compose.env.yaml": SPEC.replace("  project: shop\n", "  project: shop\n  sync: { ship_ignored: [api/.env.local] }\n"), "compose.yaml": COMPOSE,
      "api/index.ts": "v1", "api/Dockerfile": "FROM node", "web/page.tsx": "v1", "web/Dockerfile": "FROM node", ".gitignore": ".env.local\n", "api/.env.local": `${SECRET}\n`,
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(wt, path, ".."), { recursive: true });
      writeFileSync(join(wt, path), content);
    }
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "shop");
    expect(git(wt, "ls-files")).not.toContain(".env.local");

    // The real workspace and the real git sync, with the "VM" a directory on this machine.
    const h = harness({ remote: true, workspace: new GitWorkspace(), worktree: wt });
    const vm = new Vm();
    const root = vmRoot();
    h.runtime.syncSource = async (_h, src) => ({ treeId: src.treeId, ...(await gitSync(vm, src, root)) });
    const st = await h.local.up("user:alice", { worktree: wt });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(readFileSync(join(root, "api/.env.local"), "utf8")).toBe(`${SECRET}\n`);

    // Nothing envd keeps or shows about the env carries the content: every job's events, payload, result and error,
    // the env's status, its logs, and what ran on the VM.
    const secret = "ship-ignored-content-0042";
    const events = h.store.db.prepare("SELECT msg, data_json FROM job_events").all() as { msg: string; data_json: string | null }[];
    expect(events.length).toBeGreaterThan(10);
    expect(events.filter((e) => `${e.msg} ${e.data_json ?? ""}`.includes(secret))).toEqual([]);
    expect(events.map((e) => e.msg)).toContain("sync done");
    const jobs = h.store.db.prepare("SELECT kind, payload_json, result_json, error_json FROM jobs").all() as Record<string, string | null>[];
    expect(jobs.filter((j) => JSON.stringify(j).includes(secret)).map((j) => j.kind)).toEqual([]);
    expect(JSON.stringify(await h.api.handle(h.admin, "env.status", { env: st.id }))).not.toContain(secret);
    const logs = await h.api.handle(h.admin, "env.logs", { env: st.id, service: "api" }) as { lines: { line: string }[] };
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(JSON.stringify(vm.remotes)).not.toContain(secret);
  });
});
