import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BASE_SCHEMA, SCHEMA_VERSION, SqliteStore as Store } from "../src/control/store-sqlite.js";

const spec = (envId: string, kind: "sync" | "start" | "verify" | "extend" | "reap_scan") => ({ kind, subject: { kind: "env" as const, id: envId }, envId, generation: 1, payload: { runtime: "x", handle: null } as never, idempotencyKey: `${envId}:${kind}:1` });

describe("Store", () => {
  it("creates the schema at the current version, with the local API's tokens and worktrees tables, and reopens without changes (SEAM-10)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envd-store-"));
    const path = join(dir, "env.db");
    new Store(path).close();
    const s = new Store(path);
    expect((s.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    const tables = (s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(["audit", "boots", "envs", "images", "job_events", "jobs", "projects", "resources", "routes", "tokens", "usage", "verify_runs", "worktrees"]));
    expect((s.db.prepare("PRAGMA table_info(worktrees)").all() as { name: string }[]).map((c) => c.name)).toEqual(["env_key", "worktree", "name", "updated_at"]);
    s.close();
    const raw = new DatabaseSync(path);
    expect((raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    raw.close();
  });

  it("moves a version-7 store's verify runs to their run ids and verdicts, and strips verify jobs' results to them, keeping the old table for the previous release (VER-5)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "envd-store-")), "env.db");
    new Store(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE envs DROP COLUMN public_token; ALTER TABLE envs DROP COLUMN public_provider; DROP TABLE verify_verdicts; PRAGMA user_version = 7");
    const fp = JSON.stringify({ treeId: "t9", headSha: "h", dirty: false });
    const row = raw.prepare(`INSERT INTO verify_runs (id, env_id, scenario, verdict, attempts, flaky, gate, bundle_path, fingerprint_json, started_at, finished_at)
      VALUES (?, 'env_1', ?, ?, 1, 0, ?, '/home/u/.pixie-env/evidence/vr_1', ?, 10, 20)`);
    row.run("vr_1:home", "home", "pass", 1, fp);
    row.run("vr_1:cart", "cart", "fail", 0, fp);
    const manifest = { runId: "vr_1", scenarios: [{ name: "home", attempts: [{ artifacts: ["trace.zip"] }] }] };
    raw.prepare(`INSERT INTO jobs (id, subject_kind, subject_id, env_id, kind, generation, state, payload_json, result_json, max_attempts, idempotency_key, created_at)
      VALUES ('job_v', 'env', 'env_1', 'env_1', 'verify', 3, 'succeeded', '{}', ?, 1, 'env_1:verify:vr_1', 1)`).run(JSON.stringify({ manifest, bundlePath: "/home/u/.pixie-env/evidence/vr_1", statuses: ["s1"] }));
    raw.close();
    const s = new Store(path);
    expect(s.lastVerifyRun("env_1")).toEqual({ runId: "vr_1", generation: 0, treeId: "t9", verdicts: { home: { verdict: "pass", gate: true }, cart: { verdict: "fail", gate: false } }, startedAt: 10, finishedAt: 20 });
    expect(s.getJob("job_v")!.result).toEqual({ runId: "vr_1", verdicts: { home: { verdict: "pass", gate: true }, cart: { verdict: "fail", gate: false } }, statuses: ["s1"] });
    expect(s.countPassingVerifyRuns(0)).toBe(0);
    // Expand only: code of the previous release still reads verify_runs during a rollout.
    expect(s.db.prepare("SELECT count(*) AS n FROM verify_runs").get()).toEqual({ n: 2 });
  });

  it("takes a version-4 store's compiled specs, secret refs and paths out of its records, keeping each env's summary and worktree index (SEAM-6, SEAM-10)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "envd-store-")), "env.db");
    const s = new Store(path);
    const p = s.upsertProject("shop", {}, 1);
    s.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE envs DROP COLUMN public_token; ALTER TABLE envs DROP COLUMN public_provider; DROP TABLE worktrees; PRAGMA user_version = 4");
    raw.exec(`UPDATE projects SET repo = '/src/shop', spec_path = '/src/shop/compose.env.yaml'`);
    const compiled = {
      specDigest: "d1", files: { "compose.pixie.yaml": "labels: { note: MARKER }" }, composeArgs: ["-f", "/src/shop/compose.yaml"],
      routes: [{ name: "web", hostname: "web.s.localhost", service: "web", port: 3000, kind: "http" }, { name: "db", service: "postgres", port: 5432, kind: "tcp" }],
      urls: { web: "http://web.s.localhost:7480" }, lifecycle: { idleTtlMs: 1, maxTtlMs: 2, onIdle: "sleep", onMax: "destroy", wakeOnRequest: false },
      builds: [{ service: "web" }], verify: { scenarios: { home: { name: "home" } } }, sync: { exclude: [], shipIgnored: [".env"] },
    };
    const desired = { source: { treeId: "t1", headSha: "h", dirty: false, branch: "b" }, compiled, secrets: { STRIPE_KEY: "env:STRIPE_KEY" }, compiledDir: "/state/envs/env_1/compiled", forceBuild: [], destroy: false, sleep: false, host: { params: {} } };
    raw.prepare(`INSERT INTO envs (id, slug, env_key, project_id, name, worktree, owner, principal, runtime, phase, generation, served_generation, desired_json, observed_json, created_at, updated_at, last_activity_at)
      VALUES ('env_1', 'feat-1', 'k1', ?, 'nightly', '/src/shop', 'alice', 'user:alice', 'local-compose', 'ready', 1, 1, ?, '{}', 1, 1, 1)`).run(p, JSON.stringify(desired));
    raw.prepare(`INSERT INTO jobs (id, subject_kind, subject_id, env_id, kind, generation, state, payload_json, attempts, max_attempts, cancel_requested, idempotency_key, created_at)
      VALUES ('j1', 'env', 'env_1', 'env_1', 'sync', 1, 'succeeded', ?, 1, 3, 0, 'env_1:sync:1', 1)`).run(JSON.stringify({ runtime: "local-compose", handle: null, compiled, secrets: desired.secrets, compiledDir: "/x", source: { worktree: "/src/shop", treeId: "t1" } }));
    raw.close();
    const again = new Store(path);
    const env = again.getEnv("env_1")!;
    expect(env.desired).toEqual({ source: desired.source, specDigest: "d1", forceBuild: [], destroy: false, sleep: false, host: desired.host });
    expect(env.observed.summary).toEqual({
      specDigest: "d1", routes: [{ name: "web", hostname: "web.s.localhost", kind: "http" }, { name: "db", kind: "tcp" }], urls: compiled.urls,
      lifecycle: compiled.lifecycle, services: [], builds: ["web"], checks: ["home"], shipIgnored: [".env"],
    });
    expect(env.worktree).toBeNull();
    expect(again.db.prepare("SELECT env_key, worktree, name FROM worktrees").all()).toEqual([{ env_key: "k1", worktree: "/src/shop", name: "nightly" }]);
    const rest = JSON.stringify([again.db.prepare("SELECT * FROM envs").all(), again.db.prepare("SELECT * FROM projects").all(), again.db.prepare("SELECT * FROM jobs").all()]);
    for (const gone of ["MARKER", "/src/shop", "STRIPE_KEY", "composeArgs", "/state/envs"]) expect(rest).not.toContain(gone);
  });

  it("adds envs.hold_ms to a version-3 store, null for the envs it has, which is how an env with no hold is kept (HOLD-2)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "envd-store-")), "env.db");
    const s = new Store(path);
    const p = s.upsertProject("shop", {}, 1);
    s.close();
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE envs DROP COLUMN public_token; ALTER TABLE envs DROP COLUMN public_provider; ALTER TABLE envs DROP COLUMN hold_ms; PRAGMA user_version = 3");
    raw.exec(`INSERT INTO envs (id, slug, env_key, project_id, owner, principal, runtime, phase, generation, served_generation, desired_json, observed_json, created_at, updated_at, last_activity_at)
      VALUES ('env_1', 'feat-1', 'k1', '${p}', 'alice', 'user:alice', 'ec2', 'ready', 1, 1, '{}', '{}', 1, 1, 1)`);
    raw.close();
    const again = new Store(path);
    expect((again.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect((again.db.prepare("PRAGMA table_info(envs)").all() as { name: string; notnull: number }[]).find((c) => c.name === "hold_ms")).toMatchObject({ notnull: 0 });
    // Null is what env_up with no hold stores, and holds.test.ts shows such an env is held the 2-hour default.
    expect(again.getEnv("env_1")!.hold_ms).toBeNull();
  });

  it("allows one mutating job per env, but verify and extend alongside it", () => {
    const s = new Store(":memory:");
    expect(s.enqueue(spec("e1", "sync"), { maxAttempts: 3, now: 1 })).not.toBeNull();
    expect(s.enqueue(spec("e1", "sync"), { maxAttempts: 3, now: 1 })).toBeNull();
    expect(s.enqueue(spec("e1", "verify"), { maxAttempts: 1, now: 1 })).not.toBeNull();
    expect(s.enqueue(spec("e1", "extend"), { maxAttempts: 1, now: 1 })).not.toBeNull();
    expect(s.enqueue(spec("e2", "sync"), { maxAttempts: 3, now: 1 })).not.toBeNull();
  });

  it("lets a reap scan run beside a mutating job, and blocks a second mutating job while the first is running", () => {
    const s = new Store(":memory:");
    expect(s.enqueue(spec("e1", "sync"), { maxAttempts: 3, now: 1 })).not.toBeNull();
    expect(s.enqueue(spec("e1", "reap_scan"), { maxAttempts: 1, now: 1 })).not.toBeNull();
    const running = s.claim("ag", ["x"], 2, 1000)!;
    expect(running.kind).toBe("sync");
    expect(s.enqueue(spec("e1", "start"), { maxAttempts: 3, now: 3 })).toBeNull();
    s.finishJob(running.id, "succeeded", 4);
    expect(s.enqueue(spec("e1", "start"), { maxAttempts: 3, now: 5 })).not.toBeNull();
  });

  it("keeps at most one live extend job per env, so activity can't stack re-arms", () => {
    const s = new Store(":memory:");
    const first = s.enqueue(spec("e1", "extend"), { maxAttempts: 1, now: 1 });
    expect(first).not.toBeNull();
    expect(s.enqueue(spec("e1", "extend"), { maxAttempts: 1, now: 2 })).toBeNull();
    expect(s.enqueue(spec("e2", "extend"), { maxAttempts: 1, now: 2 })).not.toBeNull();
    s.finishJob(first!, "succeeded", 3);
    expect(s.enqueue(spec("e1", "extend"), { maxAttempts: 1, now: 4 })).not.toBeNull();
  });

  it("migrates a store holding duplicate live extends by keeping the running one and closing the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "envd-store-"));
    const path = join(dir, "env.db");
    const raw = new DatabaseSync(path);
    raw.exec(BASE_SCHEMA);
    const ins = raw.prepare(`INSERT INTO jobs (id, env_id, kind, generation, state, payload_json, max_attempts, idempotency_key, created_at)
      VALUES (?, 'e1', 'extend', 1, ?, '{}', 1, 'e1:extend:1', ?)`);
    ins.run("j1", "queued", 1);
    ins.run("j2", "queued", 2);
    ins.run("j3", "running", 3);
    raw.close();
    const s = new Store(path);
    expect(["j1", "j2", "j3"].map((id) => s.getJob(id)!.state)).toEqual(["cancelled", "cancelled", "running"]);
    expect(s.getJob("j1")).toMatchObject({ lease_owner: null, lease_expires_at: null });
    expect((s.db.prepare("SELECT finished_at FROM jobs WHERE id = 'j1'").get() as { finished_at: number | null }).finished_at).not.toBeNull();
    expect(s.enqueue(spec("e1", "extend"), { maxAttempts: 1, now: 9 })).toBeNull();
  });

  it("migrates jobs to subjects: every existing job keeps its environment as its subject and env_id (IMG-3)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envd-store-"));
    const path = join(dir, "env.db");
    const raw = new DatabaseSync(path);
    raw.exec(BASE_SCHEMA);
    raw.exec("PRAGMA user_version = 1");
    const ins = raw.prepare(`INSERT INTO jobs (id, env_id, kind, generation, state, payload_json, max_attempts, idempotency_key, created_at)
      VALUES (?, ?, ?, 1, ?, '{"runtime":"x"}', 3, ?, 1)`);
    ins.run("j1", "env_a", "sync", "succeeded", "env_a:sync:1");
    ins.run("j2", "env_b", "build", "running", "env_b:build:1");
    ins.run("j3", "reap:shop:ec2", "reap_scan", "queued", "reap:shop:ec2:1");
    raw.close();
    const s = new Store(path);
    expect((s.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect(["j1", "j2", "j3"].map((id) => { const j = s.getJob(id)!; return [j.subject_kind, j.subject_id, j.env_id, j.kind, j.state]; })).toEqual([
      ["env", "env_a", "env_a", "sync", "succeeded"], ["env", "env_b", "env_b", "build", "running"], ["env", "reap:shop:ec2", "reap:shop:ec2", "reap_scan", "queued"],
    ]);
    // The one-mutating-job rule still holds on the migrated table.
    expect(s.enqueue(spec("env_b", "sync"), { maxAttempts: 3, now: 2 })).toBeNull();
    const cols = (s.db.prepare("PRAGMA table_info(jobs)").all() as { name: string; notnull: number }[]).map((c) => [c.name, c.notnull]);
    expect(cols).toEqual(expect.arrayContaining([["subject_kind", 1], ["subject_id", 1], ["env_id", 0]]));
    expect((s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'image_builds'").get() as { name: string }).name).toBe("image_builds");
  });

  const imageJob = (buildId: string) => ({
    kind: "image_build" as const, subject: { kind: "image" as const, id: buildId }, envId: null, generation: 1,
    payload: { buildId, requestHash: "h", region: "local", request: {} as never, secrets: {}, sshKeys: {} }, idempotencyKey: `${buildId}:image_build:1`,
  });
  const newBuild = (id: string, key: string, hash: string) => ({
    id, key, request_hash: hash, project: "shop", principal: "tool:rbb", builder_region: "local", repo: "rbb/x", tag: "1",
    deadline_s: 600, memory_gb: null, request: null, queued_at: 1, waiters: ["tool:rbb"],
  });

  it("queues an image_build job with no environment, and at most one live one per build (IMG-3, IMG-4)", () => {
    const s = new Store(":memory:");
    const id = s.enqueue(imageJob("bld_1"), { maxAttempts: 1, now: 1 })!;
    expect(s.getJob(id)).toMatchObject({ subject_kind: "image", subject_id: "bld_1", env_id: null, kind: "image_build" });
    expect(s.enqueue(imageJob("bld_1"), { maxAttempts: 1, now: 2 })).toBeNull();
    expect(s.enqueue(imageJob("bld_2"), { maxAttempts: 1, now: 2 })).not.toBeNull();
    // Image jobs don't take an environment's one mutating slot, and an env job doesn't take theirs.
    expect(s.enqueue(spec("env_a", "sync"), { maxAttempts: 3, now: 2 })).not.toBeNull();
    const claimed = s.claim("ag", ["x"], 3, 1000)!;
    expect(claimed).toMatchObject({ kind: "image_build", subject: { kind: "image", id: "bld_1" }, envId: null });
    expect(s.buildJob("bld_1")!.id).toBe(id);
    s.finishJob(id, "succeeded", 4);
    expect(s.buildJob("bld_1")).toBeUndefined();
    expect(s.enqueue(imageJob("bld_1"), { maxAttempts: 1, now: 5 })).not.toBeNull();
  });

  it("keeps at most one live build per key: the same hash joins, another hash is a mismatch, and a finished build frees the key (IMG-4)", () => {
    const s = new Store(":memory:");
    const first = s.insertOrJoinBuild(newBuild("bld_1", "rbb/x:1", "h1"));
    expect([first.row.id, first.row.state, first.joined, first.mismatch]).toEqual(["bld_1", "queued", false, false]);
    expect(s.insertOrJoinBuild(newBuild("bld_2", "rbb/x:1", "h1"))).toMatchObject({ row: { id: "bld_1" }, joined: true, mismatch: false });
    expect(s.insertOrJoinBuild(newBuild("bld_3", "rbb/x:1", "h2"))).toMatchObject({ row: { id: "bld_1" }, joined: false, mismatch: true });
    expect(s.getBuild("bld_2")).toBeUndefined();
    // The index itself refuses a second live row for the key.
    expect(() => s.db.prepare(`INSERT INTO image_builds (id, key, request_hash, project, principal, state, builder_region, deadline_s, queued_at)
      VALUES ('bld_x', 'rbb/x:1', 'h1', 'shop', 'p', 'running', 'local', 1, 1)`).run()).toThrow(/UNIQUE/);
    s.updateBuild("bld_1", { state: "done", outcome: "failed", reason: "step_failed", ended_at: 2 });
    expect(s.insertOrJoinBuild(newBuild("bld_4", "rbb/x:1", "h1"))).toMatchObject({ row: { id: "bld_4", state: "queued" }, joined: false });
  });

  it("claims in order, honours not_before and runtime, and leases", () => {
    const s = new Store(":memory:");
    const a = s.enqueue(spec("e1", "sync"), { maxAttempts: 3, now: 1, notBefore: 100 })!;
    const b = s.enqueue(spec("e2", "sync"), { maxAttempts: 3, now: 2 })!;
    expect(s.claim("ag", ["other"], 50, 1000)).toBeNull();
    const j = s.claim("ag", ["x"], 50, 1000)!;
    expect([j.id, j.attempt, j.leaseExpiresAt]).toEqual([b, 1, 1050]);
    expect(s.claim("ag", ["x"], 50, 1000)).toBeNull();
    expect(s.claim("ag", ["x"], 100, 1000)!.id).toBe(a);
    expect(s.expiredLeases(1051).map((r) => r.id)).toEqual([b]);
  });

  it("rolls back a failed transaction", () => {
    const s = new Store(":memory:");
    expect(() => s.tx(() => {
      s.upsertProject("p", {}, 1);
      throw new Error("boom");
    })).toThrow("boom");
    expect(s.db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 0 });
  });
});
