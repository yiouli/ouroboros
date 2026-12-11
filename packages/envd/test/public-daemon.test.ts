/** Public routes through the daemon, with the direct test provider (design §9.5, increment 28). */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { fileKeychain } from "../src/local/keychain.js";
import { publicKeychain } from "../src/local/public-login.js";
import { parseConfig } from "../src/config.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { directProvider } from "../src/public/providers/direct.js";
import { silentLogger } from "../src/log.js";
import type { EnvStatus } from "../src/protocol/types.js";
import type { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import { COMPOSE, fakeData, FakeClock, FakeImageBuilder, FakeRuntime } from "./fakes.js";

const SPEC = `include: [compose.yaml]
x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
    hooks: { service: api, port: 3003, public: true }
  public: { provider: pixie }
  ready:
    healthy: [web]
`;

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function edge(): Promise<number> {
  const server: Server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, proto: req.headers["x-forwarded-proto"] })));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return (server.address() as { port: number }).port;
}

function get(port: number, host: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", headers: { host } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, text });
    });
    req.on("error", reject);
    req.end();
  });
}

async function daemonWithPublicRoute() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "pixie-public-")));
  for (const [f, c] of Object.entries({ "compose.env.yaml": SPEC, "compose.yaml": COMPOSE, "web/Dockerfile": "FROM node", "api/Dockerfile": "FROM node" })) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  const state = mkdtempSync(join(tmpdir(), "pixie-public-state-"));
  const publicPort = await freePort();
  const text = [
    `gateway: { port: ${await freePort()} }`, "mcp: { port: 0 }", "limits: { local: { min_free_mem_gb: 0 } }",
    "projects:", "  shop:", `    repo: ${repo}`, "",
  ].join("\n");
  writeFileSync(join(state, "config.yaml"), text, { mode: 0o600 });
  const runtime = new FakeRuntime(new FakeClock(Date.now()));
  const edgePort = await edge();
  runtime.upstream = async () => ({ host: "127.0.0.1", port: edgePort });
  const d: Daemon = await startDaemon({
    stateDir: state, log: silentLogger, tickMs: 200, runtimes: { "local-compose": runtime }, data: { migrate: fakeData() },
    images: new FakeImageBuilder() as unknown as LocalImageBuilder, config: parseConfig(text, state),
    public: { provider: directProvider(), domain: "test.invalid", port: publicPort },
  });
  closers.push(() => d.stop());
  const admin = d.api.authenticate(d.api.mint({ principal: "user:t", envs: "all", verbs: "admin" }).token);
  const up = (await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 30, public: true })) as EnvStatus;
  return { d, admin, up, publicPort, repo };
}

describe("public routes through the daemon (design §9.5)", () => {
  it("serves a public route at its address through the public listener once env_up asks, then stops when env_up takes it away", async () => {
    const { d, admin, up, publicPort, repo } = await daemonWithPublicRoute();
    expect(up.phase).toBe("ready");
    const address = up.publicRoutes?.[0]?.address;
    expect(address).toMatch(/^https:\/\/hooks-[a-z0-9]{10}\.test\.invalid$/);
    const host = new URL(address!).host;
    const r = await get(publicPort, host);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ host, proto: "https" });

    const off = (await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 30, public: false })) as EnvStatus;
    expect(off.publicRoutes?.[0]).toMatchObject({ address: null, reason: "public_off" });
    expect((await get(publicPort, host)).status).toBe(421);
  });
});

describe("pixie.ai on a self-hosted machine (design §9.5)", () => {
  /** A stand-in pixie.ai: its service document, and a broker that refuses the connector's link for the plan. */
  async function pixieService() {
    const server = createServer((req, res) => {
      if (req.url === "/.well-known/pixie-env.json") return void res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ issuer: "https://idp.invalid", client_id: "envd-client", code_page: "https://idp.invalid/code" }));
      res.writeHead(404).end();
    });
    const links: string[] = [];
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket) => { links.push(`${req.url} ${req.headers.authorization}`); socket.end("HTTP/1.1 402 Payment Required\r\ncontent-length: 0\r\n\r\n"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => { wss.close(); server.closeAllConnections(); server.close(() => r()); }));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, links };
  }

  it("says not_signed_in before public login, then plan once the running daemon loads the connector and pixie.ai refuses its plan", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "pixie-public-")));
    for (const [f, c] of Object.entries({ "compose.env.yaml": SPEC, "compose.yaml": COMPOSE, "web/Dockerfile": "FROM node", "api/Dockerfile": "FROM node" })) {
      mkdirSync(join(repo, f, ".."), { recursive: true });
      writeFileSync(join(repo, f), c);
    }
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "init");
    const state = mkdtempSync(join(tmpdir(), "pixie-public-state-"));
    const base = [`gateway: { port: ${await freePort()} }`, "mcp: { port: 0 }", "limits: { local: { min_free_mem_gb: 0 } }", "projects:", "  shop:", `    repo: ${repo}`, ""].join("\n");
    writeFileSync(join(state, "config.yaml"), base, { mode: 0o600 });
    const keychain = fileKeychain(join(state, "keychain"));
    const runtime = new FakeRuntime(new FakeClock(Date.now()));
    const edgePort = await edge();
    runtime.upstream = async () => ({ host: "127.0.0.1", port: edgePort });
    const d: Daemon = await startDaemon({
      stateDir: state, log: silentLogger, tickMs: 200, runtimes: { "local-compose": runtime }, data: { migrate: fakeData() },
      images: new FakeImageBuilder() as unknown as LocalImageBuilder, config: parseConfig(base, state), publicKeychain: keychain,
    });
    closers.push(() => d.stop());
    const admin = d.api.authenticate(d.api.mint({ principal: "user:t", envs: "all", verbs: "admin" }).token);
    const up = (await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 30, public: true })) as EnvStatus;
    expect(up.publicRoutes?.[0]).toMatchObject({ address: null, reason: "not_signed_in", hint: expect.stringContaining("Only the developer can sign this machine in") });

    // What pixie-env public login leaves behind: the connector in the config, and the public sign-in's session.
    const pixie = await pixieService();
    writeFileSync(join(state, "config.yaml"), `${base}public:\n  pixie: { control: "${pixie.url}", connector: pc-1a2b3c4d, domain: pc-1a2b3c4d.public.example.dev }\n`, { mode: 0o600 });
    await publicKeychain(keychain).set("session", JSON.stringify({ token: "pxs_public", expiresAt: Date.now() + 3_600_000 }));
    expect(await d.api.handle(admin, "admin.publicLogin", {})).toEqual({ connector: "pc-1a2b3c4d", domain: "pc-1a2b3c4d.public.example.dev" });
    let st = up;
    for (let i = 0; i < 50 && st.publicRoutes?.[0]?.reason !== "plan"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      st = (await d.api.handle(admin, "env.status", { env: up.id })) as EnvStatus;
    }
    expect(st.publicRoutes?.[0]).toMatchObject({ address: null, reason: "plan", hint: expect.stringContaining("only the developer can change it") });
    expect(pixie.links).toContain("/v1/public/pc-1a2b3c4d Bearer pxs_public");
  });
});
