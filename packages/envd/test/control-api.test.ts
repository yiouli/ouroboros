import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Api } from "../src/local/api.js";
import type { AuditEntry, ControlApi, EnvRecord, LocalOps } from "../src/protocol/control.js";
import type { AgentRpc } from "../src/protocol/live.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import type { EnvStatus } from "../src/protocol/types.js";
import { SqliteStore } from "../src/control/store-sqlite.js";
import { JOB_KINDS } from "../src/protocol/index.js";
import { FakeClock, harness, WT } from "./fakes.js";

const record: EnvRecord = {
  id: "env_1", slug: "feat-1a2b", project: "shop", principal: "user:alice", envKey: "key-1", phase: "ready", shipIgnored: [".env"],
  target: { runtime: "local-compose", handle: null, project: "shop", envKey: "key-1", slug: "feat-1a2b", source: null, gateway: { port: 7480, domain: "localhost" }, generation: 1 },
};

/** A control plane that answers from memory and remembers every call: nothing but the ControlApi. */
function fakeControl() {
  const calls: string[] = [];
  const audits: AuditEntry[] = [];
  const status = (tree?: string): EnvStatus => ({ id: "env_1", envKey: "key-1", slug: "feat-1a2b", phase: "ready", worktreeTreeId: tree ?? "t1", servedTreeId: "t1", behind: tree !== undefined && tree !== "t1" } as EnvStatus);
  const control = new Proxy({} as ControlApi, {
    get: (_t, k: string) => async (...a: unknown[]) => {
      calls.push(`${k}(${a.filter((x) => typeof x !== "function").map((x) => JSON.stringify(x)).join(", ")})`);
      if (k === "find") return a[0] === "env_1" || a[0] === "feat-1a2b" ? record : null;
      if (k === "findByKey") return a[0] === "key-1" ? record : null;
      if (k === "status" || k === "up") return status(k === "status" ? a[1] as string | undefined : undefined);
      if (k === "down") return { ...status(), phase: "destroying" };
      if (k === "audit") audits.push(a[0] as AuditEntry);
      return undefined;
    },
  });
  return { control, calls, audits };
}

const local = (tree: string): LocalOps => ({
  prepareUp: async () => ({ project: "shop", envKey: "key-1", slug: "feat-1a2b", branch: "feat", runtime: "local-compose", source: { treeId: tree, headSha: "h", dirty: false }, specDigest: "d" }), envKeyFor: async () => undefined, worktreeOf: (k) => (k === "key-1" ? "/work/shop" : undefined),
  currentTree: async (key, ship) => (key === "key-1" && ship[0] === ".env" ? tree : null), gateHash: async () => "", evidenceManifest: () => null,
  bundlePath: (id) => id, secretValues: async () => ["sk_live_123"],
});

describe("the local API's I2 handler on I12 (SEAM-2)", () => {
  const alice: TokenScope = { principal: "user:alice", envs: "own", verbs: "agent" };

  it("answers env_status from the control plane, with behind against the tree the worktree holds now", async () => {
    const { control, calls } = fakeControl();
    const api = new Api({ control, local: local("t2"), tokens: new SqliteStore(":memory:"), rpc: {} as AgentRpc, clock: new FakeClock() });
    expect(await api.handle(alice, "env.status", { env: "feat-1a2b" })).toMatchObject({ id: "env_1", behind: true, worktreeTreeId: "t2", worktree: "/work/shop" });
    expect(calls).toEqual(expect.arrayContaining(['find("feat-1a2b")', 'status("env_1", "t2")']));
    expect(calls.some((c) => c.startsWith('activity(["env_1"]'))).toBe(true);
  });

  it("sends env_down through I12, refuses another principal's env, and audits each call with the project's secrets redacted", async () => {
    const { control, calls, audits } = fakeControl();
    const api = new Api({ control, local: local("t1"), tokens: new SqliteStore(":memory:"), rpc: {} as AgentRpc, clock: new FakeClock() });
    expect(await api.handle(alice, "env.down", { env: "env_1" })).toMatchObject({ phase: "destroying" });
    expect(calls).toContain('down("env_1")');
    await expect(api.handle({ principal: "user:bob", envs: "own", verbs: "agent" }, "env.down", { env: "env_1" })).rejects.toMatchObject({ code: "forbidden" });
    expect(calls.filter((c) => c.startsWith("down"))).toHaveLength(1);
    await api.handle(alice, "env.exec", { env: "env_1", service: "api", argv: ["echo", "sk_live_123"] }).catch(() => {});
    expect(audits.map((a) => [a.actor, a.action])).toEqual([["user:alice", "env.down"], ["user:bob", "env.down"], ["user:alice", "env.exec"]]);
    expect(JSON.stringify(audits)).not.toContain("sk_live_123");
  });

  it("refuses env_up on a worktree whose env belongs to another principal before it reaches the control plane's up", async () => {
    const { control, calls } = fakeControl();
    const api = new Api({ control, local: local("t1"), tokens: new SqliteStore(":memory:"), rpc: {} as AgentRpc, clock: new FakeClock() });
    await expect(api.handle({ principal: "user:bob", envs: "own", verbs: "agent" }, "env.up", { worktree: "/work/shop" })).rejects.toMatchObject({ code: "forbidden" });
    expect(calls.some((c) => c.startsWith("up("))).toBe(false);
    await api.handle(alice, "env.up", { worktree: "/work/shop" });
    expect(calls.filter((c) => c.startsWith("up("))).toEqual([expect.stringContaining('"user:alice", {"project":"shop","envKey":"key-1"')]);
  });

  it("exports the seams as @pixie/envd/protocol and the control plane as @pixie/envd/control (SEAM-2)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, { default: string }> };
    expect(pkg.exports["./protocol"]?.default).toBe("./dist/protocol/index.js");
    expect(pkg.exports["./control"]?.default).toBe("./dist/control/index.js");
    const barrel = readFileSync(new URL("../src/protocol/index.ts", import.meta.url), "utf8");
    for (const m of ["jobs", "ipc", "control", "live", "tokens", "types"]) expect(barrel).toContain(`export * from "./${m}.js";`);
    expect(readFileSync(new URL("../src/protocol/control.ts", import.meta.url), "utf8")).toMatch(/export interface ControlApi \{/);
  });

  it("defines each seam in its own file: I4's job types in jobs.ts, I5's AgentRpc in live.ts and I2's Method and Params in ipc.ts (SEAM-2)", () => {
    // The seams are types, which a runtime import can't see, so each is checked where it's declared, not re-exported.
    const src = (f: string) => readFileSync(new URL(`../src/protocol/${f}.ts`, import.meta.url), "utf8");
    const declares = (f: string, name: string) => new RegExp(`^export (?:interface|type) ${name}\\b`, "m").test(src(f));
    for (const name of ["JobKind", "JobPayloads", "JobSpec", "Job", "JobEvent", "JobReport", "JobSource", "ImageRpc", "ImageRecords"]) {
      expect(declares("jobs", name), `jobs.ts declares ${name}`).toBe(true);
    }
    expect(declares("live", "AgentRpc"), "live.ts declares AgentRpc").toBe(true);
    for (const name of ["Method", "Params", "Results"]) expect(declares("ipc", name), `ipc.ts declares ${name}`).toBe(true);
    // Each is declared once, in its own file: jobs.ts only re-exports I5's types from live.ts.
    for (const f of ["jobs", "ipc", "control", "tokens", "types"]) expect(declares(f, "AgentRpc"), `${f}.ts declares AgentRpc`).toBe(false);
    for (const f of ["jobs", "live", "control", "tokens", "types"]) expect(declares(f, "Method"), `${f}.ts declares Method`).toBe(false);
    for (const f of ["ipc", "live", "control", "tokens", "types"]) expect(declares(f, "JobKind"), `${f}.ts declares JobKind`).toBe(false);
    // I4's job kinds are every kind the design names, in the union and its runtime list alike.
    const kinds = ["provision", "sync", "build", "start", "seed", "sleep", "wake", "destroy", "extend", "reset_data", "verify", "reap_scan", "image_build"];
    expect([...JOB_KINDS]).toEqual(kinds);
    const union = /export type JobKind =([^;]+);/.exec(src("jobs"))![1]!;
    expect([...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1])).toEqual(kinds);
    // AgentRpc carries I5's live operations; Method carries the env verbs of I2.
    const rpc = /export interface AgentRpc \{([\s\S]*?)\n\}/.exec(src("live"))![1]!;
    for (const op of ["exec", "logs", "upstream", "scenarios", "forward", "sqlDefaults"]) expect(rpc).toMatch(new RegExp(`^\\s+${op}\\(`, "m"));
    const method = /export type Method =([^;]+);/.exec(src("ipc"))![1]!;
    for (const m of ["env.up", "env.status", "env.logs", "env.exec", "env.sql", "env.down", "admin.tokenMint", "image.build"]) expect(method).toContain(`"${m}"`);
  });
});

describe("ControlApi.resolve self-hosted (SEAM-13)", () => {
  it("answers a project by name, with this envd's own executor, and refuses one the operator config lacks or a remote", async () => {
    const h = harness();
    const executor = { id: "agent-1", relayKey: "", brokerUrl: "" };
    expect(await h.control.resolve({ project: "shop" })).toEqual({ project: "shop", executor });
    await expect(h.control.resolve({ project: "nope" })).rejects.toMatchObject({ code: "not_found" });
    await expect(h.control.resolve({ repoRemote: "git@github.com:acme/other.git" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("is asked before env_up reaches the control plane's up", async () => {
    const h = harness();
    const calls: string[] = [];
    const resolve = h.control.resolve.bind(h.control);
    h.control.resolve = async (r) => (calls.push(`resolve:${r.project}`), resolve(r));
    const up = h.control.up.bind(h.control);
    h.control.up = async (p, r) => (calls.push("up"), up(p, r));
    await h.api.handle(h.admin, "env.up", { worktree: WT });
    expect(calls).toEqual(["resolve:shop", "up"]);
  });
});
