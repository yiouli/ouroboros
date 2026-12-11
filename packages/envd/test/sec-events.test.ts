import { describe, expect, it } from "vitest";
import { harness, WT } from "./fakes.js";

const LOG = "FATAL: password authentication failed for user app-secret-line";

/** Every row of every table in the store, as text. */
const dump = (db: { prepare(sql: string): { all(): unknown[] } }) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join("\n");

describe("what reaches the control plane of a failure (design §5.4, §14.2)", () => {
  it("gives job events and errors fixed wording and a code, never log lines or command output; a boot's log tail stays with the executor (SEC-3)", async () => {
    const h = harness();
    h.runtime.bootExit = 1;
    h.runtime.bootLog = [LOG];
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const s = await h.controller.status(st.id);
    expect([s.phase, s.lastError?.code]).toEqual(["failed", "boot_failed"]);
    expect(s.lastError!.message).toBe("compose up exited 1; its output stays on the env's host: read it with env_logs");
    expect(dump(h.store.db)).not.toContain("password authentication");
    // An after_up hook's command and stderr stay on the host too.
    h.runtime.bootExit = 0;
    h.runtime.execResult = (req) => ({ code: req.argv.join(" ").includes("./bin/warm") ? 1 : 0, stdout: "", stderr: LOG, truncated: false });
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).lastError!.message).toBe("after_up hook 1 on api exited 1; read its output with env_logs");
    const text = dump(h.store.db);
    expect(text).not.toContain("password authentication");
    expect(text).not.toContain("./bin/warm");
  });
});

describe("secrets (design §14.2)", () => {
  it("are resolved by the executor at stage, redacted in job events and audit, and never reach the control plane (SEC-1)", async () => {
    const h = harness({ secrets: { STRIPE_KEY: "sk_live_9f8e7d6c" } });
    let staged: Record<string, string> = {};
    const stage = h.runtime.stage.bind(h.runtime);
    h.runtime.stage = async (hd, c, secrets) => ((staged = secrets), stage(hd, c, secrets));
    const up = h.runtime.up.bind(h.runtime);
    // A step that prints the value, as a command's output might.
    h.runtime.up = async (hd, c, req, ctx) => (ctx.log({ level: "info", msg: `using key ${staged.STRIPE_KEY}` }), up(hd, c, req, ctx));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(staged).toEqual({ STRIPE_KEY: "sk_live_9f8e7d6c" });
    const events = JSON.stringify(h.store.recentEnvEvents(st.id, 200));
    expect(events).toContain("using key ");
    expect(events).not.toContain("sk_live_9f8e7d6c");
    await h.api.handle(h.admin, "env.exec", { env: st.id, service: "api", argv: ["echo", "sk_live_9f8e7d6c"] });
    // The call is audited, with the value it carried redacted.
    const audit = (h.store.db.prepare("SELECT actor, action, env_id, detail_json FROM audit WHERE action = 'env.exec'").all() as { actor: string; action: string; env_id: string; detail_json: string }[]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "user:alice", env_id: st.id });
    expect(JSON.parse(audit[0]!.detail_json)).toMatchObject({ service: "api", argv: ["echo", "[REDACTED]"] });
    const tables = (h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables.filter((t) => JSON.stringify(h.store.db.prepare(`SELECT * FROM "${t}"`).all()).includes("sk_live_9f8e7d6c"))).toEqual([]);
  });

  it("are redacted from the env's log lines that env_logs returns, by their resolved values (SEC-1)", async () => {
    const h = harness({ secrets: { STRIPE_KEY: "zq-plain-4e5d6c7b" } });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    h.runtime.logs = async function* () {
      yield { at: 1, service: "api", line: "booting with key zq-plain-4e5d6c7b" };
      yield { at: 2, service: "api", line: "listening on 3003" };
    };
    const { lines } = (await h.api.handle(h.admin, "env.logs", { env: st.id })) as { lines: { line: string }[] };
    expect(lines.map((l) => l.line)).toEqual(["booting with key [REDACTED]", "listening on 3003"]);
  });
});
