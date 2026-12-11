/**
 * A project that moves to another executor (docs/hosted-envd-service, connected accounts): the machine learns where a
 * project runs from the control plane and follows when the answer changes, and a grant names the executor it is for,
 * so a call that still reaches the old executor is refused there whatever the machine remembers.
 */
import { exportJWK, generateKeyPair as joseKeys } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import type { LiveGrant, LiveVerb } from "../src/protocol/live.js";
import { RelayClient } from "../src/relay/client.js";
import { signGrant } from "../src/relay/grants.js";
import { readAll } from "../src/relay/mux.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { serveStream, type LiveServices } from "../src/relay/serve.js";
import { acceptSession, openSession } from "../src/relay/session.js";
import { fakeIdp } from "./fake-idp.js";
import { wirePair } from "./relay-fakes.js";

describe("following a project to the executor the control plane names", async () => {
  const idp = await fakeIdp();
  afterAll(() => idp.close());
  const gk = await joseKeys("EdDSA", { extractable: true });
  const priv = await exportJWK(gk.privateKey), pub = await exportJWK(gk.publicKey);
  const machine = generateKeyPair();

  /** An executor that records what reaches it: the source it was sent, the secrets it stores and every stream it served. */
  function executor(id: string) {
    const key = generateKeyPair();
    const got = { source: [] as string[], secrets: new Map<string, string>(), served: [] as string[], refused: [] as string[] };
    const services = {
      target: async () => null,
      syncPlan: async () => ({ shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }),
      sourceKnown: async () => [],
      pushSource: async (_p: string, h: { treeId: string }) => { got.source.push(h.treeId); return { stored: true as const }; },
      pushBuildRequest: async (hash: string) => { got.source.push(`build:${hash}`); return { stored: true as const }; },
      secrets: async (project: string, call: { op: string; name?: string }, value: Buffer | null) => {
        if (call.op === "set") { got.secrets.set(`${project}/${call.name}`, value!.toString()); return { name: call.name }; }
        return { names: [...got.secrets.keys()] };
      },
    } as unknown as LiveServices;
    const accept = (wire: Parameters<typeof acceptSession>[0]) => void acceptSession(wire, {
      key, grantKey: pub, now: () => Date.now(), executorId: id, projectOf: async () => null,
      handle: (s, ctx) => { got.served.push(`${ctx.verb}:${(ctx.args as { op?: string } | undefined)?.op ?? ""}`); serveStream(services, s, ctx); },
    });
    return { id, key, got, accept, resolution: { id, relayKey: Buffer.from(key.publicKey).toString("base64"), brokerUrl: "wss://broker" } };
  }

  function setup() {
    const cluster = executor("ex-c1c1c1c1"), own = executor("ex-0a0a0a0a");
    const by = new Map([[cluster.id, cluster], [own.id, own]]);
    // Where the control plane runs the project now, which a grant names and `resolve` answers.
    const at = { ex: cluster };
    let resolves = 0;
    const dialled: string[] = [];
    const grant = async (t: { project: string; env?: string }, verbs: LiveVerb[]): Promise<LiveGrant> => {
      const g = await signGrant(priv, { sub: "sub-alice", rk: fingerprint(machine.publicKey), project: t.project, verbs, ex: at.ex.id, org: "org_1" }, Date.now());
      return { token: g.token, principal: "user:alice", project: t.project, verbs, expiresAt: g.expiresAt };
    };
    const control = { resolve: async () => { resolves++; return { project: "shop", executor: at.ex.resolution }; }, grant };
    const client = new RelayClient({
      key: machine, pinned: () => [fingerprint(cluster.key.publicKey), fingerprint(own.key.publicKey)], now: () => Date.now(), control,
      dial: async (_broker, id) => { dialled.push(id); const [c, x] = wirePair(); by.get(id)!.accept(x); return c; },
    });
    return { cluster, own, at, client, control, dialled, resolves: () => resolves };
  }

  it("sends a project's source and secrets to the executor the control plane names after a move, and nothing more to the old one", async () => {
    const { cluster, own, at, client, control, dialled } = setup();
    // On the cluster first: what `env.up` and `secret set` do, each after asking where the project runs.
    client.placed("shop", (await control.resolve()).executor);
    await client.pushSource("shop", { treeId: "t1", gitTree: "t1", ignored: [] }, Buffer.alloc(0));
    await client.secretSet("shop", "API_KEY", Buffer.from("sk-1"));
    expect(cluster.got.source).toEqual(["t1"]);
    expect(cluster.got.secrets.get("shop/API_KEY")).toBe("sk-1");

    // The account moves to its own executor.
    at.ex = own;
    const before = cluster.got.served.length;
    client.placed("shop", (await control.resolve()).executor);
    await client.pushSource("shop", { treeId: "t2", gitTree: "t2", ignored: [] }, Buffer.alloc(0));
    await client.secretSet("shop", "API_KEY", Buffer.from("sk-2"));
    await client.pushBuildRequest("shop", "h1", { project: "shop" } as never);
    expect(own.got.source).toEqual(["t2", "build:h1"]);
    expect(own.got.secrets.get("shop/API_KEY")).toBe("sk-2");
    // The cluster heard nothing after the move: no stream, and its copy of the secret is the old one.
    expect(cluster.got.served).toHaveLength(before);
    expect(cluster.got.secrets.get("shop/API_KEY")).toBe("sk-1");
    expect(dialled).toEqual([cluster.id, own.id]);
    await client.stop();
  });

  it("a machine that was not told asks again when the old executor refuses its grant, and reaches the new one", async () => {
    const { cluster, own, at, client, resolves } = setup();
    await client.secretList("shop");
    expect(resolves()).toBe(1);
    at.ex = own;
    // Nothing told the client. Its next grant names the new executor, the old one refuses it, and the client asks.
    await client.secretSet("shop", "TOKEN", Buffer.from("v"));
    expect(own.got.secrets.get("shop/TOKEN")).toBe("v");
    expect(cluster.got.secrets.has("shop/TOKEN")).toBe(false);
    expect(resolves()).toBe(2);
    await client.stop();
  });

  it("an executor refuses a stream whose grant names another executor, before it looks anything up, and serves one that names it or none", async () => {
    const { cluster } = setup();
    const open = async (ex: string | undefined, env?: string) => {
      const [c, x] = wirePair();
      const asked: string[] = [];
      void acceptSession(x, { key: cluster.key, grantKey: pub, now: () => Date.now(), executorId: cluster.id,
        projectOf: async (e) => { asked.push(e); return null; }, handle: (s) => s.end("ok") });
      const g = await signGrant(priv, { sub: "sub-alice", rk: fingerprint(machine.publicKey), project: "shop", verbs: ["secrets", "exec"], ...(ex ? { ex } : {}), org: "org_1" }, Date.now());
      const session = await openSession(c, { key: machine, executorKey: cluster.key.publicKey, pinned: [fingerprint(cluster.key.publicKey)],
        proofs: { grants: [g.token] } });
      const s = session.open({ verb: env ? "exec" : "secrets", grant: 0, env: env ?? null, args: { project: "shop" } });
      s.end();
      const out = await readAll(s).then((b) => b.toString(), (e: Error) => e.message);
      return { out, asked };
    };
    expect((await open("ex-0a0a0a0a")).out).toMatch(/forbidden: this grant is for another executor/);
    // An environment's stream too: never `not_found`, which would tell the machine nothing about where to go.
    const env = await open("ex-0a0a0a0a", "env_1");
    expect(env.out).toMatch(/forbidden: this grant is for another executor/);
    expect(env.asked).toEqual([]);
    expect((await open(cluster.id)).out).toBe("ok");
    // A control plane that names no executor in its grants is served as before.
    expect((await open(undefined)).out).toBe("ok");
  });
});
