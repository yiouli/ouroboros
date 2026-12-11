import { describe, expect, it } from "vitest";
import { hashToken } from "../src/protocol/tokens.js";
import { harness, SPEC, WT } from "./fakes.js";

const MARKER = "pixie-marker-7f3a9c";

/** Every row of every table in the store, as text. */
function dump(db: { prepare(sql: string): { all(): unknown[] } }): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  return tables.map((t) => `${t}\n${JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())}`).join("\n");
}

describe("the control plane is metadata-only (design §4.3, §5.3)", () => {
  it("keeps nothing of a spec in its store: a marker in a label is in no table after a full lifecycle, and no worktree path in envs, projects or env jobs (SEAM-6, SEAM-10)", async () => {
    const h = harness({ secrets: { STRIPE_KEY: "sk_live_x" } });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("services:\n  web:\n", `services:\n  web:\n    labels: { note: ${MARKER} }\n`));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    // The executor's compile has it: the marker reached the stack, so a clean dump means the store never took it.
    expect(JSON.stringify(h.compiled(st.id).files)).toContain(MARKER);
    await h.controller.rebuild(st.id, ["api"]);
    await h.executor.drain();
    await h.controller.resetData(st.id);
    await h.executor.drain();
    await h.controller.sleep(st.id);
    await h.executor.drain();
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.controller.down(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("destroyed");
    const text = dump(h.store.db);
    expect(text.split(MARKER).length - 1).toBe(0);
    // Nor a path or a secret.
    expect(text).not.toContain("sk_live_x");
    // No worktree path in the control plane's own records: envs, projects and env jobs. An image build's request
    // carries its git context whole when self-hosted (design §5.4), and the local API's worktrees table is the index.
    const records = JSON.stringify([
      h.store.db.prepare("SELECT * FROM envs").all(), h.store.db.prepare("SELECT * FROM projects").all(),
      h.store.db.prepare("SELECT * FROM jobs WHERE kind <> 'image_build'").all(),
    ]);
    expect(records).not.toContain(WT);
    expect(h.worktrees.get(h.store.getEnv(st.id)!.env_key)).toBe(WT);
  });

  it("keeps no worktree path in any table after API calls, env.up and env.status {worktree} among them, but the local API's worktrees index and a self-hosted image build's request (SEAM-10)", async () => {
    // Remote, so the env's images build on the builder VM through image_build jobs, whose self-hosted request names
    // the repository to pack from (design §5.4): the one record outside the worktrees index allowed to hold the path.
    const h = harness({ remote: true });
    const up = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("ready");
    await h.api.handle(h.admin, "env.status", { worktree: WT });
    await h.api.handle(h.admin, "env.status", { env: up.id });
    await h.api.handle(h.admin, "env.list", {});
    h.git.write(WT, "api/index.ts", "v2");
    await h.api.handle(h.admin, "env.up", { worktree: WT, hold: "3h" });
    await h.executor.drain();
    // env.rebuild waits for the env to be ready again, so the executor runs while it waits.
    const rebuilt = h.api.handle(h.admin, "env.rebuild", { env: up.id, services: ["api"] });
    await new Promise((r) => setTimeout(r, 10));
    await h.executor.drain();
    await rebuilt;
    // A worktree that changes between env_up and its sync fails the sync with source_missing, an error the
    // control plane keeps on the job and the env; the next env_up serves the new tree.
    h.git.write(WT, "api/index.ts", "v3");
    await h.api.handle(h.admin, "env.up", { worktree: WT });
    h.git.write(WT, "api/index.ts", "v4");
    await h.executor.drain();
    expect((await h.controller.status(up.id)).lastError?.code).toBe("source_missing");
    await h.api.handle(h.admin, "env.up", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("ready");
    await h.api.handle(h.admin, "env.sleep", { env: up.id });
    await h.executor.drain();
    // Calls that fail are audited too, with their params and error.
    await expect(h.api.handle(h.admin, "env.up", { worktree: WT, hold: "soon" })).rejects.toMatchObject({ code: "invalid" });
    await expect(h.api.handle(h.admin, "env.up", { worktree: WT, runtime: "local-compose" })).rejects.toThrow();
    await h.api.handle(h.admin, "env.status", { worktree: `${WT}/api` });
    await expect(h.api.handle(h.admin, "env.status", { worktree: `${WT}-gone` })).rejects.toMatchObject({ code: "not_found" });
    await h.api.handle(h.admin, "env.down", { env: up.id });
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("destroyed");

    const tables = (h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    // The tables that hold an env's history, each of which this lifecycle wrote to.
    expect(tables).toEqual(expect.arrayContaining(["audit", "events", "job_events", "jobs", "envs", "projects", "image_builds", "worktrees"]));
    const auditActions = (h.store.db.prepare("SELECT action FROM audit").all() as { action: string }[]).map((r) => r.action);
    expect(auditActions).toEqual(expect.arrayContaining(["env.up", "env.status", "env.list", "env.rebuild", "env.sleep", "env.down"]));
    let exempt = 0;
    // Every row that holds the path, by table, so a failure names each table it reached.
    const leaks: string[] = [];
    for (const t of tables) {
      const rows = h.store.db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[];
      if (t === "worktrees") {
        expect(rows.map((r) => r.worktree)).toContain(WT);
        continue;
      }
      expect(rows.length > 0 || !["audit", "events", "job_events", "jobs"].includes(t), `${t} has rows`).toBe(true);
      for (const r of rows) {
        const kept = { ...r };
        // A self-hosted image build's request carries its git context whole: the job's payload and the build's request.
        if (t === "jobs" && r.kind === "image_build") { delete kept.payload_json; exempt++; }
        if (t === "image_builds") { delete kept.request_json; exempt++; }
        if (JSON.stringify(kept).includes(WT)) leaks.push(`${t}: ${JSON.stringify(kept)}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(exempt).toBeGreaterThan(0);
    // The audit says which env each call touched: env.status {worktree} names the env key, not the path.
    const statusByWorktree = (h.store.db.prepare("SELECT detail_json FROM audit WHERE action = 'env.status'").all() as { detail_json: string }[])
      .map((r) => JSON.parse(r.detail_json) as Record<string, unknown>);
    expect(statusByWorktree).toContainEqual({ envKey: h.store.getEnv(up.id)!.env_key });
  });

  it("holds tokens in its tokens table only as their sha256 hashes: no minted token's value is in any table (SEAM-10)", async () => {
    const h = harness();
    const direct = h.api.mint({ principal: "user:bob", envs: "own", verbs: "agent" }).token;
    const viaCall = ((await h.api.handle(h.admin, "admin.tokenMint", { scope: { principal: "session:s1", envs: "own", verbs: "agent" }, ttlHours: 8 })) as { token: string }).token;
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    await h.api.handle(h.api.authenticate(viaCall), "env.status", { worktree: WT }).catch(() => null);
    const cols = (h.store.db.prepare("PRAGMA table_info(tokens)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(["id", "hash", "principal", "scope_json", "created_at", "expires_at", "revoked_at"]);
    const rows = h.store.db.prepare("SELECT hash, principal FROM tokens").all() as { hash: string; principal: string }[];
    expect(rows).toEqual(expect.arrayContaining([{ hash: hashToken(direct), principal: "user:bob" }, { hash: hashToken(viaCall), principal: "session:s1" }]));
    for (const r of rows) expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
    const text = dump(h.store.db);
    for (const t of [direct, viaCall]) {
      expect(t).toMatch(/^pxe_/);
      expect(text).not.toContain(t);
      expect(text).not.toContain(t.slice(4, 20));
    }
    // The local API's worktrees table, beside the tokens, is where the env's path is kept.
    expect(h.store.db.prepare("SELECT worktree FROM worktrees WHERE env_key = ?").get(h.store.getEnv(st.id)!.env_key)).toEqual({ worktree: WT });
  });
});
