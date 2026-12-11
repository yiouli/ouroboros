import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import { runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { InProcessControl } from "../src/control/control-api.js";
import { executorSshArgv, startDaemon, statePaths, type Daemon } from "../src/daemon.js";
import { createLogger, silentLogger, type Logger } from "../src/log.js";
import { EnvdClient } from "../src/protocol/ipc.js";
import type { EnvStatus } from "../src/protocol/types.js";
import { COMPOSE, fakeData, FakeClock, FakeImageBuilder, FakeRuntime } from "./fakes.js";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const STACK_SPEC = `include: [compose.yaml]
x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
  secrets:
    STRIPE_KEY: { target: web, required: true }
  ready:
    healthy: [web]
`;

/**
 * The production daemon in the self-hosted role, on a real git worktree, with a fake runtime and image
 * builder in place of Docker. Its socket client is the CLI's.
 */
async function selfHosted(o: { log?: Logger; secretRef?: string } = {}) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "envd-role-")));
  for (const [f, c] of Object.entries({ "compose.env.yaml": STACK_SPEC, "compose.yaml": COMPOSE, "web/Dockerfile": "FROM node", "api/Dockerfile": "FROM node" })) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  const state = mkdtempSync(join(tmpdir(), "envd-role-state-"));
  const runtime = new FakeRuntime(new FakeClock(Date.now()));
  const d: Daemon = await startDaemon({
    stateDir: state, log: o.log ?? silentLogger, tickMs: 60_000, runtimes: { "local-compose": runtime }, data: { migrate: fakeData() },
    images: new FakeImageBuilder() as unknown as LocalImageBuilder,
    config: parseConfig(`gateway: { port: ${await freePort()} }\nmcp: { port: 0 }\nlimits: { local: { min_free_mem_gb: 0 } }\nprojects:\n  shop:\n    repo: ${repo}\n    secrets: { STRIPE_KEY: "${o.secretRef ?? "env:PIXIE_TEST_STRIPE_KEY"}" }\n`, state),
  });
  const client = await EnvdClient.connect(statePaths(state).socket, readFileSync(statePaths(state).cliToken, "utf8").trim(), "cli");
  return { d, runtime, repo, client, stop: async () => (client.close(), await d.stop()) };
}

describe("the account executor's ssh for pixie-env ssh (RLY-19)", () => {
  it("gives a shell a terminal and a command none, so a command's output comes back as self-hosted, with nothing of ssh's after it", () => {
    expect(executorSshArgv("/k/envs", "env_1", [])).toEqual(["ssh", "-F", "/k/envs/env_1/ssh/config", "-tt", "pixie-env"]);
    // check 8's label read: a terminal ended its output with CRLF and "Shared connection to <vm> closed." (live run 1).
    expect(executorSshArgv("/k/envs", "env_1", ["docker ps --format '{{.ID}}'"])).toEqual(["ssh", "-F", "/k/envs/env_1/ssh/config", "-T", "pixie-env", "--", "docker ps --format '{{.ID}}'"]);
  });
});

describe("envd daemon", () => {
  it("starts with a 0700 state dir, a 0600 socket and an admin CLI token, and serves the CLI", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "envd-home-")), ".pixie-env");
    const d = await startDaemon({ stateDir: dir, config: parseConfig("gateway: { port: 0 }\nmcp: { port: 0 }", dir), log: silentLogger, tickMs: 60_000 });
    try {
      const p = statePaths(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(p.socket).mode & 0o777).toBe(0o600);
      expect(statSync(p.cliToken).mode & 0o777).toBe(0o600);
      expect(readFileSync(p.cliToken, "utf8")).toMatch(/^pxe_/);
      const out: string[] = [];
      const prev = process.env.PIXIE_ENV_HOME;
      process.env.PIXIE_ENV_HOME = dir;
      const code = await runCli(["audit"], { out: (s) => out.push(s), err: (s) => out.push(s) });
      process.env.PIXIE_ENV_HOME = prev;
      expect({ code, out }).toEqual({ code: 0, out: [expect.any(String)] });
      expect(JSON.parse(out[0]!)).toEqual([]);
    } finally {
      await d.stop();
    }
  });

  it("serves the MCP endpoint with an agent token in a 0600 mcp.token, replaced at each start (GH-296)", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "envd-home-")), ".pixie-env");
    const config = parseConfig("gateway: { port: 0 }\nmcp: { port: 0 }", dir);
    const p = statePaths(dir);
    const d1 = await startDaemon({ stateDir: dir, config, log: silentLogger, tickMs: 60_000 });
    const first = readFileSync(p.mcpToken, "utf8").trim();
    await d1.stop();
    const d = await startDaemon({ stateDir: dir, config, log: silentLogger, tickMs: 60_000 });
    try {
      expect(statSync(p.mcpToken).mode & 0o777).toBe(0o600);
      const token = readFileSync(p.mcpToken, "utf8").trim();
      expect(token).not.toBe(first);
      expect(d.api.authenticate(token)).toMatchObject({ envs: "own", verbs: "agent" });
      expect(() => d.api.authenticate(first)).toThrow(/invalid or expired/);
      const init = (t: string) => fetch(d.mcp.url, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
      expect((await init(token)).status).toBe(200);
      const out: string[] = [];
      const prev = process.env.PIXIE_ENV_HOME;
      process.env.PIXIE_ENV_HOME = dir;
      const code = await runCli(["mcp-headers"], { out: (s) => out.push(s), err: (s) => out.push(s) });
      process.env.PIXIE_ENV_HOME = prev;
      expect({ code, headers: JSON.parse(out[0]!) }).toEqual({ code: 0, headers: { Authorization: `Bearer ${token}` } });
    } finally {
      await d.stop();
    }
  });

  it("prints an HTTP entry for the shared MCP endpoint, with a scoped token only when asked (GH-296)", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "envd-home-")), ".pixie-env");
    const port = await new Promise<number>((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
    const text = `gateway: { port: 0 }\nmcp: { port: ${port} }\n`;
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "config.yaml"), text, { mode: 0o600 });
    const d = await startDaemon({ stateDir: dir, config: parseConfig(text, dir), log: silentLogger, tickMs: 60_000 });
    const prev = process.env.PIXIE_ENV_HOME;
    process.env.PIXIE_ENV_HOME = dir;
    try {
      const run = async (...argv: string[]) => { const out: string[] = []; const code = await runCli(argv, { out: (s) => out.push(s), err: () => {} }); return { code, cfg: JSON.parse(out[0]!) }; };
      const plain = await run("mcp-config");
      expect(plain.code).toBe(0);
      expect(plain.cfg.mcpServers["pixie-env"]).toEqual({ type: "http", url: `http://127.0.0.1:${port}/mcp`, headersHelper: "pixie-env mcp-headers" });
      expect(plain.cfg.hooks.SessionStart).toBeDefined();
      const scoped = await run("mcp-config", "--principal", "relay:abc");
      const entry = scoped.cfg.mcpServers["pixie-env"];
      expect(entry.headersHelper).toBeUndefined();
      const token = /^Bearer (pxe_.+)$/.exec(entry.headers.Authorization)![1]!;
      expect(d.api.authenticate(token)).toMatchObject({ principal: "relay:abc", envs: "own", verbs: "agent" });
    } finally {
      process.env.PIXIE_ENV_HOME = prev;
      await d.stop();
    }
  });

  it("gives the CLI token a 30-day TTL, replaces a token with none, and rotates it a day before it lapses (design §14.1)", async () => {
    const { FakeClock } = await import("./fakes.js");
    const { SqliteStore: Store } = await import("../src/control/store-sqlite.js");
    const { hashToken } = await import("../src/protocol/tokens.js");
    const dir = join(mkdtempSync(join(tmpdir(), "envd-home-")), ".pixie-env");
    const clock = new FakeClock();
    const p = statePaths(dir);
    // A token from an envd that minted it with no expiry.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const legacy = new Store(p.db);
    legacy.insertToken(hashToken("pxe_legacy"), { principal: "user:alice", envs: "all", verbs: "admin" }, clock.now(), null);
    legacy.db.close();
    writeFileSync(p.cliToken, "pxe_legacy\n");
    const d = await startDaemon({ stateDir: dir, config: parseConfig("gateway: { port: 0 }\nmcp: { port: 0 }\nowner: alice", dir), log: silentLogger, clock, tickMs: 20 });
    try {
      const first = readFileSync(p.cliToken, "utf8").trim();
      expect(first).not.toBe("pxe_legacy");
      expect(() => d.api.authenticate("pxe_legacy")).toThrow(/invalid or expired/);
      expect(d.api.tokenExpiry(first)).toBe(clock.now() + 30 * 24 * 3_600_000);
      clock.advance(29 * 24 * 3_600_000 + 1);
      await new Promise((r) => setTimeout(r, 200));
      const second = readFileSync(p.cliToken, "utf8").trim();
      expect(second).not.toBe(first);
      expect(() => d.api.authenticate(first)).toThrow(/invalid or expired/);
      expect(d.api.authenticate(second).verbs).toBe("admin");
    } finally {
      await d.stop();
    }
  });

  it("runs environments only on local Docker: a project whose config names ec2 is refused as an unknown runtime (GH-1003)", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "envd-ec2-")));
    writeFileSync(join(repo, "compose.env.yaml"), STACK_SPEC);
    writeFileSync(join(repo, "compose.yaml"), COMPOSE);
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-qm", "init"]]) execFileSync("git", a, { cwd: repo, env });
    const dir = join(mkdtempSync(join(tmpdir(), "envd-home-")), ".pixie-env");
    let runtimes: unknown;
    const log = { ...silentLogger, info: (msg: string, f?: Record<string, unknown>) => { if (msg === "envd started") runtimes = f?.runtimes; } };
    const config = parseConfig(`gateway: { port: 0 }\nmcp: { port: 0 }\nprojects:\n  shop:\n    repo: ${repo}\n`
      + "    runtimes: { default: ec2, allowed: [ec2, local-compose], ec2: { region: us-east-2, instance_type: t3.large } }\n", dir);
    const d = await startDaemon({ stateDir: dir, config, log, tickMs: 60_000, images: new FakeImageBuilder() as unknown as LocalImageBuilder, data: { migrate: fakeData() } });
    const client = await EnvdClient.connect(statePaths(dir).socket, readFileSync(statePaths(dir).cliToken, "utf8").trim(), "cli");
    try {
      expect(runtimes).toEqual(["local-compose"]);
      await expect(client.call("env.up", { worktree: repo })).rejects.toThrow("runtime ec2 is not available in this envd");
      await expect(client.call("env.up", { worktree: repo, runtime: "ec2" })).rejects.toThrow("runtime ec2 is not available in this envd");
      expect(await client.call("env.list", {})).toEqual([]);
    } finally {
      client.close();
      await d.stop();
    }
  });

  it.each([["run", "--name", "nightly", "--", "true"], ["mcp-config", "--principal", "p"], ["ssh", "env_1"], ["list"]])(
    "says envd is unreachable instead of crashing when it isn't running (%s)",
    async (...argv) => {
      const dir = mkdtempSync(join(tmpdir(), "envd-down-"));
      writeFileSync(statePaths(dir).cliToken, "pxe_stale\n");
      const err: string[] = [];
      const prev = process.env.PIXIE_ENV_HOME;
      process.env.PIXIE_ENV_HOME = dir;
      try {
        expect(await runCli(argv, { out: () => {}, err: (s) => err.push(s) })).toBe(1);
      } finally {
        process.env.PIXIE_ENV_HOME = prev;
      }
      expect(err).toEqual([expect.stringMatching(/^cannot reach envd at .*envd\.sock: connect ENOENT/)]);
    },
  );

  it("in the self-hosted role, answers I12 through the in-process ControlApi and I5 through the in-process executor (SEAM-2)", async () => {
    process.env.PIXIE_TEST_STRIPE_KEY = "zq-unit-key-1";
    const { d, runtime, repo, client, stop } = await selfHosted();
    try {
      // The local API's control plane is the InProcessControl over this daemon's own controller.
      const control = (d.api as unknown as { deps: { control: unknown } }).deps.control;
      expect(control).toBeInstanceOf(InProcessControl);
      expect((control as unknown as { deps: { controller: unknown } }).deps.controller).toBe(d.controller);
      const up = vi.spyOn(d.controller, "up");
      const status = vi.spyOn(d.controller, "status");
      const exec = vi.spyOn(d.executor, "exec");
      const logs = vi.spyOn(d.executor, "logs");
      // I12: env.up over the socket is the daemon's controller's up, in this process.
      const st = (await client.call("env.up", { worktree: repo, waitSeconds: 30 })) as EnvStatus;
      expect(st.phase).toBe("ready");
      expect(up).toHaveBeenCalledTimes(1);
      expect(up.mock.calls[0]![1]).toMatchObject({ project: "shop", envKey: st.envKey, runtime: "local-compose" });
      status.mockClear();
      expect(((await client.call("env.status", { env: st.id })) as EnvStatus).phase).toBe("ready");
      expect(status).toHaveBeenCalledWith(st.id, expect.any(String));
      // I5: env.exec and env.logs over the socket are the daemon's executor's, which runs them on the runtime.
      expect(await client.call("env.exec", { env: st.id, service: "web", argv: ["echo", "hi"] })).toMatchObject({ code: 0, stdout: "ran echo hi" });
      expect(exec).toHaveBeenCalledWith(st.id, expect.anything(), expect.objectContaining({ service: "web", argv: ["echo", "hi"] }));
      expect(runtime.execs.at(-1)).toMatchObject({ service: "web", argv: ["echo", "hi"] });
      expect((await client.call("env.logs", { env: st.id })).lines.map((l: { line: string }) => l.line)).toContain("listening on 3003");
      expect(logs).toHaveBeenCalledWith(st.id, expect.anything(), expect.objectContaining({ tail: 200 }));
    } finally {
      delete process.env.PIXIE_TEST_STRIPE_KEY;
      await stop();
    }
  }, 60_000);

  it("never writes a resolved secret value to its own log stream: not at stage, nor from a step's output or error, nor from a failed call (SEC-1)", async () => {
    const SECRET = "zq-vault-7c1e9a5b";
    process.env.PIXIE_TEST_STRIPE_KEY = SECRET;
    const lines: string[] = [];
    const { d, runtime, repo, client, stop } = await selfHosted({ log: createLogger({ level: "debug", write: (l) => lines.push(l) }) });
    try {
      let staged: Record<string, string> = {};
      const stage = runtime.stage.bind(runtime);
      runtime.stage = async (h, c, secrets) => ((staged = secrets), stage(h, c, secrets));
      // A step that prints the value, as a command's output might.
      const boot = runtime.up.bind(runtime);
      runtime.up = async (h, c, req, ctx) => (ctx.log({ level: "info", msg: `using key ${staged.STRIPE_KEY}` }), boot(h, c, req, ctx));
      const st = (await client.call("env.up", { worktree: repo, waitSeconds: 30 })) as EnvStatus;
      expect(st.phase).toBe("ready");
      expect(staged).toEqual({ STRIPE_KEY: SECRET });
      // A step that fails with the value in its error, and a call whose command carries it and fails.
      runtime.awaitBoot = async () => { throw new Error(`boot failed: STRIPE_KEY=${SECRET} rejected`); };
      writeFileSync(join(repo, "web/page.tsx"), "v2");
      await client.call("env.up", { worktree: repo, waitSeconds: 30 }).catch(() => null);
      expect((await d.controller.status(st.id)).phase).toBe("failed");
      runtime.execResult = (req) => { throw new Error(`exec failed: ${req.argv.join(" ")}`); };
      await expect(client.call("env.exec", { env: st.id, service: "web", argv: ["curl", "-H", `X-Key: ${SECRET}`] })).rejects.toThrow();
      // The daemon logged (it is the stream under test), and nothing it logged holds the value.
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((l) => l.includes(SECRET))).toEqual([]);
    } finally {
      delete process.env.PIXIE_TEST_STRIPE_KEY;
      await stop();
    }
  }, 60_000);
});
