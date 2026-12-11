import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { envKey, envSlug } from "@pixie/env-spec";
import { describe, expect, it } from "vitest";
import { GitWorkspace } from "../src/agent/source.js";
import { LocalProjects } from "../src/local/project.js";
import { WorktreeIndex } from "../src/local/worktrees.js";
import { DEFAULT_LIFECYCLE_LIMITS } from "../src/protocol/lifecycle.js";
import type { ProjectSettings } from "../src/protocol/profile.js";
import { COMPOSE, FakeGit, harness, SPEC, WT } from "./fakes.js";

const FILES = { "compose.env.yaml": SPEC, "compose.yaml": COMPOSE, "api/index.ts": "v1", "api/Dockerfile": "FROM node", "web/page.tsx": "v1", "web/Dockerfile": "FROM node" };

/** The local API over `workspace`, with the project's repo at `repo`. */
function localApi(workspace: ConstructorParameters<typeof LocalProjects>[0]["workspace"], repo: string) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE worktrees (env_key TEXT PRIMARY KEY, worktree TEXT NOT NULL, name TEXT, updated_at INTEGER NOT NULL)");
  const project: ProjectSettings = { name: "shop", repo, runtimes: { default: "local-compose", allowed: ["local-compose"], params: {} }, secrets: { STRIPE_KEY: "env:STRIPE_KEY" }, allow: [], lifecycle: DEFAULT_LIFECYCLE_LIMITS };
  const registered: [string, string][] = [];
  const worktrees = new WorktreeIndex(db);
  const local = new LocalProjects({
    workspace, projects: () => [project], machineId: "m1", runtimes: ["local-compose"], worktrees,
    sources: { register: (k, wt) => void registered.push([k, wt]), checkout: async () => { throw new Error("unused"); } },
  });
  return { local, worktrees, registered };
}

function setup() {
  const git = new FakeGit();
  git.addRepo(WT, FILES);
  return { git, ...localApi(git, WT) };
}

/** A real git worktree at <tmp>/real, on branch feat/linked, and a symlink to it at <tmp>/link. */
function linkedRepo(): { real: string; link: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pixie-spec2-")));
  const real = join(base, "real");
  for (const [f, c] of Object.entries(FILES)) {
    mkdirSync(join(real, f, ".."), { recursive: true });
    writeFileSync(join(real, f), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: real, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  git("init", "-q", "-b", "feat/linked");
  git("add", "-A");
  git("commit", "-qm", "init");
  const link = join(base, "link");
  symlinkSync(real, link);
  return { real, link };
}

describe("the local API turns a worktree into an up request (design §5.12)", () => {
  it("sends the control plane metadata only, keyed by sha256(project, machine id, worktree, name), and registers the worktree (SEAM-1, SPEC-2)", async () => {
    const { git, local, worktrees, registered } = setup();
    const up = await local.prepareUp({ worktree: `${WT}/api`, name: "nightly", hold: "3h" });
    const fp = await git.fingerprint(WT, []);
    expect(up).toEqual({
      project: "shop", envKey: envKey("shop", "m1", WT, "nightly"), slug: `nightly-${envKey("shop", "m1", WT, "nightly").slice(0, 4)}`, name: "nightly",
      branch: fp.branch, runtime: "local-compose", source: { treeId: fp.treeId, headSha: fp.headSha, dirty: fp.dirty }, specDigest: expect.any(String), holdMs: 3 * 3_600_000,
    });
    // The path stays on this machine: in the local index and the executor's SourceStore, never in the request.
    expect(JSON.stringify(up)).not.toContain(WT);
    expect(registered).toEqual([[up.envKey, WT]]);
    expect(worktrees.get(up.envKey)).toBe(WT);
    expect(await local.envKeyFor(`${WT}/web`, "nightly")).toBe(up.envKey);
  });

  it("keys a worktree reached through a symlink by its realpath, the same env as the real path, and a named env by its project repo's realpath (SPEC-2)", async () => {
    const { real, link } = linkedRepo();
    // The operator profile names the repo by the symlink, and the agent works in it through the symlink too.
    const { local, worktrees, registered } = localApi(new GitWorkspace(), link);
    const viaLink = await local.prepareUp({ worktree: join(link, "api") });
    expect(viaLink.envKey).toBe(envKey("shop", "m1", real));
    expect(viaLink.envKey).not.toBe(envKey("shop", "m1", link));
    expect(registered).toEqual([[viaLink.envKey, real]]);
    expect(worktrees.get(viaLink.envKey)).toBe(real);
    // The real path is the same env, and so is a lookup through the symlink.
    expect((await local.prepareUp({ worktree: real })).envKey).toBe(viaLink.envKey);
    expect(await local.envKeyFor(join(link, "web"))).toBe(viaLink.envKey);
    // A named env with no worktree takes the project's repo, resolved the same way.
    const named = await local.prepareUp({ name: "nightly", project: "shop" });
    expect(named.envKey).toBe(envKey("shop", "m1", real, "nightly"));
    expect(named.envKey).not.toBe(envKey("shop", "m1", link, "nightly"));
  });

  it("slugs an unnamed env from its branch, cut to 20 characters plus 4 hex of its key, a DNS label (SPEC-2)", async () => {
    const { git, local } = setup();
    const up = await local.prepareUp({ worktree: WT });
    const key = envKey("shop", "m1", WT);
    expect(up).toMatchObject({ envKey: key, branch: "feat/login", slug: `feat-login-${key.slice(0, 4)}` });
    expect(up).not.toHaveProperty("name");
    git.repos.get(WT)!.branch = "feature/a-very-long-branch-name-indeed";
    const long = await local.prepareUp({ worktree: WT });
    expect(long.envKey).toBe(key);
    expect(long.slug).toBe(`feature-a-very-long-${key.slice(0, 4)}`);
    expect(long.slug).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
  });

  it("keeps the slug it was created with when a later env_up comes from a renamed branch, and when the env is brought up again after env_down (SPEC-2)", async () => {
    const h = harness();
    const first = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(first.slug).toBe(envSlug("feat/login", first.envKey!));
    h.git.repos.get(WT)!.branch = "renamed/checkout";
    h.git.write(WT, "api/index.ts", "v2");
    // The local API asks for the new branch's slug; the control plane keeps the one the env was created with.
    expect((await h.local.prepareUp({ worktree: WT })).slug).toBe(envSlug("renamed/checkout", first.envKey!));
    const again = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect([again.id, again.slug]).toEqual([first.id, first.slug]);
    expect((await h.controller.status(first.id)).phase).toBe("ready");
    expect(h.store.getEnv(first.id)!.slug).toBe(first.slug);
    await h.controller.down(first.id);
    await h.executor.drain();
    const recreated = await h.local.up("user:alice", { worktree: WT });
    expect([recreated.id, recreated.slug]).toEqual([first.id, first.slug]);
  });

  it("refuses a spec with an unknown field before up, naming its file and field path (SEAM-7)", async () => {
    const { git, local, registered } = setup();
    git.write(WT, "compose.env.yaml", SPEC.replace("  ready:\n", "  readyy: {}\n  ready:\n"));
    await expect(local.prepareUp({ worktree: WT })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining(`${WT}/compose.env.yaml: x-env.readyy: unknown field readyy`) });
    expect(registered).toEqual([]);
  });

  it("refuses env_up over the local API on a spec with an unknown field, top-level or nested, naming its file and field path, and creates no env (SEAM-7)", async () => {
    const h = harness();
    const cases: [string, string][] = [
      [SPEC.replace("  ready:\n", "  readyy: {}\n  ready:\n"), "x-env.readyy: unknown field readyy"],
      [SPEC.replace("    web: { service: web, port: 3000 }", "    web: { service: web, port: 3000, portt: 1 }"), "x-env.expose.web.portt: unknown field portt"],
    ];
    for (const [spec, field] of cases) {
      h.git.write(WT, "compose.env.yaml", spec);
      const err = await h.api.handle(h.admin, "env.up", { worktree: WT }).then(() => null, (e: unknown) => e as { code: string; message: string });
      expect(err).toMatchObject({ code: "invalid" });
      expect(err!.message).toContain(`${WT}/compose.env.yaml: ${field}`);
      // check() ran before up: the control plane has no env, no job, and the local API indexed no worktree.
      expect(h.store.listEnvs()).toEqual([]);
      expect(h.store.db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
      expect(h.store.db.prepare("SELECT count(*) AS n FROM worktrees").get()).toEqual({ n: 0 });
    }
    // The same worktree with the field fixed comes up, so the refusal was the spec's.
    h.git.write(WT, "compose.env.yaml", SPEC);
    await h.api.handle(h.admin, "env.up", { worktree: WT });
    expect(h.store.listEnvs()).toHaveLength(1);
  });

  it("keeps an env made before keys named the machine, by its worktree and name", async () => {
    const { local, worktrees } = setup();
    worktrees.set("legacy-key", WT, null);
    expect((await local.prepareUp({ worktree: WT })).envKey).toBe("legacy-key");
  });
});
