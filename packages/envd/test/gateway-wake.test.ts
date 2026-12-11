/** The sleeping page and wake on request, through the daemon's real gateway (design §9.1, §5.9). */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { silentLogger } from "../src/log.js";
import type { EnvStatus } from "../src/protocol/types.js";
import type { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import { COMPOSE, fakeData, FakeClock, FakeImageBuilder, FakeRuntime } from "./fakes.js";

const spec = (wake: boolean) => `include: [compose.yaml]
x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
  ready:
    healthy: [web]
  lifecycle: { wake_on_request: ${wake} }
`;

const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
});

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

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function sleepingEnv(wake: boolean) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "pixie-wake-")));
  for (const [f, c] of Object.entries({ "compose.env.yaml": spec(wake), "compose.yaml": COMPOSE, "web/Dockerfile": "FROM node", "api/Dockerfile": "FROM node" })) {
    mkdirSync(join(repo, f, ".."), { recursive: true });
    writeFileSync(join(repo, f), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  const state = mkdtempSync(join(tmpdir(), "pixie-wake-state-"));
  const runtime = new FakeRuntime(new FakeClock(Date.now()));
  const d = await startDaemon({
    stateDir: state, log: silentLogger, tickMs: 200, runtimes: { "local-compose": runtime }, data: { migrate: fakeData() },
    images: new FakeImageBuilder() as unknown as LocalImageBuilder,
    config: parseConfig(`gateway: { port: ${await freePort()} }\nmcp: { port: 0 }\nlimits: { local: { min_free_mem_gb: 0 } }\nprojects:\n  shop:\n    repo: ${repo}\n`, state),
  });
  daemons.push(d);
  const admin = d.api.authenticate(d.api.mint({ principal: "user:t", envs: "all", verbs: "admin" }).token);
  const up = (await d.api.handle(admin, "env.up", { worktree: repo, waitSeconds: 30 })) as EnvStatus;
  expect(up.phase).toBe("ready");
  await d.controller.sleep(up.id);
  for (let i = 0; i < 100 && (await d.controller.status(up.id)).phase !== "sleeping"; i++) await new Promise((r) => setTimeout(r, 50));
  expect((await d.controller.status(up.id)).phase).toBe("sleeping");
  const port = Number(new URL(up.urls.web!).port);
  return { d, id: up.id, host: new URL(up.urls.web!).host, port };
}

// Each test brings an env up and down through the gateway, which takes about 6 s on a loaded machine.
describe("a sleeping env behind the gateway", { timeout: 30_000 }, () => {
  it("answers 503 with a page saying to run env_up, and stays asleep", async () => {
    const { d, id, host, port } = await sleepingEnv(false);
    const r = await get(port, host);
    expect(r.status).toBe(503);
    expect(r.text).toMatch(/is asleep\. Run env_up to wake it\./);
    await new Promise((res) => setTimeout(res, 500));
    expect((await d.controller.status(id)).phase).toBe("sleeping");
    expect(d.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE env_id = ? AND kind = 'wake'").get(id)).toEqual({ n: 0 });
  });

  it("wakes on the first request when lifecycle.wake_on_request is set", async () => {
    const { d, id, host, port } = await sleepingEnv(true);
    const r = await get(port, host);
    expect(r.status).toBe(503);
    for (let i = 0; i < 100 && (await d.controller.status(id)).phase !== "ready"; i++) await new Promise((res) => setTimeout(res, 50));
    expect((await d.controller.status(id)).phase).toBe("ready");
  });
});
