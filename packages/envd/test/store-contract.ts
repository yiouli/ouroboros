/**
 * The store contract (design §4.3): every Store implementation, SQLite here and Postgres in @pixie/env-cloud,
 * runs these cases through the asynchronous interface the controller uses.
 */
import { describe, expect, it } from "vitest";
import type { Store } from "../src/control/store.js";

const desired = { source: { treeId: "t1", headSha: "h1", dirty: false, branch: "main" }, specDigest: "d1", forceBuild: [], destroy: false, sleep: false, host: { params: {} } };
const job = (envId: string, kind: "sync" | "start", generation = 1) =>
  ({ kind, subject: { kind: "env" as const, id: envId }, envId, generation, payload: { runtime: "local-compose", handle: null } as never, idempotencyKey: `${envId}:${kind}:${generation}` });

export function storeContract(name: string, open: () => Promise<Store>): void {
  describe(`the store contract: ${name}`, () => {
    it("keeps a project's envs by id, slug and env key, and lists the live ones", async () => {
      const s = await open();
      const p = await s.upsertProject("shop", {}, 1);
      expect(await s.upsertProject("shop", {}, 2)).toBe(p);
      await s.insertEnv({ id: "env_1", slug: "feat-1a2b", envKey: "k1", projectId: p, name: null, worktree: null, branch: "main", owner: "alice", principal: "user:alice", runtime: "local-compose", desired: desired as never, now: 1, idleDeadline: 10, hardDeadline: 20 });
      expect(await s.getEnv("env_1")).toMatchObject({ id: "env_1", slug: "feat-1a2b", env_key: "k1", project: "shop", phase: "requested", generation: 1, desired });
      expect((await s.getEnv("feat-1a2b"))?.id).toBe("env_1");
      expect((await s.findEnvByKey(p, "k1"))?.id).toBe("env_1");
      await s.updateEnv("env_1", { phase: "destroyed" }, 3);
      expect(await s.listEnvs()).toEqual([]);
      expect((await s.listEnvs({ includeDestroyed: true })).map((e) => e.id)).toEqual(["env_1"]);
    });

    it("keeps an env's public token and provider, unset until written (design §9.5)", async () => {
      const s = await open();
      const p = await s.upsertProject("shop", {}, 1);
      await s.insertEnv({ id: "env_p", slug: "feat-9z9z", envKey: "kp", projectId: p, name: null, worktree: null, branch: "main", owner: "alice", principal: "user:alice", runtime: "local-compose", desired: desired as never, now: 1, idleDeadline: 10, hardDeadline: 20 });
      expect(await s.getEnv("env_p")).toMatchObject({ public_token: null, public_provider: null });
      await s.updateEnv("env_p", { public_token: "k3f9x2a7qd", public_provider: "pixie" }, 2);
      expect(await s.getEnv("env_p")).toMatchObject({ public_token: "k3f9x2a7qd", public_provider: "pixie" });
    });

    it("queues a job once per idempotency key, leases it to one claimer, and keeps its events", async () => {
      const s = await open();
      const p = await s.upsertProject("shop", {}, 1);
      await s.insertEnv({ id: "env_2", slug: "feat-2b3c", envKey: "k2", projectId: p, name: null, worktree: null, branch: "main", owner: "alice", principal: "user:alice", runtime: "local-compose", desired: desired as never, now: 1, idleDeadline: 10, hardDeadline: 20 });
      const id = await s.enqueue(job("env_2", "sync"), { maxAttempts: 3, now: 1 });
      expect(id).toBeTruthy();
      expect(await s.enqueue(job("env_2", "sync"), { maxAttempts: 3, now: 2 })).toBeNull();
      expect((await s.activeJob("env_2"))?.id).toBe(id);
      expect((await s.claimable(5, 10)).map((j) => j.id)).toEqual([id]);
      const claimed = await s.leaseJob(id!, "agent-1", 5, 60_000);
      expect(claimed).toMatchObject({ id, attempt: 1, leaseExpiresAt: 60_005 });
      expect(await s.leaseJob(id!, "agent-2", 6, 60_000)).toBeNull();
      expect(await s.claimable(6, 10)).toEqual([]);
      await s.addJobEvents(id!, [{ at: 7, level: "info", msg: "sync started" }]);
      await s.finishJob(id!, "succeeded", 8, { ok: true });
      expect(await s.getJob(id!)).toMatchObject({ state: "succeeded", result: { ok: true } });
      expect((await s.recentEnvEvents("env_2")).map((e) => e.msg)).toContain("sync started");
    });

    it("holds a queued job back until its time", async () => {
      const s = await open();
      const p = await s.upsertProject("shop", {}, 1);
      await s.insertEnv({ id: "env_3", slug: "feat-3c4d", envKey: "k3", projectId: p, name: null, worktree: null, branch: "main", owner: "alice", principal: "user:alice", runtime: "local-compose", desired: desired as never, now: 1, idleDeadline: 10, hardDeadline: 20 });
      const id = (await s.enqueue(job("env_3", "sync"), { maxAttempts: 3, now: 1 }))!;
      await s.holdJob(id, 50);
      expect(await s.claimable(49, 10)).toEqual([]);
      expect((await s.claimable(50, 10)).map((j) => j.id)).toEqual([id]);
    });

    it("commits a transaction's writes together, rolls them all back when it throws, and runs one transaction at a time", async () => {
      const s = await open();
      const p = await s.upsertProject("shop", {}, 1);
      const env = (id: string) => ({ id, slug: id, envKey: id, projectId: p, name: null, worktree: null, branch: "main", owner: "alice", principal: "user:alice", runtime: "local-compose", desired: desired as never, now: 1, idleDeadline: 10, hardDeadline: 20 });
      await expect(s.tx(async (t) => {
        await t.insertEnv(env("env_a"));
        await t.updateEnv("env_a", { phase: "ready" }, 2);
        throw new Error("boom");
      })).rejects.toThrow("boom");
      expect(await s.getEnv("env_a")).toBeUndefined();
      const order: string[] = [];
      await Promise.all([
        s.tx(async (t) => {
          order.push("first in");
          await t.insertEnv(env("env_b"));
          await new Promise((r) => setTimeout(r, 20));
          await t.tx(async (n) => n.updateEnv("env_b", { phase: "ready" }, 3));
          order.push("first out");
        }),
        s.tx(async (t) => {
          order.push("second in");
          expect((await t.getEnv("env_b"))?.phase).toBe("ready");
          order.push("second out");
        }),
      ]);
      expect(order).toEqual(["first in", "first out", "second in", "second out"]);
    });

    it("gives each event an increasing cursor and answers the ones after a cursor (SEAM-11)", async () => {
      const s = await open();
      const a = await s.appendEvent({ type: "phase", env: "env_1", phase: "ready", generation: 1, servedGeneration: 1 }, 1);
      const b = await s.appendEvent({ type: "routes", env: "env_1", slug: "feat-1a2b", routes: [], wakeOnRequest: false }, 2);
      expect(Number(b)).toBeGreaterThan(Number(a));
      expect(await s.eventsSince(undefined, 10)).toEqual([
        { cursor: a, type: "phase", env: "env_1", phase: "ready", generation: 1, servedGeneration: 1 },
        { cursor: b, type: "routes", env: "env_1", slug: "feat-1a2b", routes: [], wakeOnRequest: false },
      ]);
      expect((await s.eventsSince(a, 10)).map((e) => e.cursor)).toEqual([b]);
      expect(await s.eventsSince(a, 0)).toEqual([]);
    });

    it("finds a token by its hash until it's revoked", async () => {
      const s = await open();
      await s.insertToken("hash-1", { principal: "user:alice", envs: "own", verbs: "agent" }, 1, null);
      expect((await s.tokenByHash("hash-1"))?.principal).toBe("user:alice");
      await s.revokeTokens("user:alice", 2);
      expect((await s.tokenByHash("hash-1"))?.revoked_at).toBe(2);
    });

    it("gives a lock's turn to one ask at a time, oldest first, and drops asks not renewed in time (pixie-env lock)", async () => {
      const s = await open();
      const ask = (holder: string, now: number) => s.askLock("shop", "slack", holder, `m-${holder}`, now, 30);
      expect(await ask("a", 1)).toEqual({ held: true, holder: { machine: "m-a", since: 1 }, ahead: 0 });
      expect(await ask("b", 2)).toEqual({ held: false, holder: { machine: "m-a", since: 1 }, ahead: 0 });
      expect(await ask("c", 3)).toEqual({ held: false, holder: { machine: "m-a", since: 1 }, ahead: 1 });
      expect((await s.askLock("shop", "other", "c", "m-c", 3, 30)).held).toBe(true);
      // a renews; b and c keep asking. a gives the turn back, and b, the oldest ask, gets it over c.
      expect((await ask("a", 20)).held).toBe(true);
      await s.releaseLock("shop", "slack", "a");
      expect((await ask("c", 21)).held).toBe(false);
      expect(await ask("b", 22)).toEqual({ held: true, holder: { machine: "m-b", since: 21 }, ahead: 0 });
      // b crashes: nobody renews its turn, so 30 after its last ask it is dropped, and c gets the turn.
      expect((await ask("c", 40)).held).toBe(false);
      expect(await ask("c", 52)).toEqual({ held: true, holder: { machine: "m-c", since: 52 }, ahead: 0 });
    });
  });
}
