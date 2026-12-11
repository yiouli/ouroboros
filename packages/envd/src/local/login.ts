/**
 * Connecting and signing in to a hosted service (docs/hosted-envd-service, accounts and sign-in). `pixie-env connect`
 * reads the service's document, writes the client config and creates the machine's relay key in the keychain.
 * `pixie-env login` runs one authorization-code flow with PKCE for the service's one client, on a loopback port or
 * with a pasted code; exchanges the access token for a 12-hour session; and, the first time, registers the machine's
 * relay key. The daemon renews the session from the refresh token; when only a person can, calls fail with needsHuman.
 */
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, createServer, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { parse, parseDocument, stringify } from "yaml";
import type { ClientConfig } from "../config.js";
import { IpcError } from "../protocol/ipc.js";
import { fingerprint, generateKeyPair, keyPairFrom, type KeyPair } from "../relay/noise.js";
import type { Keychain } from "./keychain.js";

export const LOGIN = "run: pixie-env login";
const SESSION_MARGIN_MS = 5 * 60_000;

export interface SignInDeps {
  keychain: Keychain;
  now(): number;
  /** Opens the system browser at the authorization URL. */
  openBrowser?(url: string): void | Promise<void>;
  /** Shows the authorization URL to a person with no browser on this machine, and returns the code they paste back. */
  readCode?(url: string): Promise<string>;
  log?(msg: string): void;
}

/** JSON over HTTP(S), trusting `ca` too. */
export function httpJson(method: "GET" | "POST", url: string, body?: unknown, o: { ca?: string; token?: string; form?: boolean } = {}): Promise<{ status: number; json: any }> {
  const u = new URL(url);
  const data = body === undefined ? "" : o.form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
      method, ...(o.ca ? { ca: o.ca } : {}),
      headers: { ...(data ? { "content-type": o.form ? "application/x-www-form-urlencoded" : "application/json", "content-length": Buffer.byteLength(data) } : {}),
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), accept: "application/json" },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { let json: unknown = null; try { json = JSON.parse(Buffer.concat(chunks).toString() || "null"); } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, json }); });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** The machine's relay key, created on first use. */
export async function relayKey(k: Keychain, create = false): Promise<KeyPair | null> {
  const have = await k.get("relay-key");
  if (have) return keyPairFrom(Buffer.from(have, "base64"));
  if (!create) return null;
  const kp = generateKeyPair();
  await k.set("relay-key", Buffer.from(kp.privateKey).toString("base64"));
  return kp;
}

export interface Tokens { access_token: string; refresh_token?: string }

/**
 * `pixie-env connect <address>`: points this machine at a hosted control plane. The address serves a document that
 * says where and as which client to sign in (docs/hosted-envd-service/config-reference.md); envd holds no service's
 * address of its own. Writes the `hosted` block into the machine's config, keeping every other key and comment, so
 * connecting never moves a local project, and creates the machine's relay key. It pins no executor key: the
 * service's are pinned the first time the control plane reports them, and connecting again starts the pins over.
 */
export async function connectService(stateDir: string, o: { control: string; ca?: string }, d: SignInDeps): Promise<{ machineKey: string; config: string }> {
  const idp = await serviceIdp(o.control, o.ca);
  const path = join(stateDir, "config.yaml");
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { /* first connect */ }
  const doc = parseDocument(text);
  // A file in the older `mode: client` shape turns into the new one: its client keys move into the block.
  if (doc.get("mode") === "client") for (const k of [...CLIENT_KEYS, "projects"]) doc.delete(k);
  doc.set("hosted", doc.createNode({ control: { url: o.control }, idp, ...(o.ca ? { ca: o.ca } : {}) }));
  writeFileSync(path, doc.toString(), { mode: 0o600 });
  const kp = await relayKey(d.keychain, true);
  return { machineKey: fingerprint(kp!.publicKey), config: path };
}

/** The top-level keys of a `mode: client` file that a `hosted` block holds. */
const CLIENT_KEYS = ["mode", "control", "idp", "executor_pins", "machine_id", "ca"];

/**
 * `pixie-env disconnect`: removes the hosted block, and every other key and comment stays. Returns the service's
 * address, or null when the machine wasn't connected.
 */
export function disconnectService(stateDir: string): string | null {
  const path = join(stateDir, "config.yaml");
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  const doc = parseDocument(text);
  const old = doc.get("mode") === "client";
  const url = (old ? doc.getIn(["control", "url"]) : doc.getIn(["hosted", "control", "url"])) as string | undefined;
  if (!url) return null;
  if (old) for (const k of [...CLIENT_KEYS, "projects"]) doc.delete(k);
  else doc.delete("hosted");
  writeFileSync(path, doc.toString(), { mode: 0o600 });
  return url;
}

/**
 * Sets keys of the hosted service's settings in the machine's config, keeping every other key and comment: inside the
 * `hosted` block, or at the top of a file in the older `mode: client` shape. `path` is below the block.
 */
export function setHosted(configPath: string, path: string[], value: unknown): void {
  const doc = parseDocument(readFileSync(configPath, "utf8"));
  const at = doc.get("mode") === "client" ? path : ["hosted", ...path];
  doc.setIn(at, doc.createNode(value));
  writeFileSync(configPath, doc.toString(), { mode: 0o600 });
}

/** The config file without the key at this path of the hosted block, as setHosted finds it. */
export function deleteHosted(configPath: string, path: string[]): void {
  const doc = parseDocument(readFileSync(configPath, "utf8"));
  doc.deleteIn(doc.get("mode") === "client" ? path : ["hosted", ...path]);
  writeFileSync(configPath, doc.toString(), { mode: 0o600 });
}

/** How to sign in to a hosted service, from its document, in the config file's form. */
export async function serviceIdp(control: string, ca?: string): Promise<{ issuer: string; clients: { control: string }; login: Record<string, unknown> }> {
  const r = await httpJson("GET", new URL("/.well-known/pixie-env.json", control).toString(), undefined, ca ? { ca } : {});
  if (r.status !== 200 || !r.json || typeof r.json !== "object") throw new Error(`${control} serves no hosted envd service (${r.status}): check the address`);
  const doc = r.json as Record<string, unknown>;
  for (const k of ["issuer", "client_id"]) if (typeof doc[k] !== "string" || !doc[k]) throw new Error(`the service document at ${control} has no ${k}`);
  if (typeof doc.redirect_port !== "number" && typeof doc.code_page !== "string") throw new Error(`the service document at ${control} names no way to sign in: it needs redirect_port or code_page`);
  return { issuer: doc.issuer as string, clients: { control: doc.client_id as string },
    login: { scope: typeof doc.scope === "string" ? doc.scope : "openid email", ...(typeof doc.redirect_port === "number" ? { redirect_port: doc.redirect_port } : {}),
      ...(typeof doc.code_page === "string" ? { code_page: doc.code_page } : {}) } };
}

const discovery = async (issuer: string) => {
  const r = await httpJson("GET", `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
  if (r.status !== 200 || r.json?.issuer !== issuer) throw new Error(`the identity provider at ${issuer} has no matching discovery document`);
  return r.json as { authorization_endpoint: string; token_endpoint: string };
};

/** Why the identity provider refused: its status and its own words, OAuth's (`error`) or Supabase's (`error_code`, `msg`). */
const refusal = (r: { status: number; json: any }): string => {
  const words = [r.json?.error ?? r.json?.error_code, r.json?.error_description ?? r.json?.msg].filter((w) => typeof w === "string" && w);
  return words.length ? `${r.status} ${words.join(": ")}` : String(r.status);
};

/** A token grant's answer; one without `need` is refused. A refresh asks for nothing here: it keeps the rotated token first. */
const tokenCall = async (endpoint: string, form: Record<string, string>, need: "access_token" | null = "access_token"): Promise<Tokens> => {
  const r = await httpJson("POST", endpoint, form, { form: true });
  if (r.status !== 200 || !r.json || typeof r.json !== "object") throw new IpcError("unauthorized", `the identity provider refused the ${form.grant_type} grant: ${refusal(r)}`, LOGIN);
  if (need && !r.json[need]) throw new IpcError("unauthorized", `the identity provider's answer to the ${form.grant_type} grant has no ${need}`, LOGIN);
  return r.json as Tokens;
};

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url"), state: randomBytes(16).toString("base64url") };
};

/**
 * The page a browser's sign-in ends on. The loopback callback holds the browser's request until the whole sign-in
 * is over, so the page says what the terminal says: signed in once the session is open, or why not (#586).
 */
export class CallbackPage {
  private res: ServerResponse | null = null;
  private outcome: { err?: unknown } | null = null;
  /** The browser's request, answered when the outcome is known. */
  hold(res: ServerResponse): void { this.res = res; this.send(); }
  /** The sign-in's outcome: no error is signed in. The first outcome stands. */
  answer(err?: unknown): void { this.outcome ??= { err }; this.send(); }
  private send(): void {
    const res = this.res, o = this.outcome;
    if (!res || !o || res.writableEnded) return;
    const text = o.err === undefined ? "Signed in to pixie-env. You can close this tab."
      : `pixie-env could not sign in: ${o.err instanceof Error ? o.err.message : String(o.err)}. See the terminal for what to do.`;
    // The server stopped listening when the code came: the browser's connection must not outlive the page and catch
    // the next sign-in's callback on the same port.
    res.writeHead(o.err === undefined ? 200 : 403, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
  }
}

/** The work of a sign-in, with its browser page answered by how it ended. */
export async function answering<T>(page: CallbackPage, work: () => Promise<T>): Promise<T> {
  try {
    const r = await work();
    page.answer();
    return r;
  } catch (err) {
    page.answer(err);
    throw err;
  }
}

/** Opens the browser without waiting on it: the page it ends on is held until the sign-in is over. */
const openWithout = (d: SignInDeps, url: string, fail: (e: Error) => void) => {
  d.log?.(`opening ${url}`);
  Promise.resolve().then(() => d.openBrowser!(url)).catch((e: unknown) => fail(e instanceof Error ? e : new Error(String(e))));
};

/**
 * One authorization for the one client of a service the machine connected to: authorization code with PKCE, to the
 * service's loopback port when this machine has a browser, or to its code page, which shows the code for a person to
 * paste here. One sign-in yields the access token, the ID token and the refresh token.
 */
export async function serviceTokens(cfg: ClientConfig, o: { noBrowser?: boolean }, d: SignInDeps, page: CallbackPage): Promise<Tokens> {
  const l = cfg.idp.login;
  const client = cfg.idp.clients.control;
  const disc = await discovery(cfg.idp.issuer);
  const p = pkce();
  const authUrl = (redirect: string) => `${disc.authorization_endpoint}?${new URLSearchParams({
    response_type: "code", client_id: client, redirect_uri: redirect, scope: l.scope, state: p.state, code_challenge: p.challenge, code_challenge_method: "S256" })}`;
  const exchange = (code: string, redirect: string) =>
    tokenCall(disc.token_endpoint, { grant_type: "authorization_code", client_id: client, code, code_verifier: p.verifier, redirect_uri: redirect });
  if (!o.noBrowser && d.openBrowser && l.redirectPort) {
    const redirect = `http://127.0.0.1:${l.redirectPort}/callback`;
    let done!: (code: string) => void, fail!: (e: Error) => void;
    const code = new Promise<string>((res, rej) => { done = res; fail = rej; });
    const server = createServer((req, res) => {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      if (q.get("error")) { res.end("sign-in failed; see the terminal"); fail(new Error(`the sign-in answered ${q.get("error")}`)); }
      else if (q.get("state") === p.state && q.get("code")) { page.hold(res); done(q.get("code")!); }
      else res.writeHead(400).end("unexpected sign-in callback");
    });
    await new Promise<void>((res, rej) => { server.once("error", (e) => rej(new Error(`can't listen on 127.0.0.1:${l.redirectPort} for the sign-in (${e.message}); run pixie-env login --no-browser`))); server.listen(l.redirectPort, "127.0.0.1", res); });
    try {
      openWithout(d, authUrl(redirect), fail);
      return await exchange(await Promise.race([code, new Promise<string>((_, rej) => setTimeout(() => rej(new Error("sign-in timed out")), 5 * 60_000).unref())]), redirect);
    } finally {
      server.close();
    }
  }
  if (!l.codePage) throw new Error("this service has no page to show a sign-in code on, and this machine has no browser to sign in with");
  if (!d.readCode) throw new Error("no browser on this machine, and nobody to paste the sign-in code: run pixie-env login --no-browser in a terminal");
  return exchange((await d.readCode(authUrl(l.codePage))).trim(), l.codePage);
}

/** RLY-3: `pixie-env login [--no-browser]`. Returns the machine id, registering the relay key the first time. */
export async function login(stateDir: string, cfg: ClientConfig, o: { noBrowser?: boolean }, d: SignInDeps): Promise<{ machineId: string; email?: string }> {
  // A browser's page is answered only once the session is open, or with why it isn't (#586).
  const page = new CallbackPage();
  return answering(page, () => signIn(stateDir, cfg, o, d, page));
}

/** The sign-in itself: one authorization, a session opened with its access token, and the machine registered the first time. */
async function signIn(stateDir: string, cfg: ClientConfig, o: { noBrowser?: boolean }, d: SignInDeps, page: CallbackPage): Promise<{ machineId: string; email?: string }> {
  const k = d.keychain;
  const t = await serviceTokens(cfg, o, d, page);
  if (t.refresh_token) await k.set("control-refresh", t.refresh_token);
  let machineId = cfg.machineId;
  let s = await openServiceSession(cfg, t.access_token, machineId);
  // The control plane doesn't know the machine this one kept (its account was deleted, say): it registers again.
  if (!machineId || s.machineUnknown) {
    const kp = await relayKey(k);
    if (!kp) throw new Error("this machine has no relay key: run pixie-env connect first");
    const r = await httpJson("POST", new URL("/v1/admin", cfg.control.url).toString(), { args: [{ op: "machineRegister", relayKey: fingerprint(kp.publicKey) }] }, { token: s.token, ...(cfg.ca ? { ca: cfg.ca } : {}) });
    if (r.status !== 200) throw new Error(`registering this machine failed: ${r.json?.error?.message ?? r.status}`);
    machineId = String(r.json.result.machineId);
    s = await openServiceSession(cfg, t.access_token, machineId);
  }
  // The service answers with the user's organization, which the config didn't hold until now.
  const path = join(stateDir, "config.yaml");
  setHosted(path, ["control", "org"], s.org);
  setHosted(path, ["machine_id"], machineId);
  // HES-R28: the account's email, shown at login and in status. Only shown, and the token came straight from the
  // identity provider's token endpoint, so its signature isn't checked here; the control plane checks it.
  const email = decodeJwt(t.access_token).email;
  if (typeof email === "string") setHosted(path, ["control", "email"], email);
  else deleteHosted(path, ["control", "email"]);
  await k.set("session", JSON.stringify({ token: s.token, expiresAt: s.expiresAt }));
  return { machineId, ...(typeof email === "string" ? { email } : {}) };
}

/** The file's config with these keys changed. */
export function patchConfig(stateDir: string, patch: (raw: Record<string, any>) => Record<string, unknown>): void {
  const path = join(stateDir, "config.yaml");
  writeFileSync(path, stringify(patch((parse(readFileSync(path, "utf8")) ?? {}) as Record<string, any>)), { mode: 0o600 });
}

export async function openServiceSession(cfg: ClientConfig, accessToken: string, machineId?: string): Promise<{ token: string; expiresAt: number; org: string; machineUnknown?: boolean }> {
  const r = await httpJson("POST", new URL("/v1/session", cfg.control.url).toString(), { accessToken, ...(machineId ? { machineId } : {}) }, cfg.ca ? { ca: cfg.ca } : {});
  if (r.status !== 200 || !r.json?.token) throw new IpcError("unauthorized", `the service refused the sign-in: ${r.json?.error?.message ?? r.status}`, LOGIN);
  return { token: r.json.token, expiresAt: r.json.expiresAt, org: typeof r.json.org === "string" ? r.json.org : cfg.control.org, ...(r.json.machineUnknown ? { machineUnknown: true } : {}) };
}

export async function logout(k: Keychain, stateDir: string): Promise<void> {
  for (const n of ["session", "control-refresh"]) await k.delete(n);
  const path = join(stateDir, "config.yaml");
  if (existsSync(path)) deleteHosted(path, ["control", "email"]);
}

/** The daemon's view of the member's sign-in: a live session, renewed with the refresh token. */
export class Credentials {
  constructor(private readonly cfg: ClientConfig, private readonly d: SignInDeps) {}

  /**
   * One refresh, which spends the stored refresh token. The rotated one is kept before anything else is checked: an
   * answer that lacks the token a caller wants still spent the old one, and Supabase refuses a spent token for good
   * (GH-606).
   */
  private async refresh(client: string, name: "control-refresh"): Promise<Tokens> {
    const rt = await this.d.keychain.get(name);
    if (!rt) throw new IpcError("unauthorized", "this machine isn't signed in", LOGIN);
    const t = await tokenCall((await discovery(this.cfg.idp.issuer)).token_endpoint, { grant_type: "refresh_token", client_id: client, refresh_token: rt }, null)
      .catch((e: Error) => { throw new IpcError("unauthorized", `renewing the sign-in failed: ${e.message}`, LOGIN); });
    if (t.refresh_token) await this.d.keychain.set(name, t.refresh_token);
    if (!t.access_token) throw new IpcError("unauthorized", "renewing the sign-in failed: the identity provider's answer has no access_token", LOGIN);
    return t;
  }

  /** The one refresh under way for a service's single client, which every caller that needs fresh tokens shares. */
  private renewing: Promise<Tokens> | null = null;

  /** A service's sign-in has one refresh token, and each use spends it for the next: one refresh at a time. */
  private renewService(): Promise<Tokens> {
    this.renewing ??= this.refresh(this.cfg.idp.clients.control, "control-refresh").finally(() => { this.renewing = null; });
    return this.renewing;
  }

  /** The I12 session token, re-opened from a renewed control token when it is near its end. */
  async session(): Promise<string> {
    const raw = await this.d.keychain.get("session");
    const s = raw ? (JSON.parse(raw) as { token: string; expiresAt: number }) : null;
    if (s && s.expiresAt - this.d.now() > SESSION_MARGIN_MS) return s.token;
    const opened = await openServiceSession(this.cfg, (await this.renewService()).access_token, this.cfg.machineId);
    await this.d.keychain.set("session", JSON.stringify({ token: opened.token, expiresAt: opened.expiresAt }));
    return opened.token;
  }

}
