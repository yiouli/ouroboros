/**
 * `pixie-env public login` (design §9.5): a self-hosted machine signs in to pixie.ai for public addresses alone. It
 * runs the same sign-in as `pixie-env login`, against the service's own document, keeps that sign-in's tokens under
 * `public-` names in the keychain, apart from any hosted sign-in, and registers a connector bound to the member. The
 * connector's id and domain go to `public.pixie` in the config; the machine's mode stays as it was.
 */
import type { ClientConfig } from "../config.js";
import type { Keychain } from "./keychain.js";
import { answering, CallbackPage, Credentials, httpJson, openServiceSession, patchConfig, serviceIdp, serviceTokens, type SignInDeps } from "./login.js";

/** The keychain under the public sign-in's own names, so it never touches a hosted sign-in's session or tokens. */
export function publicKeychain(k: Keychain): Keychain {
  return { kind: k.kind, get: (n) => k.get(`public-${n}`), set: (n, v) => k.set(`public-${n}`, v), delete: (n) => k.delete(`public-${n}`) };
}

/** The settings `public.pixie` holds in the config. */
export interface PublicPixie { control: string; connector: string; domain: string; ca?: string }

/** The sign-in's settings as a client config, the shape Credentials renews a session from. */
export async function publicClientConfig(p: { control: string; ca?: string }): Promise<ClientConfig> {
  const idp = await serviceIdp(p.control, p.ca);
  const login = idp.login as { scope: string; redirect_port?: number; code_page?: string };
  return {
    mode: "client", control: { url: p.control, org: "" }, executorPins: {}, gateway: { port: 7480, domain: "localhost" }, mcp: { port: 0 }, projects: {},
    idp: { issuer: idp.issuer, clients: idp.clients, login: { scope: login.scope, ...(login.redirect_port ? { redirectPort: login.redirect_port } : {}), ...(login.code_page ? { codePage: login.code_page } : {}) } },
    ...(p.ca ? { ca: p.ca } : {}),
  } as ClientConfig;
}

/** A live session of the public sign-in, renewed from its refresh token. */
export function publicCredentials(cfg: ClientConfig, d: Pick<SignInDeps, "keychain" | "now">): Credentials {
  return new Credentials(cfg, { keychain: publicKeychain(d.keychain), now: d.now });
}

/** Signs in for public addresses, registers the connector, and writes `public.pixie` to the config. */
export async function publicLogin(stateDir: string, o: { control: string; ca?: string; noBrowser?: boolean }, d: SignInDeps): Promise<PublicPixie> {
  const cfg = await publicClientConfig(o);
  const k = publicKeychain(d.keychain);
  const page = new CallbackPage();
  return answering(page, async () => {
    const t = await serviceTokens(cfg, { ...(o.noBrowser ? { noBrowser: true } : {}) }, { ...d, keychain: k }, page);
    if (t.refresh_token) await k.set("control-refresh", t.refresh_token);
    const s = await openServiceSession(cfg, t.access_token);
    await k.set("session", JSON.stringify({ token: s.token, expiresAt: s.expiresAt }));
    const r = await httpJson("POST", new URL("/v1/publicConnector", o.control).toString(), { args: [] }, { token: s.token, ...(o.ca ? { ca: o.ca } : {}) });
    if (r.status !== 200 || typeof r.json?.result?.connectorId !== "string") throw new Error(`pixie.ai refused a connector for public addresses: ${r.json?.error?.message ?? r.status}`);
    const pixie: PublicPixie = { control: o.control, connector: r.json.result.connectorId, domain: r.json.result.domain, ...(o.ca ? { ca: o.ca } : {}) };
    patchConfig(stateDir, (raw) => ({ ...raw, public: { ...(raw.public ?? {}), pixie } }));
    return pixie;
  });
}
