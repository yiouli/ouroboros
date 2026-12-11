import { describe, expect, it } from "vitest";
import { harness, jobKinds, WT } from "./fakes.js";

describe("EnvDirectory (SEAM-12)", () => {
  it("answers an env's record metadata: its runtime, host, served generation and what an I5 call needs", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const [d] = await h.controller.describe([st.id, "env_missing"]);
    expect(d).toMatchObject({
      envId: st.id, generation: 1, servedGeneration: 1,
      target: { runtime: "local-compose", project: "shop", slug: st.slug, generation: 1, handle: h.store.getEnv(st.id)!.handle },
    });
    expect(await h.controller.describe(["env_missing"])).toEqual([]);
  });

  it("lets an executor that has run no job for an env serve its live calls, the host coming from the record, not the caller", async () => {
    const h = harness();
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const fresh = h.freshExecutor();
    const target = { ...(await h.control.find(st.id))!.target, handle: null };
    // The caller names no host: one with no host to act on would be refused ("the env has no host yet").
    const r = await fresh.exec(st.id, target, { service: "api", argv: ["true"] });
    expect(r.code).toBe(0);
    expect(h.runtime.execs.at(-1)).toMatchObject({ service: "api", argv: ["true"] });
    expect((await fresh.upstream(st.id, target)).port).toBeGreaterThan(0);
  });
});

describe("verify's served-generation re-check in the executor (VER-1)", () => {
  for (const which of ["the executor that served it", "a replacement executor"] as const) {
    it(`fails a verify job for a generation the env doesn't serve before running anything, on ${which}`, async () => {
      const h = harness();
      h.git.write(WT, "compose.env.yaml", (await import("./fakes.js")).SPEC.replace("  ready:", "  verify:\n    scenarios:\n      ping: { runner: http, requests: [{ route: api, method: GET, path: /, expect: 200 }] }\n  ready:"));
      const st = await h.local.up("user:alice", { worktree: WT });
      await h.executor.drain();
      const jobId = await h.controller.verify(st.id, { scenario: "ping", treeId: h.store.getEnv(st.id)!.desired.source!.treeId });
      // The record moved on between queueing and claiming, as it can when two control planes race (design §8.5).
      h.store.db.prepare("UPDATE jobs SET generation = 2 WHERE id = ?").run(jobId);
      const ex = which === "a replacement executor" ? h.freshExecutor() : h.executor;
      await ex.drain();
      const job = h.store.getJob(jobId)!;
      expect(job.state).toBe("failed");
      expect(job.error).toMatchObject({ code: "policy", retryable: false, message: expect.stringMatching(/serves generation 1, not 2/) });
      expect(job.result).toBeNull();
      expect(jobKinds(h.store, st.id).at(-1)).toBe("verify:failed");
    });
  }
});
