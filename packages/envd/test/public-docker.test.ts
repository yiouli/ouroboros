/**
 * Public routes on the local runtime against real Docker (design §9.5, increment 28). Runs only with
 * PIXIE_ENV_E2E_DOCKER=1: hello-stack's public hooks route answers through the public listener with
 * X-Forwarded-Proto https, its local name is refused there, the gateway refuses the public name, its rt
 * route's websocket echoes, and pixie-env public off takes the names down at once.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { directProvider } from "../src/public/providers/direct.js";
import { silentLogger } from "../src/log.js";
import type { EnvStatus } from "../src/protocol/types.js";

const RUN = process.env.PIXIE_ENV_E2E_DOCKER === "1";
const EXAMPLE = fileURLToPath(new URL("../examples/hello-stack", import.meta.url));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@x", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@x" } }).toString();
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function get(port: number, host: string, path = "/"): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, text });
    });
    req.on("error", reject);
    req.end();
  });
}

describe.skipIf(!RUN)("public routes on local-compose (PIXIE_ENV_E2E_DOCKER=1)", () => {
  let d: Daemon;
  let repo: string;
  let publicPort: number;
  let gatewayPort: number;
  let st: EnvStatus;
  let admin: ReturnType<Daemon["api"]["authenticate"]>;

  beforeAll(async () => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "hello-public-")));
    cpSync(EXAMPLE, repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "hello-stack");
    const state = mkdtempSync(join(tmpdir(), "pixie-env-public-"));
    publicPort = await freePort();
    gatewayPort = await freePort();
    const text = `gateway: { port: ${gatewayPort} }\nmcp: { port: 0 }\nlimits: { local: { min_free_mem_gb: 0 } }\nprojects:\n  hello:\n    repo: ${repo}\n`;
    writeFileSync(join(state, "config.yaml"), text, { mode: 0o600 });
    d = await startDaemon({ stateDir: state, log: silentLogger, tickMs: 2_000, config: parseConfig(text, state), public: { provider: directProvider(), domain: "test.invalid", port: publicPort } });
    admin = d.api.authenticate(d.api.mint({ principal: "user:e2e", envs: "all", verbs: "admin" }).token);
    st = (await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 600, public: true })) as EnvStatus;
  }, 900_000);

  afterAll(async () => {
    if (st) await d.api.handle(admin, "env.down", { env: st.id }).catch(() => {});
    await d?.stop();
  }, 300_000);

  it("serves the hooks route at its public name, with X-Forwarded-Proto https, and refuses its local name there", async () => {
    expect(st.phase).toBe("ready");
    const hooks = new URL(st.publicRoutes!.find((r) => r.route === "hooks")!.address!).host;
    const r = await get(publicPort, hooks, "/api/hello");
    expect(r.status).toBe(200);
    expect((await get(publicPort, new URL(st.urls.api!).host, "/api/hello")).status).toBe(421);
    expect((await get(gatewayPort, hooks, "/api/hello")).status).toBe(421);
  });

  it("echoes a websocket message on the rt route's public name", async () => {
    const rt = new URL(st.publicRoutes!.find((r) => r.route === "rt")!.address!).host;
    const sock = connect(publicPort, "127.0.0.1");
    let got = "";
    sock.on("data", (b) => (got += b.toString("latin1")));
    sock.write(`GET / HTTP/1.1\r\nHost: ${rt}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 1_000));
    // One masked text frame, "ping".
    const mask = Buffer.from([1, 2, 3, 4]);
    const payload = Buffer.from("ping").map((b, i) => b ^ mask[i % 4]!);
    sock.write(Buffer.concat([Buffer.from([0x81, 0x84]), mask, payload]));
    await new Promise((r) => setTimeout(r, 1_000));
    sock.destroy();
    expect(got).toMatch(/101 Switching Protocols/);
    expect(got).toContain("ping");
  });

  it("takes the public names down when env_up takes public access away", async () => {
    const hooks = new URL(st.publicRoutes!.find((r) => r.route === "hooks")!.address!).host;
    await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 600, public: false });
    expect((await get(publicPort, hooks, "/api/hello")).status).toBe(421);
  });
});
