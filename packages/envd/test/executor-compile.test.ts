import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize } from "@pixie/env-spec";
import { describe, expect, it } from "vitest";
import type { Params } from "../src/protocol/ipc.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import { harness, jobKinds, SPEC, WT } from "./fakes.js";

const alice = "user:alice";

describe("the executor compiles; the control plane keeps a summary (design §5.3, §5.4)", () => {
  it("keeps each generation's CompiledEnv beside the env, and compiles it again from the tree and profile when it's gone (SEAM-3)", async () => {
    const h = harness();
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    const gen = h.store.getEnv(st.id)!.generation;
    const file = join(h.stateDir, "envs", st.id, "generations", `${gen}.json`);
    expect(existsSync(file)).toBe(true);
    const before = h.compiled(st.id);
    // A restarted or replacement executor has no compile on disk: the next step makes it again.
    rmSync(file);
    const jobId = await h.controller.resetData(st.id);
    await h.executor.drain();
    expect(h.store.getJob(jobId)!.state).toBe("succeeded");
    expect(existsSync(file)).toBe(true);
    expect(h.compiled(st.id)).toEqual(before);
  });

  it("hands every boot the operator's allow list as it is now, also for a compile kept from before it was recorded (design §14.3)", async () => {
    const h = harness({ project: { allow: ["privileged"] } });
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    expect(h.runtime.upPolicies).toEqual([{ allow: ["privileged"] }]);
    const file = join(h.stateDir, "envs", st.id, "generations", `${h.store.getEnv(st.id)!.generation}.json`);
    const { policy: _p, ...older } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(older));
    await h.controller.sleep(st.id);
    await h.executor.drain();
    await h.controller.wake(st.id);
    await h.executor.drain();
    expect(h.runtime.upPolicies.at(-1)).toEqual({ allow: ["privileged"] });
  });

  it("sends the control plane only the CompiledSummary, through the sync report (SEAM-3)", async () => {
    const h = harness();
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    const env = h.store.getEnv(st.id)!;
    expect(env.observed.summary).toEqual(summarize(h.compiled(st.id)));
    const sync = h.store.db.prepare("SELECT result_json FROM jobs WHERE env_id = ? AND kind = 'sync'").get(st.id) as { result_json: string | null };
    expect(sync.result_json ?? "").not.toContain("composeArgs");
    expect(JSON.stringify(env.desired)).not.toMatch(/compiled|composeArgs|"files"|STRIPE_KEY/);
    expect((await h.controller.status(st.id)).urls).toEqual(h.compiled(st.id).urls);
  });

  it("gives every job its generation and the key subject.id:kind:generation, and payloads only ids, tree ids and settings (CP-12)", async () => {
    const h = harness({ secrets: { STRIPE_KEY: "sk_live_SECRET" }, fetch: async () => new Response("{}", { status: 200 }) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", "  verify:\n    scenarios:\n      ping: { runner: http, requests: [{ route: api, method: GET, path: /, expect: 200 }] }\n  ready:"));
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    await h.controller.resetData(st.id);
    await h.executor.drain();
    await h.controller.verify(st.id, { scenario: "ping", treeId: h.store.getEnv(st.id)!.desired.source!.treeId });
    await h.executor.drain();
    await h.controller.extend(st.id, 2);
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    await h.controller.wake(st.id);
    await h.executor.drain();
    await h.controller.down(st.id);
    await h.executor.drain();
    const rows = h.store.db.prepare("SELECT kind, generation, idempotency_key, payload_json FROM jobs WHERE env_id = ?").all(st.id) as
      { kind: string; generation: number; idempotency_key: string; payload_json: string }[];
    expect(rows.map((r) => r.kind)).toEqual(expect.arrayContaining(["provision", "sync", "build", "start", "seed", "reset_data", "verify", "sleep", "wake", "destroy"]));
    const compiled = h.compiled(st.id);
    for (const r of rows) {
      expect(r.generation).toBeGreaterThan(0);
      if (r.kind !== "verify") expect(r.idempotency_key).toBe(`${st.id}:${r.kind}:${r.generation}`);
      const p = JSON.parse(r.payload_json) as Record<string, unknown>;
      expect(Object.keys(p)).not.toEqual(expect.arrayContaining(["compiled"]));
      for (const k of ["compiled", "secrets", "compiledDir", "specSha256", "approvedSha256"]) expect(p).not.toHaveProperty(k);
      // No source, spec or secret: no path, compose file, command, secret ref or value.
      expect(r.payload_json).not.toContain(WT);
      expect(r.payload_json).not.toContain("STRIPE_KEY");
      expect(r.payload_json).not.toContain("sk_live_SECRET");
      for (const f of Object.values(compiled.files)) expect(r.payload_json).not.toContain(f.slice(0, 40));
    }
    expect(jobKinds(h.store, st.id)).toContain("destroy");
  });

  it("gives every job's payload, reap_scan and image_build included, no source, spec content or secret value, an image build's localRepo being the self-hosted exemption (CP-12)", async () => {
    const SOURCE = "source-marker-41c2";
    const SPEC_MARK = "spec-marker-9be0";
    const h = harness({ remote: true, secrets: { STRIPE_KEY: "sk_live_SECRET" } });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("services:\n  web:\n", `services:\n  web:\n    labels: { note: ${SPEC_MARK} }\n`));
    h.git.write(WT, "api/index.ts", `export const v = "${SOURCE}";`);
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    await h.controller.scheduleReap();
    await h.executor.drain();
    await h.controller.down(st.id);
    await h.executor.drain();
    await h.controller.scheduleReap();
    await h.executor.drain();
    const compiled = h.compiled(st.id);
    // The secret reached the compile and the marks reached the tree the executor read, so a clean payload kept none.
    expect(JSON.stringify(compiled.files)).toContain(SPEC_MARK);
    const rows = h.store.db.prepare("SELECT kind, env_id, payload_json FROM jobs").all() as
      { kind: string; env_id: string | null; payload_json: string }[];
    const steps = rows.filter((r) => r.env_id === st.id);
    expect(steps.map((r) => r.kind)).toEqual(expect.arrayContaining(["provision", "sync", "build", "start", "seed", "destroy"]));
    const scans = rows.filter((r) => r.kind === "reap_scan");
    const builds = rows.filter((r) => r.kind === "image_build");
    expect(scans.length).toBeGreaterThanOrEqual(2);
    expect(builds.length).toBeGreaterThan(0);
    const clean = (text: string, what: string) => {
      for (const bad of [WT, SOURCE, SPEC_MARK, "sk_live_SECRET", "STRIPE_KEY"]) expect(text, `${what} carries ${bad}`).not.toContain(bad);
      for (const f of Object.values(compiled.files)) expect(text, `${what} carries a compiled file`).not.toContain(f.slice(0, 40));
    };
    // The env's own steps carry ids, tree ids and settings: the tree's source never travels inline in a job.
    for (const r of steps) clean(r.payload_json, `a ${r.kind} payload`);
    for (const r of scans) {
      expect(r.env_id).not.toBe(st.id);
      clean(r.payload_json, "a reap_scan payload");
    }
    for (const r of builds) {
      const p = JSON.parse(r.payload_json) as { request: { context: { git?: { localRepo?: string; tree: string }; files?: unknown[] }; namedContexts?: Record<string, { git?: { localRepo?: string } }> } };
      // Self-hosted, a build's git context names the repository to pack the tree from: the worktree, and only there.
      const contexts = [p.request.context, ...Object.values(p.request.namedContexts ?? {})];
      for (const c of contexts) expect(c.git?.localRepo).toBe(WT);
      expect(p.request.context.files).toBeUndefined();
      // The tree is named by its id (the fake names a subtree by its parent id and path), never sent inline.
      expect(p.request.context.git!.tree).toMatch(/^[0-9a-f]{40}/);
      for (const c of contexts) delete c.git!.localRepo;
      clean(JSON.stringify(p), "an image_build payload");
    }
  });
});

describe("each job kind's idempotency key (design §5.4, §5.7, §8.5)", () => {
  const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  type Row = { id: string; kind: string; subject_kind: string; subject_id: string; env_id: string | null; generation: number; state: string; idempotency_key: string; payload_json: string };
  const allJobs = (h: ReturnType<typeof harness>) => h.store.db.prepare("SELECT * FROM jobs ORDER BY created_at, rowid").all() as Row[];
  const live = (h: ReturnType<typeof harness>) => allJobs(h).filter((r) => r.state === "queued" || r.state === "running");

  it("keys env steps env:kind:generation, verify env:verify:runId, reap_scan its scan subject and time, and image_build build:image_build:1, examining every job (CP-12)", async () => {
    const h = harness({ remote: true, fetch: async () => new Response("{}", { status: 200 }) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", "  verify:\n    scenarios:\n      ping: { runner: http, requests: [{ route: api, method: GET, path: /, expect: 200 }] }\n  ready:"));
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    const verifyJob = await h.controller.verify(st.id, { scenario: "ping", treeId: h.store.getEnv(st.id)!.desired.source!.treeId });
    await h.executor.drain();
    expect(h.store.getJob(verifyJob)!.state).toBe("succeeded");
    await h.controller.scheduleReap();
    await h.executor.drain();
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    await h.controller.down(st.id);
    await h.executor.drain();

    const rows = allJobs(h);
    const seen = new Set<string>();
    for (const r of rows) {
      const p = JSON.parse(r.payload_json) as { runId?: string };
      if (r.kind === "image_build") {
        expect([r.subject_kind, r.env_id, r.generation]).toEqual(["image", null, 1]);
        expect(r.idempotency_key).toBe(`${r.subject_id}:image_build:1`);
      } else if (r.kind === "reap_scan") {
        expect([r.subject_kind, r.subject_id, r.env_id, r.generation]).toEqual(["env", "reap:shop:ec2", "reap:shop:ec2", 0]);
        expect(r.idempotency_key).toMatch(new RegExp(`^${escape(r.subject_id)}:(act:)?\\d{13}$`));
      } else if (r.kind === "verify") {
        expect([r.subject_id, r.env_id, r.generation]).toEqual([st.id, st.id, 1]);
        expect(p.runId).toMatch(/^vr_/);
        expect(r.idempotency_key).toBe(`${st.id}:verify:${p.runId}`);
      } else {
        expect([r.subject_kind, r.subject_id, r.env_id]).toEqual(["env", st.id, st.id]);
        expect(r.generation).toBeGreaterThan(0);
        expect(r.idempotency_key).toBe(`${st.id}:${r.kind}:${r.generation}`);
      }
      seen.add(r.kind);
    }
    expect([...seen].sort()).toEqual(["build", "destroy", "image_build", "provision", "reap_scan", "seed", "start", "sync", "verify"]);
    // Two generations' steps: the same kind under a new generation is a new key.
    expect(rows.filter((r) => r.kind === "sync").map((r) => r.idempotency_key)).toEqual([`${st.id}:sync:1`, `${st.id}:sync:2`]);
  });

  it("makes one job of the same work asked for twice while it is live: the same env step, verify, reap scan or image build (CP-12)", async () => {
    const h = harness({ remote: true, fetch: async () => new Response("{}", { status: 200 }) });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", "  verify:\n    scenarios:\n      ping: { runner: http, requests: [{ route: api, method: GET, path: /, expect: 200 }] }\n  ready:"));
    const st = await h.local.up(alice, { worktree: WT });
    // The env's first step is queued: its key enqueued again, by the store or by the reconciler, is no second job.
    const [first] = live(h);
    expect(first).toMatchObject({ kind: "provision", idempotency_key: `${st.id}:provision:1` });
    const again = { kind: first!.kind, subject: { kind: "env", id: st.id }, envId: st.id, generation: first!.generation, payload: JSON.parse(first!.payload_json), idempotencyKey: first!.idempotency_key } as Parameters<typeof h.store.enqueue>[0];
    expect(h.store.enqueue(again, { maxAttempts: 3, now: h.clock.now() })).toBeNull();
    await h.controller.tick();
    await h.local.up(alice, { worktree: WT });
    expect(live(h).filter((r) => r.env_id === st.id).map((r) => r.idempotency_key)).toEqual([`${st.id}:provision:1`]);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");

    // verify_run twice: the second is refused while the first is queued.
    const treeId = h.store.getEnv(st.id)!.desired.source!.treeId;
    await h.controller.verify(st.id, { scenario: "ping", treeId });
    await expect(h.controller.verify(st.id, { scenario: "ping", treeId })).rejects.toMatchObject({ code: "busy" });
    expect(live(h).filter((r) => r.kind === "verify")).toHaveLength(1);
    await h.executor.drain();

    // A reap scan asked for twice is the scan already queued.
    const scan = await h.controller.scheduleReap();
    expect(await h.controller.scheduleReap()).toEqual(scan);
    expect(live(h).filter((r) => r.kind === "reap_scan").map((r) => r.id)).toEqual(scan);
    await h.executor.drain();

    // The same image build asked for twice joins the first: one build, one job.
    const img = harness({ images: { registry: "localhost:5000" } });
    const rbb: TokenScope = { principal: "tool:rbb", envs: "own", verbs: ["image.build"], images: { prefixes: ["rbb/"] } };
    const req: Params["image.build"] = {
      project: "shop", output: { push: { repo: "rbb/case-1", tag: "v1" } }, context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "0".repeat(64), content: "RlJPTSBzY3JhdGNo" }] },
      dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 600,
    };
    const a = (await img.api.handle(rbb, "image.build", req)) as { buildId: string };
    const b = (await img.api.handle(rbb, "image.build", req)) as { buildId: string; joined: boolean };
    expect([b.buildId, b.joined]).toEqual([a.buildId, true]);
    expect(live(img).map((r) => [r.kind, r.idempotency_key])).toEqual([["image_build", `${a.buildId}:image_build:1`]]);
  });
});

describe("the executor reads source through its SourceStore (design §5.5)", () => {
  it("fails a sync whose worktree changed since env_up with source_missing, so the next env_up serves the new tree (SEAM-9)", async () => {
    const h = harness();
    const st = await h.local.up(alice, { worktree: WT });
    await h.executor.runOnce(); // provision
    h.git.write(WT, "api/index.ts", "v2");
    await h.executor.drain();
    expect(await h.controller.status(st.id)).toMatchObject({ phase: "failed", lastError: { code: "source_missing" } });
    await h.local.up(alice, { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });
});
