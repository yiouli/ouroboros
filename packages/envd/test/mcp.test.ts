import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer, INSTRUCTIONS } from "../src/mcp/server.js";
import { toCall as cliCall } from "../src/cli.js";
import { TOOLS } from "../src/mcp/tools.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import { harness, WT } from "./fakes.js";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

/** An MCP client talking to the real server over InMemoryTransport, backed by the API with a scoped token. */
async function connect(h: ReturnType<typeof harness>, scope: TokenScope, cwd = WT) {
  const server = createMcpServer((m, p, onProgress) => h.api.handle(scope, m, p, (phase, message) => onProgress?.({ type: "progress", id: 0, phase, message })), { cwd });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  stops.push(() => client.close());
  return client;
}
const agent = (principal: string): TokenScope => ({ principal, envs: "own", verbs: "agent" });
const json = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content)[0]!.text);

describe("pixie-env MCP server (I1 over I2)", () => {
  it("lists the design's tools and describes them in its instructions", async () => {
    const h = harness();
    const c = await connect(h, agent("user:alice"));
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual([
      "env_up", "env_wait", "env_status", "env_logs", "env_exec", "env_sql", "env_rebuild", "env_reset_data",
      "verify_run", "verify_list", "evidence_get", "env_sleep", "env_down", "env_extend", "env_list",
    ]);
    expect(c.getInstructions()).toBe(INSTRUCTIONS);
    expect(TOOLS.every((t) => t.description.length > 20)).toBe(true);
  });

  it("brings up the session's worktree by default and reports progress while waiting", async () => {
    const h = harness();
    h.executor.start();
    stops.push(() => h.executor.stop());
    const c = await connect(h, agent("user:alice"));
    const progress: string[] = [];
    const r = await c.callTool({ name: "env_up", arguments: { wait_seconds: 5 } }, undefined, { onprogress: (p) => progress.push(String(p.message)) });
    const st = json(r);
    expect([st.phase, st.worktree, st.behind]).toEqual(["ready", WT, false]);
    expect(progress[0]).toMatch(/^provisioning/);
    expect(progress.at(-1)).toMatch(/^ready/);
    expect(r.structuredContent).toMatchObject({ phase: "ready" });
    const status = json(await c.callTool({ name: "env_status", arguments: {} }));
    expect(status.id).toBe(st.id);
  });

  it("returns errors as tool errors, with the token's scope enforced", async () => {
    const h = harness();
    const alice = await connect(h, agent("user:alice"));
    const st = json(await alice.callTool({ name: "env_up", arguments: {} }));
    const bob = await connect(h, agent("user:bob"));
    const r = await bob.callTool({ name: "env_down", arguments: { env: st.id } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toMatch(/^forbidden: env .* belongs to another principal/);
    expect(json(await bob.callTool({ name: "env_list", arguments: {} }))).toEqual([]);
  });

  it("passes env_up's hold to envd (HOLD-2)", async () => {
    const h = harness();
    const c = await connect(h, agent("user:alice"));
    const st = json(await c.callTool({ name: "env_up", arguments: { hold: "6h" } }));
    expect(st.hold.ms).toBe(6 * 3_600_000);
    expect(h.store.getEnv(st.id)!.hold_ms).toBe(6 * 3_600_000);
  });

  it("carries needsHuman to the agent verbatim (MCP-2)", async () => {
    const h = harness({ remote: true, plugin: { name: "p", afterReady: async () => {
      const { NeedsHuman } = await import("../src/plugins/api.js");
      throw new NeedsHuman("run: stripe login");
    } } });
    const c = await connect(h, agent("user:alice"));
    const st = json(await c.callTool({ name: "env_up", arguments: {} }));
    await h.executor.drain();
    const after = json(await c.callTool({ name: "env_status", arguments: { env: st.id } }));
    expect(after.needsHuman).toBe("run: stripe login");
  });
});

describe("server instructions (ouroboros S6, ENV-5)", () => {
  it("describe the tools and carry no behavioral rule, because they load into every session", () => {
    expect(INSTRUCTIONS).not.toMatch(/\b(never|always|must|do not|don't|should|stop|instead|yourself)\b/i);
    for (const tool of ["env_up", "verify_run", "verify_list", "evidence_get"]) expect(INSTRUCTIONS).toContain(tool);
    expect(INSTRUCTIONS).not.toMatch(/identity|browser session/);
  });

  it("would catch a rule slipped back in (teeth)", () => {
    const withRule = INSTRUCTIONS + "\nNever start the stack yourself with docker.";
    expect(withRule).toMatch(/\b(never|always|must|do not|don't|should|stop|instead|yourself)\b/i);
  });
});

describe("each tool's arguments (design §5.1)", () => {
  const props = (name: string) => Object.keys(TOOLS.find((t) => t.name === name)!.inputSchema.properties).sort();
  const required = (name: string) => [...(TOOLS.find((t) => t.name === name)!.inputSchema.required ?? [])].sort();
  it.each([
    ["env_up", ["hold", "name", "project", "public", "runtime", "services", "wait_seconds", "worktree"], []],
    ["env_wait", ["env", "timeout_seconds", "until"], ["env"]],
    ["env_status", ["env"], []],
    ["env_logs", ["env", "grep", "service", "since", "tail"], ["env", "service"]],
    ["env_exec", ["argv", "env", "service", "timeout"], ["argv", "env", "service"]],
    ["env_sql", ["db", "env", "query", "service", "write"], ["env", "query"]],
    ["env_rebuild", ["env", "services"], ["env", "services"]],
    ["env_reset_data", ["env"], ["env"]],
    ["env_sleep", ["env"], ["env"]],
    ["env_down", ["env"], ["env"]],
    ["env_extend", ["env", "hours"], ["env"]],
    ["env_list", [], []],
  ])("%s takes %j", (name, want, req) => {
    expect(props(name)).toEqual(want);
    expect(required(name)).toEqual(req);
  });

  it("caps env_up's wait at 600 seconds", () => {
    expect((TOOLS.find((t) => t.name === "env_up")!.inputSchema.properties.wait_seconds as { maximum: number }).maximum).toBe(600);
  });

  it.each([
    ["env_up", { wait_seconds: 30, name: "n" }, { method: "env.up", params: { worktree: WT, name: "n", waitSeconds: 30 } }],
    ["env_up", { project: "acme-api" }, { method: "env.up", params: { worktree: WT, project: "acme-api" } }],
    ["env_up", { services: ["site", "api"] }, { method: "env.up", params: { worktree: WT, services: ["site", "api"] } }],
    ["env_wait", { env: "e1", until: "sleeping", timeout_seconds: 9 }, { method: "env.wait", params: { env: "e1", until: "sleeping", timeoutSeconds: 9 } }],
    ["env_sql", { env: "e1", query: "select 1" }, { method: "env.sql", params: { env: "e1", query: "select 1" } }],
    ["env_sql", { env: "e1", query: "delete", write: true, db: "app", service: "pg" }, { method: "env.sql", params: { env: "e1", query: "delete", write: true, db: "app", service: "pg" } }],
    ["env_rebuild", { env: "e1", services: ["api"] }, { method: "env.rebuild", params: { env: "e1", services: ["api"] } }],
    ["env_reset_data", { env: "e1" }, { method: "env.resetData", params: { env: "e1" } }],
    ["env_extend", { env: "e1", hours: 2 }, { method: "env.extend", params: { env: "e1", hours: 2 } }],
    ["env_list", {}, { method: "env.list", params: {} }],
  ])("%s %j maps to its I2 call", (name, args, want) => {
    expect(TOOLS.find((t) => t.name === name)!.toCall(args, WT)).toMatchObject(want);
  });

  it("env_up's result carries the id, slug, phase, generation, urls, behind and the job id", async () => {
    const h = harness();
    const c = await connect(h, agent("user:alice"));
    const r = json(await c.callTool({ name: "env_up", arguments: {} }));
    expect(Object.keys(r)).toEqual(expect.arrayContaining(["id", "slug", "phase", "generation", "urls", "behind", "jobId"]));
  });
});

describe("the pixie-env skill carries the working rules the instructions leave out (design §11.3)", () => {
  const skill = readFileSync(new URL("../skills/pixie-env/SKILL.md", import.meta.url), "utf8");
  it.each([
    ["the verbs", /env_up[\s\S]*env_logs[\s\S]*env_sql[\s\S]*verify_run[\s\S]*env_down/],
    ["the readiness rule", /\*\*Ready means ready\.\*\*.*one-shot jobs finished.*healthy.*probes passed/],
    ["the behind rule", /\*\*`behind` means stale\.\*\*.*`verify_run` refuses/],
    ["never start stacks outside envd", /\*\*Never start stacks outside envd\.\*\*.*No `docker compose up`/],
  ])("%s", (_name, rule) => expect(skill).toMatch(rule));
});

describe("the CLI has the same verbs as the tools (design §5.1, §11.2)", () => {
  it.each([
    ["env_up", {}, ["up"]], ["env_up", { project: "acme-api", runtime: "ec2" }, ["up", "--runtime", "ec2", "--project", "acme-api"]],
    ["env_up", { services: ["site", "api"] }, ["up", "--services", "site,api"]], ["env_wait", { env: "e1" }, ["wait", "e1"]], ["env_status", { env: "e1" }, ["status", "e1"]],
    ["env_logs", { env: "e1", service: "api" }, ["logs", "e1", "--service", "api"]],
    ["env_logs", { env: "e1", service: "api", tail: 50, grep: "ERROR" }, ["logs", "e1", "--service", "api", "--tail", "50", "--grep", "ERROR"]], ["env_exec", { env: "e1", service: "api", argv: ["ls"] }, ["exec", "e1", "api", "--", "ls"]],
    ["env_sql", { env: "e1", query: "select 1" }, ["sql", "e1", "--", "select 1"]],
    ["env_sql", { env: "e1", service: "pg", db: "app", query: "delete from t", write: true }, ["sql", "e1", "--service", "pg", "--db", "app", "--write", "--", "delete from t"]],
    ["env_rebuild", { env: "e1", services: ["api"] }, ["rebuild", "e1", "api"]], ["env_reset_data", { env: "e1" }, ["reset-data", "e1"]],
    ["env_sleep", { env: "e1" }, ["sleep", "e1"]], ["env_down", { env: "e1" }, ["down", "e1"]],
    ["env_extend", { env: "e1" }, ["extend", "e1"]], ["env_extend", { env: "e1", hours: 2 }, ["extend", "e1", "--hours", "2"]], ["env_list", {}, ["list"]],
  ])("%s and pixie-env %j make the same I2 call", (tool, args, argv) => {
    const viaTool = TOOLS.find((t) => t.name === tool)!.toCall(args, WT);
    expect(cliCall(argv as string[], WT)).toEqual(viaTool);
  });
});

describe("each tool's result (design §5.1)", () => {
  it("returns the design's fields from a ready env", async () => {
    const h = harness();
    const sqlScripts: string[] = [];
    h.runtime.execResult = (req) => {
      if (req.stdin !== undefined) {
        sqlScripts.push(req.stdin);
        return { code: 0, stdout: "?column?\n1\n", stderr: "", truncated: false };
      }
      if (req.argv.join(" ") === "yes") return { code: 0, stdout: "y\n".repeat(100_000), stderr: "", truncated: false };
      return { code: 0, stdout: "ok", stderr: "", truncated: false };
    };
    const c = await connect(h, agent("user:alice"));
    h.executor.start();
    stops.push(() => h.executor.stop());
    const call = async (name: string, args: Record<string, unknown> = {}) => json(await c.callTool({ name, arguments: args }));
    const up = await call("env_up", { wait_seconds: 60 });
    const env = up.id as string;
    expect(Object.keys(await call("env_status", { env }))).toEqual(expect.arrayContaining(["phase", "services", "urls", "deadlines", "servedTreeId", "worktreeTreeId", "behind"]));
    const waited = await call("env_wait", { env, until: "ready", timeout_seconds: 5 });
    expect(Object.keys(waited)).toEqual(expect.arrayContaining(["phase", "urls", "events"]));
    // Recent job events span the env's jobs, not only the last one: the bring-up's steps all show.
    const msgs = (waited.events as { msg: string }[]).map((e) => e.msg);
    for (const step of ["provision", "sync", "start", "seed"]) expect(msgs).toContain(`${step} done`);
    const logs = (await call("env_logs", { env, service: "api" })).lines as { service: string; line: string }[];
    expect(logs[0]).toMatchObject({ service: "api", line: "listening on 3003" });
    expect(logs.map((l) => l.line).join("\n")).not.toContain("hunter2"); // the fake logs a DATABASE_URL with a password
    expect(await call("env_exec", { env, service: "api", argv: ["true"] })).toMatchObject({ code: 0, stdout: "ok", stderr: "" });
    const big = await call("env_exec", { env, service: "api", argv: ["yes"] });
    expect(big.truncated).toBe(true);
    expect(big.stdout.length).toBeLessThanOrEqual(64 * 1024 + 100);
    expect(await call("env_sql", { env, service: "postgres", query: "select 1" })).toMatchObject({ columns: ["?column?"], rows: [["1"]] });
    expect(sqlScripts.at(-1)).toMatch(/^SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nBEGIN TRANSACTION READ ONLY;\nselect 1;\nROLLBACK;/);
    await call("env_sql", { env, service: "postgres", query: "delete from t", write: true });
    expect(sqlScripts.at(-1)).toBe("delete from t;\n");
    expect((await call("env_reset_data", { env })).postgres).toMatchObject({ provider: "migrate" });
    const rebuilt = await call("env_rebuild", { env, services: ["api"] });
    expect(rebuilt).toMatchObject({ id: env, generation: up.generation + 1 }); // the digests come with EBD-7 (S7)
    await call("env_wait", { env, until: "ready", timeout_seconds: 30 });
    expect((await call("env_list")).map((e: { id: string }) => e.id)).toEqual([env]);
    expect((await call("env_extend", { env, hours: 1 })).id).toBe(env);
    expect((await call("env_sleep", { env })).id).toBe(env);
    expect((await call("env_down", { env })).id).toBe(env);
  });
});

describe("the server's instructions describe the result terms (design §5.1)", () => {
  it("explain behind and needsHuman", () => {
    expect(INSTRUCTIONS).toMatch(/`behind` is true while the env still serves older code than the worktree/);
    expect(INSTRUCTIONS).toMatch(/needsHuman names an action only a person can take/);
  });
});

describe("env_status of a ready env (design §5.1)", () => {
  it("reports the phase, each service's state, health and image, urls, deadlines, served and worktree trees, and the build's per-service image, reason and buildId (MCP-2)", async () => {
    const h = harness();
    const c = await connect(h, agent("user:alice"));
    h.executor.start();
    stops.push(() => h.executor.stop());
    const up = json(await c.callTool({ name: "env_up", arguments: { wait_seconds: 60 } }));
    const st = json(await c.callTool({ name: "env_status", arguments: { env: up.id } }));
    const row = h.store.getEnv(up.id)!;
    const images = h.compiled(up.id).images;
    expect(st.phase).toBe("ready");
    // Each service as the runtime observed it: the long-running ones healthy, the one-shot migrate exited 0, each with its image.
    const byName = Object.fromEntries((st.services as { name: string }[]).map((s) => [s.name, s]));
    expect(Object.keys(byName).sort()).toEqual(["api", "migrate", "web"]);
    expect(byName.api).toMatchObject({ state: "running", health: "healthy", image: images.api });
    expect(byName.web).toMatchObject({ state: "running", health: "healthy", image: images.web });
    expect(byName.migrate).toMatchObject({ state: "exited", exitCode: 0, image: images.migrate });
    expect(st.urls).toEqual({ api: `http://api.${st.slug}.localhost:7480`, web: `http://web.${st.slug}.localhost:7480` });
    expect(st.deadlines).toEqual({ idle: row.idle_deadline, hard: row.hard_deadline });
    expect(st.deadlines.idle).toBeGreaterThan(h.clock.now());
    expect(st.deadlines.hard).toBeGreaterThan(st.deadlines.idle);
    // The tree it serves is the worktree's own.
    const tree = row.desired.source!.treeId;
    expect([st.servedTreeId, st.worktreeTreeId, st.behind]).toEqual([tree, tree, false]);
    // The last build's result per service: the image it runs, why it was built, and the image API build that made it.
    const builds = Object.fromEntries(h.store.listBuilds().map((b) => [b.key.replace(/:.*/, ""), b]));
    for (const svc of ["api", "web", "migrate"]) {
      expect(st.build.services[svc]).toEqual({ image: images[svc], reason: "missing", buildId: builds[`pixie/shop-${svc}`]!.id });
    }
    expect([st.lastError, st.needsHuman]).toEqual([undefined, undefined]);

    // An edit the env doesn't serve yet: the worktree's tree moves on, and the env is behind it.
    h.git.write(WT, "api/index.ts", "v2");
    const behind = json(await c.callTool({ name: "env_status", arguments: { env: up.id } }));
    expect(behind.servedTreeId).toBe(tree);
    expect(behind.worktreeTreeId).not.toBe(tree);
    expect(behind.worktreeTreeId).toMatch(/^[0-9a-f]{40}$/);
    expect(behind.behind).toBe(true);
  });
});

describe("env_status of a failed env (design §5.1)", () => {
  it("carries the last error and the failed step (MCP-2)", async () => {
    const h = harness();
    h.runtime.bootExit = 1;
    const c = await connect(h, agent("user:alice"));
    h.executor.start();
    stops.push(() => h.executor.stop());
    const up = json(await c.callTool({ name: "env_up", arguments: { wait_seconds: 60 } }));
    const st = json(await c.callTool({ name: "env_status", arguments: { env: up.id } }));
    expect(st).toMatchObject({ phase: "failed", failedStep: "start", lastError: { code: "boot_failed", retryable: false } });
    // The boot's output stays on the env's host (SEC-3): the error names the exit code and where to read it.
    expect(st.lastError.message).toBe("compose up exited 1; its output stays on the env's host: read it with env_logs");
    expect(st.lastError.message).not.toContain("service api failed to start");
  });

  it("carries a policy failure's last error with the needsHuman that fixes it (MCP-2)", async () => {
    const h = harness();
    h.git.write(WT, "compose.yaml", "services:\n  web: { build: { context: web, network: host } }\n  api: { build: { context: api } }\n  migrate: { build: { context: api, target: migrate } }\n  postgres: { image: postgres:16 }\n");
    const c = await connect(h, agent("user:alice"));
    h.executor.start();
    stops.push(() => h.executor.stop());
    const up = json(await c.callTool({ name: "env_up", arguments: { wait_seconds: 60 } }));
    const st = json(await c.callTool({ name: "env_status", arguments: { env: up.id } }));
    expect(st).toMatchObject({ phase: "failed", failedStep: "build", lastError: { code: "policy", retryable: false } });
    expect(st.lastError.message).toMatch(/^service web: build\.network: host is refused/);
    expect(st.needsHuman).toBe("use a build-time service for what the build needs to reach");
    expect(st.lastError.needsHuman).toBe(st.needsHuman);
  });
});
