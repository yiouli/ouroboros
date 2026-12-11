import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { GRANT_TTL_MS, grantAllows, signGrant, verifyGrant } from "../src/relay/grants.js";

const keys = async () => {
  const k = await generateKeyPair("EdDSA", { extractable: true });
  return { priv: await exportJWK(k.privateKey), pub: await exportJWK(k.publicKey) };
};

describe("grants (design §13.5 Grants)", () => {
  it("RLY-8: a grant is an EdDSA compact JWS with sub, rk, project, env, verbs and a 10-minute exp", async () => {
    const { priv, pub } = await keys();
    const now = 1_800_000_000_000;
    const g = await signGrant(priv, { sub: "sub-alice", rk: "SHA256:abc", project: "hello", env: "env_1", verbs: ["exec", "logs"] }, now);
    const [header, body] = g.token.split(".").slice(0, 2).map((p) => JSON.parse(Buffer.from(p, "base64url").toString()));
    expect(g.token.split(".")).toHaveLength(3);
    expect(header).toMatchObject({ alg: "EdDSA" });
    expect(body).toMatchObject({ sub: "sub-alice", rk: "SHA256:abc", project: "hello", env: "env_1", verbs: ["exec", "logs"] });
    expect(body.exp * 1000 - now).toBe(GRANT_TTL_MS);
    expect(GRANT_TTL_MS).toBe(600_000);
    expect(await verifyGrant(g.token, pub, now + GRANT_TTL_MS - 1000)).toMatchObject({ sub: "sub-alice", rk: "SHA256:abc", verbs: ["exec", "logs"] });
  });

  it("a grant may name the member's organization, which a grant without one leaves out", async () => {
    const { priv, pub } = await keys();
    const now = 1_800_000_000_000;
    const named = await signGrant(priv, { sub: "s", rk: "r", project: "p", verbs: ["exec"], org: "org_1a2b3c4d5e6f" }, now);
    expect(await verifyGrant(named.token, pub, now)).toMatchObject({ org: "org_1a2b3c4d5e6f", project: "p" });
    const plain = await signGrant(priv, { sub: "s", rk: "r", project: "p", verbs: ["exec"] }, now);
    expect(await verifyGrant(plain.token, pub, now)).not.toHaveProperty("org");
    expect(JSON.parse(Buffer.from(plain.token.split(".")[1]!, "base64url").toString())).not.toHaveProperty("org");
  });

  it("RLY-8: an expired grant and a grant from another key are refused", async () => {
    const { priv, pub } = await keys();
    const other = await keys();
    const now = 1_800_000_000_000;
    const g = await signGrant(priv, { sub: "s", rk: "r", project: "p", verbs: ["exec"] }, now);
    await expect(verifyGrant(g.token, pub, now + GRANT_TTL_MS)).rejects.toThrow(/expired/);
    const forged = await signGrant(other.priv, { sub: "s", rk: "r", project: "p", verbs: ["exec"] }, now);
    await expect(verifyGrant(forged.token, pub, now)).rejects.toThrow(/isn't signed/);
  });

  it("RLY-8: a grant allows only its verbs, its project and its environment, until it expires", async () => {
    const claims = { sub: "s", rk: "r", project: "hello", env: "env_1", verbs: ["exec" as const], exp: 2_000 };
    expect(grantAllows(claims, "exec", "hello", "env_1", 1_000_000)).toBeNull();
    expect(grantAllows(claims, "logs", "hello", "env_1", 1_000_000)).toMatch(/doesn't name logs/);
    expect(grantAllows(claims, "exec", "other", "env_1", 1_000_000)).toMatch(/project/);
    expect(grantAllows(claims, "exec", "hello", "env_2", 1_000_000)).toMatch(/environment/);
    expect(grantAllows(claims, "exec", "hello", "env_1", 2_000_000)).toMatch(/expired/);
  });
});
