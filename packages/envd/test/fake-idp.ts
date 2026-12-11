/**
 * A local OpenID provider for the relay and sign-in tests: discovery, a JWKS, an authorization endpoint that
 * remembers a signed-in browser by cookie (so `prompt=none` works), and a token endpoint with the authorization-code
 * grant checked against PKCE (S256), the password grant and refresh tokens.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export interface IdpClaims { sub: string; email?: string; aud: string; expiresIn?: string | number; issuer?: string; repository?: string }

export interface FakeIdp {
  issuer: string;
  token(claims: IdpClaims): Promise<string>;
  /** Signed by a key the issuer never published. */
  forged(claims: IdpClaims): Promise<string>;
  /** Every authorization request, with its query. */
  authorizations: URLSearchParams[];
  /** Every token request's form. */
  tokenRequests: URLSearchParams[];
  /** Refresh tokens stop working, as when the member is removed at the IdP. */
  revokeRefresh(): void;
  close(): Promise<void>;
}

export async function fakeIdp(opts: {
  user?: { sub: string; email: string; password?: string }; tokenTtl?: number;
  /** Also issue an OAuth access token, for the audience every signed-in user has, naming the client it was issued to. */
  accessTokens?: boolean;
  /** A refresh token works once: each use returns the next one, and a spent one is refused. */
  rotateRefresh?: boolean;
  /** false: a refresh answers with no ID token, as Supabase's OAuth server does (only the access and refresh tokens). */
  refreshIdToken?: boolean;
} = {}): Promise<FakeIdp> {
  const user = opts.user ?? { sub: "sub-alice", email: "alice@acme.test", password: "pw-alice" };
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { client: string; redirect: string; challenge: string }>();
  const refresh = new Map<string, string>();
  const sessions = new Set<string>();
  const authorizations: URLSearchParams[] = [];
  const tokenRequests: URLSearchParams[] = [];
  let issuer = "";
  const sign = (key: CryptoKey, c: IdpClaims & { extra?: Record<string, unknown> }) =>
    new SignJWT({ ...(c.email ? { email: c.email } : {}), ...(c.repository ? { repository: c.repository } : {}), ...(c.extra ?? {}) })
      .setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject(c.sub).setAudience(c.aud)
      .setIssuer(c.issuer ?? issuer).setIssuedAt().setExpirationTime(c.expiresIn ?? "5m").sign(key);
  const tokens = async (client: string) => {
    const r = `rt_${randomBytes(8).toString("hex")}`;
    refresh.set(r, client);
    return { id_token: await sign(privateKey, { sub: user.sub, email: user.email, aud: client, expiresIn: opts.tokenTtl ?? "5m" }),
      ...(opts.accessTokens ? { access_token: await sign(privateKey, { sub: user.sub, email: user.email, aud: "authenticated", expiresIn: opts.tokenTtl ?? "5m", extra: { client_id: client } }) } : {}),
      refresh_token: r, token_type: "Bearer", expires_in: 300 };
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, { issuer, jwks_uri: `${issuer}/jwks`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      authorizations.push(q);
      const redirect = new URL(q.get("redirect_uri") ?? "");
      redirect.searchParams.set("state", q.get("state") ?? "");
      const cookie = /idp_session=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
      const signedIn = !!cookie && sessions.has(cookie);
      if (q.get("prompt") === "none" && !signedIn) redirect.searchParams.set("error", "login_required");
      else if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) redirect.searchParams.set("error", "invalid_request");
      else {
        const code = `c_${randomBytes(8).toString("hex")}`;
        codes.set(code, { client: q.get("client_id") ?? "", redirect: q.get("redirect_uri") ?? "", challenge: q.get("code_challenge")! });
        redirect.searchParams.set("code", code);
      }
      const sid = cookie && signedIn ? cookie : randomBytes(8).toString("hex");
      sessions.add(sid);
      res.writeHead(302, { location: redirect.toString(), "set-cookie": `idp_session=${sid}; Path=/` }).end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => void (async () => {
        const f = new URLSearchParams(Buffer.concat(chunks).toString());
        tokenRequests.push(f);
        const client = f.get("client_id") ?? "";
        if (f.get("grant_type") === "authorization_code") {
          const c = codes.get(f.get("code") ?? "");
          codes.delete(f.get("code") ?? "");
          const challenge = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
          if (!c || c.client !== client || c.redirect !== f.get("redirect_uri") || c.challenge !== challenge) return json(400, { error: "invalid_grant" });
          return json(200, await tokens(client));
        }
        if (f.get("grant_type") === "password") {
          if (f.get("username") !== user.email || !user.password || f.get("password") !== user.password) return json(401, { error: "invalid_grant" });
          return json(200, await tokens(client));
        }
        if (f.get("grant_type") === "refresh_token") {
          if (refresh.get(f.get("refresh_token") ?? "") !== client) return json(400, { error: "invalid_grant" });
          if (opts.rotateRefresh) refresh.delete(f.get("refresh_token")!);
          const t: Record<string, unknown> = await tokens(client);
          if (opts.refreshIdToken === false) delete t.id_token;
          return json(200, t);
        }
        json(400, { error: "unsupported_grant_type" });
      })());
      return;
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    get issuer() { return issuer; },
    token: (c) => sign(privateKey, c),
    forged: (c) => sign(other.privateKey, c),
    authorizations, tokenRequests,
    revokeRefresh: () => refresh.clear(),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
