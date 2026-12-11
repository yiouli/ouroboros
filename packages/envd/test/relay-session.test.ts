import { exportJWK, generateKeyPair as joseKeys, type JWK } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signGrant } from "../src/relay/grants.js";
import { readAll } from "../src/relay/mux.js";
import { fingerprint, generateKeyPair } from "../src/relay/noise.js";
import { acceptSession, IDLE_MS, openSession, RelayRefused, type StreamContext } from "../src/relay/session.js";
import { wirePair } from "./relay-fakes.js";

describe("relay sessions (design §13.2)", async () => {
  afterEach(() => vi.useRealTimers());
  const gk = await joseKeys("EdDSA", { extractable: true });
  const grantPriv = await exportJWK(gk.privateKey);
  const grantPub = await exportJWK(gk.publicKey);
  const machine = generateKeyPair();
  const executor = generateKeyPair();
  const rk = fingerprint(machine.publicKey);

  const grant = (over: { sub?: string; rk?: string; verbs?: string[]; env?: string; key?: JWK; at?: number; ttl?: number } = {}) =>
    signGrant(over.key ?? grantPriv, { sub: over.sub ?? "sub-alice", rk: over.rk ?? rk, project: "hello", env: over.env ?? "env_1", verbs: (over.verbs ?? ["exec"]) as never, org: "org_1" },
      over.at ?? Date.now(), over.ttl).then((g) => g.token);

  /** An executor endpoint answering every stream with its context, and a client session to it. */
  async function connect(proofs: { grants: string[] }, o: { pinned?: string[]; executorKey?: Uint8Array; tap?: (b: Uint8Array) => void } = {}) {
    const [c, x] = wirePair(o.tap);
    const refused: string[] = [];
    const served: StreamContext[] = [];
    void acceptSession(x, {
      key: executor, grantKey: grantPub, now: () => Date.now(), onRefused: (r) => refused.push(r),
      projectOf: async (env) => (env.startsWith("env_") ? "hello" : null),
      handle: (s, ctx) => { served.push(ctx); s.end(JSON.stringify({ verb: ctx.verb, env: ctx.env })); },
    });
    const session = openSession(c, { key: machine, executorKey: o.executorKey ?? executor.publicKey, pinned: o.pinned ?? [fingerprint(executor.publicKey)], proofs });
    return { session, refused, served };
  }

  it("RLY-5: with the pinned key, the session opens and streams reach the executor with the member and machine they act for", async () => {
    const { session, served } = await connect({ grants: [await grant()] });
    const s = (await session).open({ verb: "exec", grant: 0, env: "env_1", args: { argv: ["true"] } });
    s.end();
    expect(JSON.parse((await readAll(s)).toString())).toEqual({ verb: "exec", env: "env_1" });
    expect(served[0]).toMatchObject({ verb: "exec", project: "hello", machine: rk, actor: { sub: "sub-alice" }, args: { argv: ["true"] } });
  });

  it("RLY-5: envd refuses an executor key it didn't pin, before sending anything", async () => {
    const stranger = generateKeyPair();
    const sent: Uint8Array[] = [];
    const { session } = await connect({ grants: [await grant()] }, { executorKey: stranger.publicKey, tap: (b) => sent.push(b) });
    await expect(session).rejects.toThrow(/isn't the one this machine pinned/);
    expect(sent).toHaveLength(0);
  });

  it("RLY-5: the proofs and stream bytes cross the wire encrypted", async () => {
    const seen: Buffer[] = [];
    const token = await grant();
    const { session } = await connect({ grants: [token] }, { tap: (b) => seen.push(Buffer.from(b)) });
    const s = (await session).open({ verb: "exec", grant: 0, env: "env_1", args: { marker: "MARKER-7f3c" } });
    s.end("MARKER-7f3c");
    await readAll(s);
    const all = Buffer.concat(seen);
    expect(all.includes(Buffer.from(token.slice(0, 40)))).toBe(false);
    expect(all.includes(Buffer.from("MARKER-7f3c"))).toBe(false);
  });

  const refusals: [string, () => Promise<{ grants: string[] }>, RegExp][] = [
    ["an expired grant", async () => ({ grants: [await grant({ at: Date.now() - 11 * 60_000 })] }), /expired/],
    ["a forged grant", async () => ({ grants: [await grant({ key: await exportJWK((await joseKeys("EdDSA", { extractable: true })).privateKey) })] }), /isn't signed/],
    ["a grant for another relay key", async () => ({ grants: [await grant({ rk: fingerprint(generateKeyPair().publicKey) })] }), /another machine's relay key/],
    // The grants name the member (option E, #572): a session acts for one, so grants for two are refused.
    ["grants naming two members", async () => ({ grants: [await grant(), await grant({ sub: "sub-bob" })] }), /more than one member/],
    ["no grant", async () => ({ grants: [] }), /no grant/],
  ];
  for (const [what, proofs, why] of refusals) {
    it(`RLY-7: a session with ${what} is refused`, async () => {
      const { session, refused } = await connect(await proofs());
      await expect(session).rejects.toBeInstanceOf(RelayRefused);
      await expect(session).rejects.toThrow(why);
      expect(refused).toHaveLength(1);
    });
  }

  it("RLY-7: a stream outside its grant's verbs or environment is refused, the session staying open", async () => {
    const { session, served } = await connect({ grants: [await grant({ verbs: ["logs"] })] });
    const sess = await session;
    const a = sess.open({ verb: "exec", grant: 0, env: "env_1" });
    a.end();
    await expect(readAll(a)).rejects.toThrow(/doesn't name exec/);
    const b = sess.open({ verb: "logs", grant: 0, env: "env_2" });
    b.end();
    await expect(readAll(b)).rejects.toThrow(/environment env_1/);
    const c = sess.open({ verb: "logs", grant: 3, env: "env_1" });
    c.end();
    await expect(readAll(c)).rejects.toThrow(/no grant/);
    const d = sess.open({ verb: "logs", grant: 0, env: "env_1" });
    d.end();
    await readAll(d);
    expect(served.map((s) => s.verb)).toEqual(["logs"]);
  });

  it("RLY-8: once the grant a stream names expires, the stream is refused; proofs renewed in-session serve it again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now());
    const { session } = await connect({ grants: [await grant()] });
    const sess = await session;
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    const a = sess.open({ verb: "exec", grant: 0, env: "env_1" });
    a.end();
    await expect(readAll(a)).rejects.toThrow(/expired/);
    sess.renew({ grants: [await grant()] });
    const b = sess.open({ verb: "exec", grant: 0, env: "env_1" });
    b.end();
    expect(JSON.parse((await readAll(b)).toString())).toMatchObject({ verb: "exec" });
  });

  it("RLY-14: a session closes after 10 minutes without streams, and not while one is open", async () => {
    const { session } = await connect({ grants: [await grant()] });
    const sess = await session;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A stream opened now keeps the session up past ten minutes.
    const s = sess.open({ verb: "exec", grant: 0, env: "env_1" });
    await vi.advanceTimersByTimeAsync(IDLE_MS + 1000);
    expect(sess.closed).toBe(false);
    s.end();
    await readAll(s);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    expect(sess.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sess.closed).toBe(true);
    expect(IDLE_MS).toBe(600_000);
  });
});
