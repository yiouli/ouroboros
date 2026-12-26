import { createServer, get as httpGet } from "node:http";
import { LocalGateway } from "../src/gateway/gateway.js";
import type { AddressInfo } from "node:net";
import { decodeJwt, exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "../src/protocol/ipc.js";
import type { LiveGrant, LiveVerb, RpcTarget } from "../src/protocol/live.js";
import { RelayClient } from "../src/relay/client.js";
import { signGrant } from "../src/relay/grants.js";
import { decodeFrame, FRAME } from "../src/relay/mux.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { serveStream, type LiveServices } from "../src/relay/serve.js";
import { acceptSession } from "../src/relay/session.js";
import { fakeIdp } from "./fake-idp.js";
import { wirePair } from "./relay-fakes.js";

const target = (project = "hello"): RpcTarget => ({ runtime: "ec2", handle: null, project, envKey: "k", slug: "s", source: null, gateway: { port: 7480, domain: "localhost" }, generation: 1 });

describe("I5 through the relay (design §5.5, §13.2)", async () => {
  const idp = await fakeIdp();
  const web = createServer((req, res) => res.end(`page ${req.url}`));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  afterAll(async () => { await idp.close(); web.close(); });
  afterEach(() => vi.useRealTimers());
  const gk = await joseKeys("EdDSA", { extractable: true });
  const priv = await exportJWK(gk.privateKey), pub = await exportJWK(gk.publicKey);
  const machine = generateKeyPair(), executor = generateKeyPair();

  function setup(svc: Partial<LiveServices> = {}, o: { brokerDown?: number; brokerWaitMs?: number; brokerStatus?: number } = {}) {
    let refusals = o.brokerDown ?? 0;
    const tokens: string[] = [];
    const frames: { verb?: string; type: number; id?: number; op?: string }[] = [];
    let sessions = 0;
    const grants: { target: unknown; verbs: LiveVerb[] }[] = [];
    const services: LiveServices = {
      target: async (env) => (/^env_1\d*$/.test(env) ? target() : null),
      exec: async (_e, _t, req) => ({ code: 0, stdout: `ran ${req.argv.join(" ")}`, stderr: "", truncated: false }),
      sqlDefaults: async () => ({ service: "db", db: "app" }),
      scenarios: async () => [],
      logs: async function* () { yield { at: 1, service: "api", line: "one" }; yield { at: 2, service: "api", line: "two" }; },
      upstream: async () => ({ host: "127.0.0.1", port: (web.address() as AddressInfo).port }),
      forward: async () => ({ host: "127.0.0.1", port: (web.address() as AddressInfo).port }),
      syncPlan: async () => ({ shipIgnored: [".env"], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }),
      sourceKnown: async (_p, c) => c.slice(0, 1),
      pushSource: async () => ({ stored: true }),
      evidence: async () => [{ path: "manifest.json", content: Buffer.from("{}").toString("base64") }],
      pushBuildRequest: async () => ({ stored: true }),
      ...svc,
    };
    const client = new RelayClient({
      key: machine, pinned: () => [fingerprint(executor.publicKey)], now: () => Date.now(),
      control: {
        resolve: async () => ({ project: "hello", executor: { id: "ex-00000001", relayKey: Buffer.from(executor.publicKey).toString("base64"), brokerUrl: "wss://broker" } }),
        grant: async (t, verbs): Promise<LiveGrant> => {
          grants.push({ target: t, verbs });
          const g = await signGrant(priv, { sub: "sub-alice", rk: fingerprint(machine.publicKey), project: t.project, ...(t.env ? { env: t.env } : {}), verbs, org: "org_1" }, Date.now());
          tokens.push(g.token);
          return { token: g.token, principal: "user:alice", project: t.project, verbs, expiresAt: g.expiresAt };
        },
      },
      ...(o.brokerWaitMs !== undefined ? { brokerWaitMs: o.brokerWaitMs } : {}),
      dial: async () => {
        // The broker before the executor's link is back: the error dialSession throws for its answer.
        if (refusals > 0) { refusals--; throw new Error(`the broker answered ${o.brokerStatus ?? 503}`); }
        sessions++;
        const [c, x] = wirePair();
        void acceptSession(x, {
          key: executor, grantKey: pub, now: () => Date.now(),
          projectOf: async (env) => (await services.target(env))?.project ?? null,
          handle: (s, ctx) => { frames.push({ verb: ctx.verb, type: FRAME.OPEN, id: s.id, op: (ctx.args as { op?: string } | undefined)?.op }); serveStream(services, s, ctx); },
        });
        return c;
      },
    });
    return { client, frames, grants, tokens, sessions: () => sessions };
  }

  it("RLY-6: each I5 call is its own stream in one session, under one grant per environment and one per project", async () => {
    const { client, frames, grants, sessions } = setup();
    expect(await client.exec("env_1", target(), { service: "api", argv: ["echo", "hi"] })).toMatchObject({ code: 0, stdout: "ran echo hi" });
    expect(await client.sqlDefaults("env_1", target())).toEqual({ service: "db", db: "app" });
    const lines: string[] = [];
    for await (const l of client.logs("env_1", target(), {})) lines.push(l.line);
    expect(lines).toEqual(["one", "two"]);
    expect(await client.sourceKnown("hello", ["t1", "t2"])).toEqual(["t1"]);
    expect(frames.map((f) => f.verb)).toEqual(["exec", "sql", "logs", "source"]);
    expect(sessions()).toBe(1);
    expect(grants).toEqual([{ target: { project: "hello", env: "env_1" }, verbs: ["exec", "sql", "logs", "upstream", "verifier", "evidence"] },
      { target: { project: "hello" }, verbs: ["source", "images"] }]);
    await client.stop();
  });

  it("ACC-12: a dial waits out the broker's 503 while the executor's link is down, and gives up on anything else or past its wait", async () => {
    // Check 12 asked for its source push 20 s after the control plane, which runs the broker, came back (live run 3).
    const back = setup({}, { brokerDown: 2 });
    expect(await back.client.sourceKnown("hello", ["t1"])).toEqual(["t1"]);
    expect(back.sessions()).toBe(1);
    await back.client.stop();
    const other = setup({}, { brokerDown: 1, brokerStatus: 401 });
    await expect(other.client.sourceKnown("hello", ["t1"])).rejects.toThrow(/the broker answered 401/);
    await other.client.stop();
    const gone = setup({}, { brokerDown: 50, brokerWaitMs: 2_500 });
    await expect(gone.client.sourceKnown("hello", ["t1"])).rejects.toThrow(/the broker answered 503/);
    await gone.client.stop();
  }, 30_000);

  it("RLY-6: each bulk transfer (a source push, a build request, a run's evidence) is a stream of its own, and a small call isn't held behind them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const got: Record<string, unknown> = {};
    const big = (n: number, seed: number) => Buffer.alloc(n, seed).toString("base64");
    const { client, frames, sessions } = setup({
      pushSource: async (_p, h, pack) => { got.header = h; got.pack = pack.length; await gate; return { stored: true }; },
      pushBuildRequest: async (hash, req) => { got.hash = hash; got.request = req; return { stored: true }; },
      evidence: async () => [{ path: "trace.zip", content: big(2 << 20, 7) }],
    });
    const header = { treeId: "a".repeat(40), gitTree: "b".repeat(40), ignored: [{ path: ".env", mode: 0o644, content: big(300_000, 1) }] };
    const push = client.pushSource("hello", header, Buffer.alloc(3 << 20, 9));
    const request = { project: "hello", output: { discard: true }, context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "0".repeat(64), content: big(400_000, 2) }] }, dockerfile: { path: "Dockerfile" } };
    const pushedRequest = client.pushBuildRequest("hello", "c".repeat(64), request as never);
    const evidence = client.evidence("env_1", target(), "vr_20261029T120000_abc123");
    // The source push is still in flight, yet a small call on its own stream comes straight back.
    let pushed = false;
    void push.then(() => (pushed = true));
    expect(await client.exec("env_1", target(), { service: "api", argv: ["true"] })).toMatchObject({ code: 0 });
    expect(pushed).toBe(false);
    expect(await pushedRequest).toEqual({ stored: true });
    expect((await evidence)[0]!.content.length).toBe(big(2 << 20, 7).length);
    release();
    expect(await push).toEqual({ stored: true });
    expect(got).toMatchObject({ pack: 3 << 20, header, hash: "c".repeat(64), request });
    const bulk = frames.filter((f) => (f.verb === "source" && f.op === "push") || f.op === "pushBuildRequest" || f.verb === "evidence");
    expect(bulk.map((f) => f.verb).sort()).toEqual(["evidence", "images", "source"]);
    const ids = frames.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(sessions()).toBe(1);
    await client.stop();
  });

  it("RLY-6: every gateway connection is a stream of its own, many at once in the one session", async () => {
    const { client, frames, sessions } = setup();
    const up = await client.upstream("env_1", target());
    expect(up.host).toBe("127.0.0.1");
    const pages = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`http://127.0.0.1:${up.port}/a${i}`, { headers: { connection: "close" } }).then((r) => r.text())));
    expect(pages).toEqual(Array.from({ length: 6 }, (_, i) => `page /a${i}`));
    expect(frames.filter((f) => f.verb === "upstream").length).toBe(6);
    expect(sessions()).toBe(1);
    await client.stop();
  });

  it("RLY-12: the gateway serves every one of many sequential requests through relay streams, its pooled sockets included", async () => {
    const { client } = setup();
    const gw = new LocalGateway({ port: 0, domain: "localhost", activityEveryMs: 60_000 });
    await gw.listen();
    gw.register("env_1", [{ envSlug: "s-1", name: "web", hostname: "web.s-1.localhost", kind: "http" }], () => client.upstream("env_1", target()));
    const codes: number[] = [];
    for (let i = 0; i < 200; i++) {
      const r = await new Promise<number>((resolve) => {
        const req = httpGet({ host: "127.0.0.1", port: gw.port, path: `/p${i}`, headers: { host: "web.s-1.localhost:7480", connection: "close" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
        req.on("error", () => resolve(-1));
      });
      codes.push(r);
    }
    expect(codes.filter((c) => c !== 200)).toEqual([]);
    await gw.close();
    await client.stop();
  }, 60_000);

  it("RLY-8: envd renews grants and the ID token in the open session, so streams keep working past ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    const { client, grants, sessions } = setup();
    await client.exec("env_1", target(), { service: "api", argv: ["a"] });
    vi.setSystemTime(Date.now() + 8 * 60_000);
    await client.renewAll();
    // renewAll itself asked for the grant again and sent it into the session, before any call needed it.
    expect(grants.length).toBe(2);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await client.exec("env_1", target(), { service: "api", argv: ["b"] })).toMatchObject({ stdout: "ran b" });
    expect(grants.length).toBe(2);
    expect(sessions()).toBe(1);
    await client.stop();
  });

  it("RLY-6: an executor's errors reach the caller with their code, and an env it doesn't hold is not_found", async () => {
    const { client } = setup({ exec: async () => { throw new IpcError("busy", "the env is syncing"); } });
    await expect(client.exec("env_1", target(), { service: "api", argv: [] })).rejects.toMatchObject({ code: "busy", message: "the env is syncing" });
    await expect(client.exec("env_9", target(), { service: "api", argv: [] })).rejects.toMatchObject({ code: "not_found" });
    await client.stop();
  });

  it("RLY-8: renewal sends fresh grants into the session, so a stream after the first grant expired is served", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    const { client, tokens } = setup();
    await client.exec("env_1", target(), { service: "api", argv: ["a"] });
    const first = decodeJwt(tokens[0]!).exp! * 1000;
    vi.setSystemTime(first - 2 * 60_000);
    await client.renewAll();
    const renewed = decodeJwt(tokens.at(-1)!).exp! * 1000;
    expect(renewed).toBeGreaterThan(first);
    // Past the first grant's expiry: only the renewed grants, sent in the open session, get this stream served.
    vi.setSystemTime(first + 60_000);
    expect(await client.exec("env_1", target(), { service: "api", argv: ["b"] })).toMatchObject({ stdout: "ran b" });
    await client.stop();
  });

  it("RLY-8: a machine that reaches more environments than one renewal can carry keeps reaching each of them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    const { client, sessions } = setup();
    const ran = (env: string) => client.exec(env, target(), { service: "api", argv: ["a"] }).then((r) => r.stdout);
    for (let i = 0; i < 200; i++) expect(await ran(`env_1${i}`)).toBe("ran a");
    // One dropped long ago is asked for again, and the rest are renewed in the open session.
    expect(await ran("env_10")).toBe("ran a");
    vi.setSystemTime(Date.now() + 8 * 60_000);
    await client.renewAll();
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await Promise.all(["env_10", "env_11", "env_1199"].map(ran))).toEqual(["ran a", "ran a", "ran a"]);
    expect(sessions()).toBe(1);
    await client.stop();
  });

  it("RLY-19: forward runs through the relay under an admin grant, each connection a forward stream", async () => {
    const { client, frames, grants } = setup();
    const up = await client.forward("env_1", target(), "db");
    expect(up.host).toBe("127.0.0.1");
    const page = await fetch(`http://127.0.0.1:${up.port}/rows`, { headers: { connection: "close" } }).then((r) => r.text());
    expect(page).toBe("page /rows");
    expect(frames.map((f) => f.verb)).toEqual(["forward"]);
    expect(grants).toEqual([{ target: { project: "hello", env: "env_1" }, verbs: ["ssh", "forward"] }]);
    await client.stop();
  });

  it("RLY-19: ssh runs on the executor under an admin grant and carries bytes both ways", async () => {
    const { client, grants } = setup({ sshArgv: async (_e, _t, argv) => ["sh", "-c", `printf 'remote:'; cat; echo " ${argv.join(" ")}"`] });
    const s = await client.ssh("env_1", target(), ["uptime"]);
    s.end("typed");
    const out = await new Promise<string>((resolve) => { let b = ""; s.on("data", (c: Buffer) => (b += c)); s.on("end", () => resolve(b)); });
    expect(out).toBe("remote:typed uptime\n");
    expect(grants.at(-1)).toEqual({ target: { project: "hello", env: "env_1" }, verbs: ["ssh", "forward"] });
    await client.stop();
  });

  it("RLY-5: a client whose pinned key doesn't match the executor's refuses to open the session", async () => {
    const { client } = setup();
    (client as unknown as { d: { pinned: () => string[] } }).d.pinned = () => [fingerprint(generateKeyPair().publicKey)];
    await expect(client.exec("env_1", target(), { service: "api", argv: [] })).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/pinned/) });
    expect(decodeFrame).toBeTruthy();
  });
});
