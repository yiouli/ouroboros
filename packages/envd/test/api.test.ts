import { describe, expect, it } from "vitest";
import { Api } from "../src/local/api.js";
import { IpcError } from "../src/protocol/ipc.js";
import { allowsEnv, allowsMethod, hashToken } from "../src/protocol/tokens.js";
import { harness, WT } from "./fakes.js";

const agentScope = (principal: string, extra = {}) => ({ principal, envs: "own" as const, verbs: "agent" as const, ...extra });

describe("tokens and scopes (design §5.2, §13)", () => {
  it("stores only the hash and rejects unknown, expired and revoked tokens", async () => {
    const h = harness();
    const { token } = h.api.mint(agentScope("relay:s1"), 1);
    expect(h.store.db.prepare("SELECT count(*) AS n FROM tokens WHERE hash = ?").get(hashToken(token))).toEqual({ n: 1 });
    expect(JSON.stringify(h.store.db.prepare("SELECT * FROM tokens").all())).not.toContain(token);
    expect(h.api.authenticate(token).principal).toBe("relay:s1");
    expect(() => h.api.authenticate("pxe_nope")).toThrow(/invalid or expired/);
    h.clock.advance(3_600_001);
    expect(() => h.api.authenticate(token)).toThrow(IpcError);
    const t2 = h.api.mint(agentScope("relay:s2")).token;
    await h.controller.release("relay:s2");
    expect(() => h.api.authenticate(t2)).toThrow(/invalid or expired/);
  });

  it("gives every token a TTL: 72 hours when the caller names none, and refuses none at all (design §14.1)", async () => {
    const h = harness();
    const minted = h.api.mint(agentScope("relay:s3"));
    expect(minted.expiresAt).toBe(h.clock.now() + 72 * 3_600_000);
    const viaIpc = (await h.api.handle(h.admin, "admin.tokenMint", { scope: agentScope("relay:s4") })) as { token: string; expiresAt: number };
    expect(viaIpc.expiresAt).toBe(h.clock.now() + 72 * 3_600_000);
    expect(() => h.api.mint(agentScope("relay:s5"), 0)).toThrow(/TTL must be a positive number of hours/);
    h.clock.advance(72 * 3_600_000 + 1);
    expect(() => h.api.authenticate(minted.token)).toThrow(/invalid or expired/);
    expect(() => h.api.authenticate(viaIpc.token)).toThrow(/invalid or expired/);
  });

  it.each([
    [{ verbs: "agent" }, "env.up", true],
    [{ verbs: "agent" }, "admin.tokenMint", false],
    [{ verbs: ["env.status"] }, "env.down", false],
    [{ verbs: "admin" }, "admin.audit", true],
  ] as const)("%j may call %s: %s", (scope, method, ok) => {
    expect(allowsMethod({ principal: "p", envs: "own", ...scope } as never, method)).toBe(ok);
  });

  it.each([
    [{ envs: "own" }, { principal: "a", project: "shop" }, true],
    [{ envs: "own" }, { principal: "b", project: "shop" }, false],
    [{ envs: "all", project: "blog" }, { principal: "b", project: "shop" }, false],
    [{ envs: ["env_1"] }, { principal: "b", project: "shop" }, true],
  ] as const)("%j on %j: %s", (scope, env, ok) => {
    expect(allowsEnv({ principal: "a", verbs: "agent", ...scope } as never, { id: "env_1", ...env })).toBe(ok);
  });
});

describe("Api", () => {
  it("denies acting on another principal's env, before anything changes", async () => {
    const h = harness();
    const alice = h.api.authenticate(h.api.mint(agentScope("user:alice")).token);
    const bob = h.api.authenticate(h.api.mint(agentScope("user:bob")).token);
    const st = (await h.api.handle(alice, "env.up", { worktree: WT })) as { id: string };
    await expect(h.api.handle(bob, "env.down", { env: st.id })).rejects.toMatchObject({ code: "forbidden" });
    await expect(h.api.handle(bob, "env.up", { worktree: WT })).rejects.toMatchObject({ code: "forbidden" });
    expect((await h.controller.status(st.id)).phase).toBe("provisioning");
    expect((await h.api.handle(bob, "env.list", {}))).toEqual([]);
  });

  it("refuses admin methods to agent tokens", async () => {
    const h = harness();
    const agent = h.api.authenticate(h.api.mint(agentScope("user:alice")).token);
    await expect(h.api.handle(agent, "admin.tokenMint", { scope: agentScope("x") })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("rate-limits env.up per principal", async () => {
    const h = harness();
    const s = h.api.authenticate(h.api.mint(agentScope("user:alice")).token);
    for (let i = 0; i < 30; i++) await h.api.handle(s, "env.up", { worktree: WT });
    await expect(h.api.handle(s, "env.up", { worktree: WT })).rejects.toMatchObject({ code: "busy" });
    h.clock.advance(61_000);
    await expect(h.api.handle(s, "env.up", { worktree: WT })).resolves.toBeDefined();
  });

  it("waits for ready with progress messages when waitSeconds is set", async () => {
    const h = harness();
    h.executor.start();
    const phases: string[] = [];
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT, waitSeconds: 5 }, (p) => phases.push(p))) as { phase: string };
    await h.executor.stop();
    expect(st.phase).toBe("ready");
    expect(phases[0]).toBe("provisioning");
    expect(phases.at(-1)).toBe("ready");
  });

  it("waits through a sleep still running to the wake after it, rather than answer ready", async () => {
    const h = harness();
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    await h.controller.sleep(st.id);
    expect(h.store.activeJob(st.id)?.kind).toBe("sleep");
    // The executor runs the sleep only once env.up is already waiting.
    let started = false;
    const woke = (await h.api.handle(h.admin, "env.up", { worktree: WT, waitSeconds: 5 }, () => {
      if (!started) (started = true, h.executor.start());
    })) as { phase: string };
    const done = h.store.jobsFor(st.id, ["succeeded"]).map((j) => j.kind);
    await h.executor.stop();
    expect(woke.phase).toBe("ready");
    expect(done.lastIndexOf("wake")).toBeGreaterThan(done.lastIndexOf("sleep"));
  });

  it("audits every call with redacted arguments, including failures", async () => {
    const h = harness();
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    await h.api.handle(h.admin, "env.exec", { env: st.id, service: "api", argv: ["curl", "-H", "Authorization: Bearer abcdefghijklmnop"] });
    await expect(h.api.handle(h.admin, "env.status", { env: "nope" })).rejects.toThrow();
    const rows = h.store.audit();
    expect(rows.map((r) => r.action)).toEqual(["env.status", "env.exec", "env.up"]);
    expect(JSON.stringify(rows[1]!.detail)).not.toContain("abcdefghijklmnop");
    expect(rows[2]!.env_id).toBe(st.id);
  });

  it("redacts secrets in logs and exec output", async () => {
    const h = harness();
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    const { lines } = (await h.api.handle(h.admin, "env.logs", { env: st.id })) as { lines: { line: string }[] };
    expect(lines.map((l) => l.line)).toEqual(["listening on 3003", "DATABASE_URL=postgres://app:[REDACTED]@db/app"]);
  });

  it("redacts the project's own secret values from exec output and SQL results, whatever their shape (design §14.5)", async () => {
    const h = harness({ secrets: { STRIPE_KEY: "plain-value-7d3f" } });
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    h.runtime.execResult = (r) => r.argv.includes("psql")
      ? { code: 0, stdout: "name,value\nSTRIPE_KEY,plain-value-7d3f\n", stderr: "", truncated: false }
      : { code: 0, stdout: "STRIPE_KEY=plain-value-7d3f", stderr: "warn plain-value-7d3f", truncated: false };
    const out = (await h.api.handle(h.admin, "env.exec", { env: st.id, service: "api", argv: ["cat", "/run/secrets/STRIPE_KEY"] })) as { stdout: string; stderr: string };
    expect(out.stdout).toBe("STRIPE_KEY=[REDACTED]");
    expect(out.stderr).toBe("warn [REDACTED]");
    const sql = (await h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", db: "app", query: "select 1" })) as { rows: string[][] };
    expect(sql.rows).toEqual([["STRIPE_KEY", "[REDACTED]"]]);
  });

  it("does not offer methods later milestones implement", async () => {
    const h = harness();
    await expect(h.api.handle(h.admin, "admin.verifyApprove", { project: "shop", scenario: "x" })).rejects.toMatchObject({ code: "invalid" });
  });

  it("GH-598: names this machine's gateway port in an env's URLs, whatever port the control plane built them with", async () => {
    // A hosted control plane builds every env's URLs for one port; this machine's gateway listens on its own.
    const h = harness();
    const api = new Api({ control: h.control, tokens: h.store, rpc: h.executor, clock: h.clock, local: h.local, gateway: { port: 7492, domain: "localhost" } });
    const admin = api.authenticate(api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token);
    const up = (await api.handle(admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    const built = (await h.controller.status(up.id)).urls;
    expect(Object.values(built).length).toBeGreaterThan(0);
    expect(Object.values(built).every((u) => u.includes(":7480"))).toBe(true);
    const port = (urls: Record<string, string>) => [...new Set(Object.values(urls).map((u) => new URL(u).port))];
    const st = (await api.handle(admin, "env.status", { env: up.id })) as { urls: Record<string, string> };
    expect(port(st.urls)).toEqual(["7492"]);
    expect(Object.keys(st.urls)).toEqual(Object.keys(built));
    const [listed] = (await api.handle(admin, "env.list", {})) as { urls: Record<string, string> }[];
    expect(port(listed!.urls)).toEqual(["7492"]);
    const again = (await api.handle(admin, "env.up", { worktree: WT })) as { urls: Record<string, string> };
    expect(port(again.urls)).toEqual(["7492"]);
  });

  it("GH-602: refuses exec and sql on an env whose host is asleep, rather than answer as if the command ran", async () => {
    const h = harness({ remote: true });
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await h.executor.drain();
    await h.api.handle(h.admin, "env.sleep", { env: st.id });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    const execs = h.runtime.count("exec");
    await expect(h.api.handle(h.admin, "env.exec", { env: st.id, service: "api", argv: ["true"] }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/is sleeping.*env_up|pixie-env up/) });
    await expect(h.api.handle(h.admin, "env.sql", { env: st.id, service: "postgres", db: "app", query: "select 1" }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/is sleeping/) });
    expect(h.runtime.count("exec")).toBe(execs);
    // Woken, the same exec runs.
    await h.api.handle(h.admin, "env.up", { worktree: WT });
    await h.executor.drain();
    expect(await h.api.handle(h.admin, "env.exec", { env: st.id, service: "api", argv: ["true"] })).toMatchObject({ code: 0, stdout: "ran true" });
  });
});
