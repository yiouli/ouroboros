/**
 * Acceptance check 23 (design §16, GH-738): self-hosted on local Docker with hello-stack naming pixie, against the
 * staging deployment: before `pixie-env public login`, `env_up` with `public: true` gives not_signed_in; after it, the
 * machine stays self-hosted, a request from outside to the hooks address gets hello-stack's answer with the public name
 * as its Host, a websocket to the rt address echoes, and the staging control plane holds the member's connector and no
 * record of the environment.
 *
 * Runs in the hosted checks' session, for its staging deployment and its paid test user, with a self-hosted envd of its
 * own: its own state folder, gateway port and socket, so the developer's envd is never touched. Everything it starts
 * is taken down after it.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EnvdClient } from "../../src/protocol/ipc.js";
import type { EnvStatus } from "../../src/protocol/types.js";
import { MIN } from "./harness.js";
import { CLI, ENVD, HOSTED, PIN, approveSignIn, connect, loadSession, log, sh, sleep, staging, type Session } from "./hosted.js";

const DOMAIN = process.env.PIXIE_ENV_E2E_PUBLIC_DOMAIN ?? "";
const HELLO = fileURLToPath(new URL("../../examples/hello-stack", import.meta.url));

interface PublicRoute { route: string; address: string | null; reason?: string }

const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); }); });

describe.skipIf(!HOSTED || !DOMAIN)("check 23: pixie.ai public addresses on a self-hosted machine (PIXIE_ENV_E2E_BYOC=1, PIXIE_ENV_E2E_PUBLIC_DOMAIN)", () => {
  let s: Session;
  let home = "", repo = "", pid = 0, envId = "";
  let c: EnvdClient | undefined;
  let routes: PublicRoute[] = [];
  const env = () => ({ ...process.env, PIXIE_ENV_HOME: home, PIXIE_ENV_KEYCHAIN: "file", PIXIE_E2E_PIN_HOSTS: s.pins ?? "",
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${PIN}`.trim() });
  const addressOf = (route: string) => routes.find((r) => r.route === route)?.address ?? "";

  beforeAll(async () => {
    s = loadSession();
    await connect(s);
    home = join(s.work, "self-hosted");
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    repo = join(s.work, "hello-stack");
    rmSync(repo, { recursive: true, force: true });
    cpSync(HELLO, repo, { recursive: true });
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=e2e", "-c", "user.email=e2e@x", "commit", "-qm", "hello-stack"]]) sh("git", ["-C", repo, ...a]);
    repo = realpathSync(repo);
    writeFileSync(join(home, "config.yaml"), [`gateway: { port: ${await freePort()} }`, "mcp: { port: 0 }", "limits: { local: { min_free_mem_gb: 0 } }",
      "projects:", "  hello:", `    repo: ${repo}`, ""].join("\n"), { mode: 0o600 });
    const out = openSync(join(home, "envd.stderr"), "a");
    const p = spawn(process.execPath, [ENVD], { env: env(), stdio: ["ignore", out, out], detached: true });
    p.unref();
    pid = p.pid!;
    // The token is written before the socket listens: ready once a call through the socket answers.
    for (const deadline = Date.now() + 2 * MIN; ; await sleep(1_000)) {
      if (existsSync(join(home, "cli.token")) && existsSync(join(home, "envd.sock"))) {
        c = await EnvdClient.connect(join(home, "envd.sock"), readFileSync(join(home, "cli.token"), "utf8").trim(), "cli").catch(() => undefined);
        if (c && (await c.call("env.list", {}).then(() => true, () => false))) break;
        c?.close();
        c = undefined;
      }
      if (Date.now() > deadline) throw new Error(`the self-hosted envd didn't start: ${readFileSync(join(home, "envd.stderr"), "utf8").slice(-2000)}`);
    }
  }, 3 * 60 * MIN);

  afterAll(async () => {
    if (c && envId) await c.call("env.down", { env: envId }).catch(() => {});
    c?.close();
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
  }, 10 * MIN);

  it("before public login, env_up with public: true gives each public route not_signed_in", async () => {
    const st = (await c!.call("env.up", { worktree: repo, public: true, waitSeconds: 600 })) as EnvStatus;
    envId = st.id;
    expect(st.phase).toBe("ready");
    expect(st.publicRoutes?.map((r) => [r.route, r.address, r.reason]).sort()).toEqual([["hooks", null, "not_signed_in"], ["rt", null, "not_signed_in"]]);
  }, 20 * MIN);

  it("pixie-env public login signs the machine in for public addresses alone, and the machine stays self-hosted", async () => {
    const r = await new Promise<{ code: number; err: string }>((resolve) => {
      const p = spawn(process.execPath, [CLI, "public", "login", "--control", s.controlUrl!, "--no-browser"], { cwd: home, env: env() });
      let err = "", asked = false;
      p.stderr.on("data", (d) => {
        err += d;
        const link = /paste the code it shows here:\s+(https?:\/\/\S+)/.exec(err)?.[1];
        if (!link || asked) return;
        asked = true;
        approveSignIn(s, link).then((code) => p.stdin.end(`${code}\n`), (e: Error) => { err += `\n[approving failed: ${e.message}]`; p.kill("SIGTERM"); });
      });
      p.on("close", (code) => resolve({ code: code ?? 1, err }));
    });
    expect(r.code, r.err).toBe(0);
    const cfg = parse(readFileSync(join(home, "config.yaml"), "utf8")) as { mode?: string; public?: { pixie?: { connector: string; domain: string } } };
    expect(cfg.mode).toBeUndefined();
    expect(cfg.public?.pixie?.connector).toMatch(/^pc-[0-9a-f]{8}$/);
    expect(cfg.public?.pixie?.domain).toBe(`${cfg.public!.pixie!.connector}.${DOMAIN}`);
  }, 10 * MIN);

  it("after it, a request from outside to the hooks address gets hello-stack's answer with the public name as its Host", async () => {
    for (let i = 0; i < 60; i++) {
      routes = ((await c!.call("env.status", { env: envId })) as EnvStatus).publicRoutes ?? [];
      if (routes.length && routes.every((r) => r.address && !r.reason)) break;
      log(`self-hosted public routes: ${JSON.stringify(routes)}`);
      await sleep(10_000);
    }
    expect(routes.every((r) => r.address && !r.reason), JSON.stringify(routes)).toBe(true);
    const host = new URL(addressOf("hooks")).hostname;
    let res: Response | null = null;
    for (let i = 0; i < 30 && !res; i++) res = await fetch(`${addressOf("hooks")}/api/hello`).catch(() => null) ?? (await sleep(10_000), null);
    expect(res?.status).toBe(200);
    expect(await res!.json()).toEqual({ hello: "from api", host });
  }, 20 * MIN);

  it("a websocket to the rt address echoes a message", async () => {
    const got = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(addressOf("rt").replace(/^https/, "wss"));
      // The echo server greets each connection first; the echo is the message after it.
      const seen: string[] = [];
      ws.once("open", () => ws.send("ping-check-23"));
      ws.on("message", (m) => { seen.push(String(m)); if (seen.includes("ping-check-23")) { resolve("ping-check-23"); ws.close(); } });
      ws.once("error", reject);
      setTimeout(() => reject(new Error(`no echo in 30 s: ${JSON.stringify(seen)}`)), 30_000);
    });
    expect(got).toBe("ping-check-23");
  }, 5 * MIN);

  it("the staging control plane holds the member's connector and no record of the self-hosted environment", () => {
    const file = join(s.work, "pg-dump-23.sql");
    staging(s, "dump", file);
    const dump = readFileSync(file, "utf8");
    const connector = (parse(readFileSync(join(home, "config.yaml"), "utf8")) as { public: { pixie: { connector: string } } }).public.pixie.connector;
    expect(dump).toContain(connector);
    expect(dump).not.toContain(envId);
  }, 10 * MIN);
});
