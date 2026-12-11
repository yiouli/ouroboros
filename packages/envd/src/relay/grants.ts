/**
 * Grants (design §13.2, §13.5): compact JWS signed with the control plane's Ed25519 grant key (`alg: EdDSA`), with
 * claims `sub` (the member), `rk` (the machine relay key's fingerprint), `project`, `env`, `verbs` and `exp`, ten
 * minutes after issue. The control plane signs them; the executor, which received the public key at enrollment,
 * verifies them, and a grant is necessary but never sufficient: the member's ID token must agree.
 */
import { importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { LIVE_VERBS, type LiveVerb } from "../protocol/live.js";

export const GRANT_TTL_MS = 10 * 60_000;

export interface GrantClaims {
  sub: string; rk: string; project: string; env?: string; verbs: LiveVerb[]; exp: number;
  /** The organization the member acts in, which an executor that serves several keeps them apart by. */
  org?: string;
  /**
   * The executor the grant is for: the one the control plane runs the project on when it signs. An executor refuses
   * a grant that names another, so a project that moved is out of its old executor's reach whatever a machine
   * remembers. A grant that names none is served by any executor of the organization.
   */
  ex?: string;
}

type Key = Awaited<ReturnType<typeof importJWK>>;
const keys = new WeakMap<object, Promise<Key>>();
const imported = (jwk: JWK): Promise<Key> => {
  let k = keys.get(jwk);
  if (!k) keys.set(jwk, (k = importJWK(jwk, "EdDSA")));
  return k;
};

/** Signs a grant valid for ten minutes from `now` (ms). `exp` in the claims is in seconds, as JWT has it. */
export async function signGrant(privateJwk: JWK, c: Omit<GrantClaims, "exp">, now: number, ttlMs = GRANT_TTL_MS): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + ttlMs;
  const token = await new SignJWT({ rk: c.rk, project: c.project, ...(c.env ? { env: c.env } : {}), verbs: c.verbs, ...(c.org ? { org: c.org } : {}), ...(c.ex ? { ex: c.ex } : {}) })
    .setProtectedHeader({ alg: "EdDSA", typ: "pixie-grant" })
    .setSubject(c.sub).setIssuedAt(Math.floor(now / 1000)).setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(await imported(privateJwk));
  return { token, expiresAt: Math.floor(expiresAt / 1000) * 1000 };
}

/** A grant's claims, after checking its signature against the grant key and its expiry against `now` (ms). Throws why not. */
export async function verifyGrant(token: string, publicJwk: JWK, now: number): Promise<GrantClaims> {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, await imported(publicJwk), { algorithms: ["EdDSA"], typ: "pixie-grant", currentDate: new Date(now), clockTolerance: 0 }));
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new Error(code === "ERR_JWT_EXPIRED" ? "the grant has expired" : "the grant isn't signed by this organization's control plane");
  }
  const verbs = payload.verbs;
  if (typeof payload.sub !== "string" || typeof payload.rk !== "string" || typeof payload.project !== "string" || typeof payload.exp !== "number"
    || !Array.isArray(verbs) || verbs.some((v) => !LIVE_VERBS.includes(v as LiveVerb)) || (payload.env !== undefined && typeof payload.env !== "string")
    || (payload.org !== undefined && typeof payload.org !== "string") || (payload.ex !== undefined && typeof payload.ex !== "string")) {
    throw new Error("the grant's claims are malformed");
  }
  return {
    sub: payload.sub, rk: payload.rk, project: payload.project, ...(payload.env ? { env: payload.env as string } : {}), verbs: verbs as LiveVerb[], exp: payload.exp,
    ...(payload.org ? { org: payload.org as string } : {}), ...(payload.ex ? { ex: payload.ex as string } : {}),
  };
}

/** Whether a verified grant lets a stream with this verb act on this project and env. */
export function grantAllows(g: GrantClaims, verb: LiveVerb, project: string, env: string | null, now: number): string | null {
  if (g.exp * 1000 <= now) return "the grant has expired";
  if (!g.verbs.includes(verb)) return `the grant doesn't name ${verb}`;
  if (g.project !== project) return `the grant is for project ${g.project}`;
  if (g.env && g.env !== env) return `the grant is for environment ${g.env}`;
  return null;
}
