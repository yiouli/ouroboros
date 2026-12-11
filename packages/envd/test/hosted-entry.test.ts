/**
 * RLY-19 at the hosted entry points (design §11.1): a client-mode machine's `pixie-env ssh` (cli.ts's hostedSsh) and
 * the client role's env.forward reach the environment only through relay streams under an admin's grant. The `aws`
 * and `ssh` on PATH are stand-ins that record any call and fail, so a fall back to SSH over SSM is seen.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { runCli } from "../src/cli.js";
import { startClientRole } from "../src/daemon.js";
import { fileKeychain } from "../src/local/keychain.js";
import type { EnvRecord } from "../src/protocol/control.js";
import type { LiveVerb, RpcTarget } from "../src/protocol/live.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import { signGrant } from "../src/relay/grants.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { serveStream, type LiveServices } from "../src/relay/serve.js";
import { acceptSession } from "../src/relay/session.js";
import { wsWire } from "../src/relay/ws.js";
import { fakeIdp } from "./fake-idp.js";
import { FakeExposer } from "./fakes.js";

const target: RpcTarget = { runtime: "ec2", handle: { kind: "ec2", id: "i-0abc" }, project: "hello", envKey: "k", slug: "feat-1a2b", source: null, gateway: { port: 7480, domain: "localhost" }, generation: 1 };
const record: EnvRecord = { id: "env_1", slug: "feat-1a2b", project: "hello", principal: "user:alice", envKey: "k", phase: "ready", shipIgnored: [], target };

describe("hosted ssh and forward take the relay (RLY-19)", async () => {
  const idp = await fakeIdp();
  const gk = await joseKeys("EdDSA", { extractable: true });
  const priv = await exportJWK(gk.privateKey), pub = await exportJWK(gk.publicKey);
  const executor = generateKeyPair();
  const machine = generateKeyPair();
  const root = mkdtempSync(join(tmpdir(), "pixie-hosted-entry-"));

  // SSH over SSM is unavailable: aws and ssh record a call and fail.
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const cmd of ["aws", "ssh", "session-manager-plugin"]) {
    writeFileSync(join(bin, cmd), `#!/bin/sh\necho "${cmd} $*" >> "${join(root, "ssm-calls")}"\nexit 1\n`);
    chmodSync(join(bin, cmd), 0o755);
  }
  const ssmCalls = () => (existsSync(join(root, "ssm-calls")) ? readFileSync(join(root, "ssm-calls"), "utf8") : "");

  // What the environment's tcp route answers, reached by the executor.
  const db = createTcp((sock) => sock.on("data", (d) => sock.write(`db:${d}`)));
  await new Promise<void>((r) => db.listen(0, "127.0.0.1", r));

  // The broker and the executor in one: each relay session is accepted and its streams served, and recorded.
  const streams: { verb: LiveVerb; env: string | null; argv?: string[] }[] = [];
  const services = {
    target: async (env: string) => (env === "env_1" ? target : null),
    forward: async () => ({ host: "127.0.0.1" as const, port: (db.address() as AddressInfo).port }),
    sshArgv: async (_e: string, _t: RpcTarget, argv: string[]) => ["sh", "-c", 'printf "remote:%s" "$*"', "sh", ...argv],
  } as unknown as LiveServices;
  const broker = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => broker.once("listening", () => r()));
  broker.on("connection", (ws) => void acceptSession(wsWire(ws), {
    key: executor, grantKey: pub, now: () => Date.now(),
    projectOf: async (env) => (env === "env_1" ? "hello" : null),
    handle: (s, ctx) => { streams.push({ verb: ctx.verb, env: ctx.env, ...((ctx.args as { argv?: string[] }).argv ? { argv: (ctx.args as { argv: string[] }).argv } : {}) }); serveStream(services, s, ctx); },
  }));
  const brokerUrl = `ws://127.0.0.1:${(broker.address() as AddressInfo).port}`;

  // The control plane: I12 over HTTP, an admin's grants signed for this machine.
  const grants: LiveVerb[][] = [];
  const control = createHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void (async () => {
      const method = (req.url ?? "").replace(/^\/v1\//, "");
      const args = (JSON.parse(Buffer.concat(chunks).toString() || "{}") as { args?: unknown[] }).args ?? [];
      const answer = async (): Promise<unknown> => {
        if (method === "find" || method === "findByKey") return args[0] === "env_1" || args[0] === "k" ? record : null;
        if (method === "list") return [record];
        if (method === "resolve") return { project: "hello", executor: { id: "ex-0000e19e", relayKey: Buffer.from(executor.publicKey).toString("base64"), brokerUrl } };
        if (method === "grant") {
          const [t, verbs] = args as [{ project: string; env?: string }, LiveVerb[]];
          grants.push(verbs);
          const g = await signGrant(priv, { sub: "sub-alice", rk: fingerprint(machine.publicKey), project: t.project, ...(t.env ? { env: t.env } : {}), verbs, org: "org_1" }, Date.now());
          return { token: g.token, principal: "user:alice", project: t.project, ...(t.env ? { env: t.env } : {}), verbs, expiresAt: g.expiresAt };
        }
        return null;
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ result: await answer() }));
    })());
  });
  await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));

  // A connected and signed-in client-mode machine, which pinned the executor's key when the control plane first reported it.
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.yaml"), `mode: client\ncontrol: { url: "http://127.0.0.1:${(control.address() as AddressInfo).port}", org: u-alice }\n` +
    `idp: { issuer: "${idp.issuer}", clients: { control: envd-client }, login: { redirect_port: 7482 } }\nexecutor_pins: { ex-0000e19e: "${fingerprint(executor.publicKey)}" }\n` +
    "machine_id: mch_1\ngateway: { port: 0 }\nmcp: { port: 0 }\n", { mode: 0o600 });
  const keychain = fileKeychain(join(home, "keychain"));
  await keychain.set("relay-key", Buffer.from(machine.privateKey).toString("base64"));
  await keychain.set("session", JSON.stringify({ token: "pxs_alice", expiresAt: Date.now() + 3_600_000 }));

  const env = { PIXIE_ENV_HOME: process.env.PIXIE_ENV_HOME, PATH: process.env.PATH, PIXIE_ENV_KEYCHAIN: process.env.PIXIE_ENV_KEYCHAIN };
  process.env.PIXIE_ENV_HOME = home;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.PIXIE_ENV_KEYCHAIN = "file";
  afterAll(async () => {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    broker.close(); control.close(); db.close(); await idp.close();
  });

  it("RLY-19: a client-mode machine's pixie-env ssh opens an ssh stream through the relay under an admin's grant, never SSH over SSM", async () => {
    const stdin = new PassThrough();
    stdin.end();
    const stdout = new PassThrough();
    let printed = "";
    stdout.on("data", (c: Buffer) => (printed += c));
    const errs: string[] = [];
    const code = await runCli(["ssh", "env_1", "--", "uptime"], { out: () => {}, err: (s) => errs.push(s), stdin, stdout });
    expect(code, errs.join("\n")).toBe(0);
    expect(printed).toBe("remote:uptime");
    expect(streams).toContainEqual({ verb: "ssh", env: "env_1", argv: ["uptime"] });
    expect(grants.at(-1)).toEqual(["ssh", "forward"]);
    expect(ssmCalls()).toBe("");
  });

  it("RLY-19: the client role's env.forward carries each connection to the route as a forward stream through the relay, never SSH over SSM", async () => {
    const role = await startClientRole({ stateDir: home, keychain, exposer: new FakeExposer(), checkInMs: 3_600_000 });
    try {
      const scope: TokenScope = { principal: "user:alice", envs: "all", verbs: "admin" };
      const up = (await role.api.handle(scope, "env.forward", { env: "env_1", route: "db" })) as { route: string; host: string; port: number };
      expect(up).toMatchObject({ route: "db", host: "127.0.0.1" });
      const reply = await new Promise<string>((resolve, reject) => {
        const sock = connect(up.port, up.host, () => sock.write("select 1"));
        sock.on("data", (d) => { resolve(String(d)); sock.destroy(); });
        sock.on("error", reject);
      });
      expect(reply).toBe("db:select 1");
      expect(streams.filter((s) => s.verb === "forward")).toEqual([{ verb: "forward", env: "env_1" }]);
      expect(grants.at(-1)).toEqual(["ssh", "forward"]);
      expect(ssmCalls()).toBe("");
    } finally {
      await role.stop();
    }
  });
});
