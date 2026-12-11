/**
 * One machine, hosted and local repos (docs/hosted-envd-service, HES-R25): one envd serves a repo a local project names
 * on this machine's runtime and every other repo through the hosted service, at once, on one socket and one tool
 * endpoint. An environment's later calls go to the side that started it. A config in the older `mode: client` shape
 * still reaches the hosted service.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import type { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import { configMode, parseConfig } from "../src/config.js";
import { startDaemon } from "../src/daemon.js";
import { fileKeychain } from "../src/local/keychain.js";
import { silentLogger } from "../src/log.js";
import type { LiveVerb } from "../src/protocol/live.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import type { EnvStatus } from "../src/protocol/types.js";
import { signGrant } from "../src/relay/grants.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { serveStream, type LiveServices } from "../src/relay/serve.js";
import { acceptSession } from "../src/relay/session.js";
import { COMPOSE, fakeData, FakeClock, FakeImageBuilder, FakeRuntime } from "./fakes.js";
import { wirePair } from "./relay-fakes.js";

const SPEC = `include: [compose.yaml]
x-env:
  version: 1
  project: shop
  expose:
    web: { service: web, port: 3000 }
  ready:
    healthy: [web]
`;

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });

/** A committed git repo holding these files, with this origin remote when one is given. */
function repo(files: Record<string, string>, remote?: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "envd-routed-repo-")));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  if (remote) git(dir, "remote", "add", "origin", remote);
  return dir;
}

describe("one envd serves hosted and local repos at once (HES-R25)", async () => {
  const gk = await joseKeys("EdDSA", { extractable: true });
  const priv = await exportJWK(gk.privateKey), pub = await exportJWK(gk.publicKey);
  const executor = generateKeyPair();
  const machine = generateKeyPair();
  const executorId = "ex-0000e19e";

  // The hosted service's executor, reached through the relay: it answers the sync plan and takes the source.
  const pushed: string[] = [];
  const services = {
    target: async () => null,
    syncPlan: async () => ({ shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }),
    sourceKnown: async () => [],
    pushSource: async (_p: string, h: { treeId: string }) => { pushed.push(h.treeId); return { stored: true as const }; },
  } as unknown as LiveServices;
  const dial = async () => {
    const [c, x] = wirePair();
    void acceptSession(x, { key: executor, grantKey: pub, now: () => Date.now(), executorId, projectOf: async () => null, handle: (s, ctx) => serveStream(services, s, ctx) });
    return c;
  };

  // The hosted service's control plane, I12 over HTTP: it records each call and serves one environment, env_h1.
  const calls: { method: string; args: unknown[] }[] = [];
  let hostedUp = false;
  const hostedStatus = (key: string): EnvStatus => ({
    id: "env_h1", slug: "main-h1", envKey: key, project: "hello", name: null, worktree: null, branch: "main", runtime: "ec2", phase: "provisioning",
    generation: 1, servedGeneration: 0, urls: {}, servedTreeId: null, worktreeTreeId: null, behind: false, services: [], deadlines: { idle: null, hard: null }, keep: false,
  } as unknown as EnvStatus);
  let hostedKey = "";
  const record = () => ({ id: "env_h1", slug: "main-h1", project: "hello", principal: "user:alice", envKey: hostedKey, phase: "provisioning", shipIgnored: [],
    target: { runtime: "ec2", handle: null, project: "hello", envKey: hostedKey, slug: "main-h1", source: null, gateway: { port: 7480, domain: "localhost" }, generation: 1 } });
  const control: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void (async () => {
      const method = (req.url ?? "").replace(/^\/v1\//, "");
      const args = (JSON.parse(Buffer.concat(chunks).toString() || "{}") as { args?: unknown[] }).args ?? [];
      calls.push({ method, args });
      const answer = async (): Promise<unknown> => {
        if (method === "resolve") return { project: "hello", executor: { id: executorId, relayKey: Buffer.from(executor.publicKey).toString("base64"), brokerUrl: "wss://broker" } };
        if (method === "grant") {
          const [t, verbs] = args as [{ project: string; env?: string }, LiveVerb[]];
          const g = await signGrant(priv, { sub: "sub-alice", rk: fingerprint(machine.publicKey), project: t.project, ...(t.env ? { env: t.env } : {}), verbs, org: "org_1", ex: executorId }, Date.now());
          return { token: g.token, principal: "user:alice", project: t.project, ...(t.env ? { env: t.env } : {}), verbs, expiresAt: g.expiresAt };
        }
        if (method === "up") { hostedUp = true; hostedKey = (args[1] as { envKey: string }).envKey; return hostedStatus(hostedKey); }
        if (method === "find") return hostedUp && args[0] === "env_h1" ? record() : null;
        if (method === "findByKey") return hostedUp && args[0] === hostedKey ? record() : null;
        if (method === "list") return hostedUp ? [record()] : [];
        if (method === "status") return hostedStatus(hostedKey);
        return null;
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ result: await answer() }));
    })());
  });
  await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));
  afterAll(() => new Promise((r) => control.close(r)));
  const url = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const of = (method: string) => calls.filter((c) => c.method === method);

  const pins = `{ ${executorId}: "${fingerprint(executor.publicKey)}" }`;
  const idp = `{ issuer: "https://idp.test", clients: { control: envd-client }, login: { redirect_port: 7482 } }`;
  const local = repo({ "compose.env.yaml": SPEC, "compose.yaml": COMPOSE, "web/Dockerfile": "FROM node", "api/Dockerfile": "FROM node" });
  const other = repo({ "README.md": "hello\n" }, "git@github.com:acme/hello.git");

  /** A daemon on this config, signed in to the hosted service, with a fake local runtime. */
  async function daemon(text: string) {
    const state = mkdtempSync(join(tmpdir(), "envd-routed-state-"));
    writeFileSync(join(state, "config.yaml"), text, { mode: 0o600 });
    const keychain = fileKeychain(join(state, "keychain"));
    await keychain.set("relay-key", Buffer.from(machine.privateKey).toString("base64"));
    await keychain.set("session", JSON.stringify({ token: "pxs_alice", expiresAt: Date.now() + 3_600_000 }));
    const runtime = new FakeRuntime(new FakeClock(Date.now()));
    const d = await startDaemon({
      stateDir: state, log: silentLogger, tickMs: 60_000, runtimes: { "local-compose": runtime }, data: { migrate: fakeData() },
      images: new FakeImageBuilder() as unknown as LocalImageBuilder, config: parseConfig(text, state), hosted: { keychain, dial, checkInMs: 3_600_000 },
    });
    return { d, runtime, state };
  }
  const scope: TokenScope = { principal: "user:alice", envs: "all", verbs: "admin" };

  it("brings up a worktree whose repo a local project names locally, and another repo's env_up through the hosted service, and sends each status to its side", async () => {
    calls.length = 0;
    const { d } = await daemon(`gateway: { port: 0 }\nmcp: { port: 0 }\nlimits: { local: { min_free_mem_gb: 0 } }\n`
      + `projects:\n  shop:\n    repo: ${local}\n`
      + `hosted:\n  control: { url: "${url}", org: u-alice }\n  idp: ${idp}\n  executor_pins: ${pins}\n  machine_id: mch_1\n`);
    try {
      const mine = (await d.api.handle(scope, "env.up", { worktree: local })) as EnvStatus;
      expect(mine).toMatchObject({ project: "shop", runtime: "local-compose" });
      expect(of("up")).toEqual([]);

      const theirs = (await d.api.handle(scope, "env.up", { worktree: other })) as EnvStatus;
      expect(theirs).toMatchObject({ id: "env_h1", project: "hello" });
      expect(of("up")).toHaveLength(1);
      expect(of("resolve").map((c) => c.args[0])).toContainEqual({ repoRemote: "git@github.com:acme/hello.git" });
      expect(pushed.length).toBeGreaterThan(0);

      // Each environment's status reaches the side that started it.
      const before = of("status").length;
      expect(await d.api.handle(scope, "env.status", { env: mine.id })).toMatchObject({ id: mine.id, project: "shop" });
      expect(of("status")).toHaveLength(before);
      expect(await d.api.handle(scope, "env.status", { env: "env_h1" })).toMatchObject({ id: "env_h1", project: "hello" });
      expect(of("status")).toHaveLength(before + 1);
      // The local environment is in this machine's own store, and the hosted one is not.
      expect(d.store.getEnv(mine.id)).toBeTruthy();
      expect(d.store.getEnv("env_h1")).toBeFalsy();

      // The list holds both.
      const all = (await d.api.handle(scope, "env.list", {})) as EnvStatus[];
      expect(all.map((e) => e.project).sort()).toEqual(["hello", "shop"]);
    } finally {
      await d.stop();
    }
  }, 30_000);

  it("reads a mode: client config as a hosted block with no local projects, which still reaches the hosted service", async () => {
    calls.length = 0;
    const text = `mode: client\ncontrol: { url: "${url}", org: u-alice }\nidp: ${idp}\nexecutor_pins: ${pins}\nmachine_id: mch_1\n`
      + "gateway: { port: 0 }\nmcp: { port: 0 }\nprojects:\n  hello: { repo: /src/hello }\n";
    const cfg = parseConfig(text, "/tmp/unused");
    expect(cfg.projects).toEqual({});
    expect(cfg.hosted).toMatchObject({ control: { url, org: "u-alice" }, machineId: "mch_1" });
    const { d, state } = await daemon(text);
    try {
      expect(configMode(state)).toBe("client");
      expect(await d.api.handle(scope, "env.up", { worktree: other })).toMatchObject({ id: "env_h1", project: "hello" });
      expect(of("up")).toHaveLength(1);
      expect(await d.api.handle(scope, "env.status", { env: "env_h1" })).toMatchObject({ id: "env_h1" });
      expect(of("status")).toHaveLength(1);
    } finally {
      await d.stop();
    }
  }, 30_000);
});
