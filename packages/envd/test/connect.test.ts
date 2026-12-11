/**
 * Connecting to a hosted control plane by its address (docs/hosted-envd-service, accounts and sign-in):
 * `pixie-env connect <address>` reads the service's sign-in settings, `pixie-env login` signs in with one OAuth 2.0
 * authorization for one client, on a loopback port or with a pasted code, and the daemon renews everything from one
 * refresh token. The executor's key is pinned the first time the control plane reports it.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { PassThrough } from "node:stream";
import { accountLine, runCli } from "../src/cli.js";
import { parseClientConfig, parseConfig } from "../src/config.js";
import { fileKeychain, osKeychain } from "../src/local/keychain.js";
import { connectService, Credentials, login, relayKey } from "../src/local/login.js";
import { publicKeychain, publicLogin } from "../src/local/public-login.js";
import { ExecutorPins } from "../src/local/pins.js";
import { fingerprint } from "../src/relay/noise.js";
import { fakeIdp } from "./fake-idp.js";

const state = () => mkdtempSync(join(tmpdir(), "pixie-connect-"));
/** A free loopback port, for the sign-in's redirect. */
const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); }); });

describe("connecting to a hosted control plane and signing in with an account", async () => {
  const idp = await fakeIdp({ accessTokens: true, rotateRefresh: true });
  const port = await freePort();
  const sessions: Record<string, unknown>[] = [];
  let doc: Record<string, unknown> | null = null;
  /** When set, the control plane refuses every session with this message. */
  let refusal: string | null = null;
  /** A control plane that serves the service document, opens sessions from access tokens and registers machines. */
  const control: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any>) : {};
      if (req.url === "/.well-known/pixie-env.json") return doc ? json(200, doc) : json(404, { error: { code: "not_found", message: "no such route" } });
      if (req.url === "/v1/session") {
        sessions.push(body);
        if (refusal) return json(403, { error: { code: "forbidden", message: refusal } });
        const claims = typeof body.accessToken === "string" ? decodeJwt(body.accessToken) : null;
        if (!claims || claims.aud !== "authenticated" || claims.client_id !== "envd-client") return json(401, { error: { code: "unauthorized", message: "not this service's envd token" } });
        return json(200, { token: `pxs_${sessions.length}`, expiresAt: Date.now() + 12 * 3_600_000, org: `u-${claims.sub}` });
      }
      if (req.url === "/v1/admin") return json(200, { result: { machineId: "mch_1" } });
      if (req.url === "/v1/publicConnector") return req.headers.authorization?.startsWith("Bearer pxs_") ? json(200, { result: { connectorId: "pc-1a2b3c4d", domain: "pc-1a2b3c4d.public.example.dev" } }) : json(401, {});
      json(404, {});
    });
  });
  await new Promise<void>((r) => control.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const document = (over: Record<string, unknown> = {}) => ({ issuer: idp.issuer, client_id: "envd-client", scope: "openid email", redirect_port: port, code_page: `${url}/cli/code`,
    ...over });
  afterAll(async () => { await idp.close(); await new Promise((r) => control.close(r)); });
  /** A browser: follows the authorization request's redirects to wherever the sign-in ends. */
  const browser = async (start: string) => { await fetch(start); };
  const cfgOf = (dir: string) => parseClientConfig(readFileSync(join(dir, "config.yaml"), "utf8"));

  it("connect writes the client config from the service document and creates the machine's relay key", async () => {
    doc = document();
    const dir = state();
    const keychain = fileKeychain(join(dir, "keychain"));
    const r = await connectService(dir, { control: url }, { keychain, now: Date.now });
    expect(r.config).toBe(join(dir, "config.yaml"));
    expect(parse(readFileSync(r.config, "utf8"))).toMatchObject({
      hosted: { control: { url }, idp: { issuer: idp.issuer, clients: { control: "envd-client" },
        login: { scope: "openid email", redirect_port: port, code_page: `${url}/cli/code` } } },
    });
    expect(parse(readFileSync(r.config, "utf8")).mode).toBeUndefined();
    // No executor key is pinned until the control plane reports one.
    expect(parse(readFileSync(r.config, "utf8")).hosted.executor_pins).toBeUndefined();
    // No organization yet: the first login fills it in. The config parses all the same.
    const cfg = cfgOf(dir);
    expect(cfg.control.org).toBe("");
    expect(cfg.executorPins).toEqual({});
    expect(cfg.idp.login).toEqual({ scope: "openid email", redirectPort: port, codePage: `${url}/cli/code` });
    expect(await relayKey(keychain)).not.toBeNull();
    expect(statMode(r.config)).toBe(0o600);
  });


  it("HES-R25: connect on a config with two local projects keeps both, and every comment, and adds the hosted block; login and pins write inside it; disconnect removes it", async () => {
    doc = document();
    const dir = state();
    const local = "# this machine's own projects\nprojects:\n  shop: # the web shop\n    repo: /src/shop\n  admin:\n    repo: /src/admin\n    runtimes: { allowed: [local-compose, ec2] }\ngateway: { port: 7490 }\n";
    writeFileSync(join(dir, "config.yaml"), local, { mode: 0o600 });
    const keychain = fileKeychain(join(dir, "keychain"));
    await connectService(dir, { control: url }, { keychain, now: Date.now });
    const text = readFileSync(join(dir, "config.yaml"), "utf8");
    expect(text).toContain("# this machine's own projects");
    expect(text).toContain("# the web shop");
    const raw = parse(text);
    expect(raw.projects).toEqual({ shop: { repo: "/src/shop" }, admin: { repo: "/src/admin", runtimes: { allowed: ["local-compose", "ec2"] } } });
    expect(raw.gateway).toEqual({ port: 7490 });
    expect(raw.mode).toBeUndefined();
    expect(raw.hosted).toMatchObject({ control: { url }, idp: { clients: { control: "envd-client" } } });
    const cfg = parseConfig(text, dir);
    expect(Object.keys(cfg.projects).sort()).toEqual(["admin", "shop"]);
    expect(cfg.hosted).toMatchObject({ control: { url, org: "" }, executorPins: {} });

    // Signing in writes the organization and the machine id inside the block; a pin goes there too.
    await login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: browser });
    const A = `SHA256:${"a".repeat(43)}`;
    await new ExecutorPins(join(dir, "config.yaml")).saw("ex-00000001", A);
    const signedIn = parse(readFileSync(join(dir, "config.yaml"), "utf8"));
    expect(signedIn.hosted).toMatchObject({ control: { url, org: "u-sub-alice" }, machine_id: "mch_1", executor_pins: { "ex-00000001": A } });
    expect(signedIn.machine_id).toBeUndefined();
    expect(Object.keys(signedIn.projects).sort()).toEqual(["admin", "shop"]);
    expect(readFileSync(join(dir, "config.yaml"), "utf8")).toContain("# the web shop");

    // disconnect removes the block and nothing else; the CLI says so.
    const saved = { home: process.env.PIXIE_ENV_HOME, kc: process.env.PIXIE_ENV_KEYCHAIN };
    process.env.PIXIE_ENV_HOME = dir;
    process.env.PIXIE_ENV_KEYCHAIN = "file";
    try {
      const out: string[] = [], err: string[] = [];
      expect(await runCli(["disconnect"], { out: (x) => out.push(x), err: (x) => err.push(x) }), err.join("\n")).toBe(0);
      expect(out.join("\n")).toMatch(/disconnected from http:\/\/127\.0\.0\.1:\d+/);
    } finally {
      if (saved.home === undefined) delete process.env.PIXIE_ENV_HOME; else process.env.PIXIE_ENV_HOME = saved.home;
      if (saved.kc === undefined) delete process.env.PIXIE_ENV_KEYCHAIN; else process.env.PIXIE_ENV_KEYCHAIN = saved.kc;
    }
    const after = readFileSync(join(dir, "config.yaml"), "utf8");
    expect(parse(after).hosted).toBeUndefined();
    expect(parse(after).projects).toEqual(raw.projects);
    expect(after).toContain("# the web shop");
    expect(parseConfig(after, dir).hosted).toBeUndefined();
  });

  it("public login signs a self-hosted machine in for public addresses alone: a connector in public.pixie, its own keychain names, the mode kept (design §9.5)", async () => {
    doc = document();
    const dir = state();
    writeFileSync(join(dir, "config.yaml"), "projects:\n  shop: { repo: /src/shop }\n", { mode: 0o600 });
    const keychain = fileKeychain(join(dir, "keychain"));
    const pixie = await publicLogin(dir, { control: url }, { keychain, now: Date.now, openBrowser: browser });
    expect(pixie).toEqual({ control: url, connector: "pc-1a2b3c4d", domain: "pc-1a2b3c4d.public.example.dev" });
    const raw = parse(readFileSync(join(dir, "config.yaml"), "utf8"));
    expect(raw).toEqual({ projects: { shop: { repo: "/src/shop" } }, public: { pixie } });
    expect(await publicKeychain(keychain).get("session")).toMatch(/pxs_/);
    expect(await keychain.get("session")).toBeNull();
  });
  it("RLY-3: on Linux with libsecret, connect keeps the relay key in the OS keychain through secret-tool; the 0600 files only when there is none", async () => {
    doc = document();
    const box = state();
    mkdirSync(join(box, "bin"));
    writeFileSync(join(box, "bin", "secret-tool"), `#!/bin/sh
echo "$*" >> "${box}/calls"
cmd=$1; shift
acct=""; while [ $# -gt 0 ]; do [ "$1" = account ] && acct=$2; shift; done
case $cmd in
  store) cat > "${box}/secret-$acct" ;;
  lookup) [ -f "${box}/secret-$acct" ] && cat "${box}/secret-$acct" || exit 1 ;;
  clear) rm -f "${box}/secret-$acct" ;;
esac
`, { mode: 0o755 });
    const saved = { PATH: process.env.PATH, DBUS: process.env.DBUS_SESSION_BUS_ADDRESS, KC: process.env.PIXIE_ENV_KEYCHAIN };
    const restore = () => {
      process.env.PATH = saved.PATH;
      if (saved.DBUS === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved.DBUS;
      if (saved.KC === undefined) delete process.env.PIXIE_ENV_KEYCHAIN; else process.env.PIXIE_ENV_KEYCHAIN = saved.KC;
    };
    try {
      delete process.env.PIXIE_ENV_KEYCHAIN;
      process.env.PATH = `${join(box, "bin")}:${saved.PATH}`;
      process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
      const dir = state();
      const keychain = osKeychain(dir);
      expect(keychain.kind).toBe("libsecret");
      const r = await connectService(dir, { control: url }, { keychain, now: Date.now });
      expect(readFileSync(join(box, "calls"), "utf8")).toMatch(/^store --label pixie-env relay-key service pixie-env account relay-key$/m);
      expect(existsSync(join(dir, "keychain"))).toBe(false);
      expect(fingerprint((await relayKey(osKeychain(dir)))!.publicKey)).toBe(r.machineKey);
      // No session bus, no secret-tool, or the override: the 0600 file store.
      delete process.env.DBUS_SESSION_BUS_ADDRESS;
      expect(osKeychain(dir).kind).toBe("file");
      process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
      process.env.PIXIE_ENV_KEYCHAIN = "file";
      expect(osKeychain(dir).kind).toBe("file");
      delete process.env.PIXIE_ENV_KEYCHAIN;
      process.env.PATH = "/nonexistent";
      expect(osKeychain(dir).kind).toBe("file");
    } finally {
      restore();
    }
  });

  it("connect fails, and writes nothing, for an address with no service document or one that names no way to sign in", async () => {
    const dir = state();
    const d = { keychain: fileKeychain(join(dir, "keychain")), now: Date.now };
    doc = null;
    await expect(connectService(dir, { control: url }, d)).rejects.toThrow(/serves no hosted envd service/);
    doc = document({ redirect_port: undefined, code_page: undefined });
    await expect(connectService(dir, { control: url }, d)).rejects.toThrow(/redirect_port or code_page/);
    doc = document({ issuer: undefined });
    await expect(connectService(dir, { control: url }, d)).rejects.toThrow(/issuer/);
    expect(() => readFileSync(join(dir, "config.yaml"))).toThrow();
  });

  it("login runs one authorization for the one client on the loopback port, and opens the session with the access token", async () => {
    doc = document();
    const dir = state();
    const keychain = fileKeychain(join(dir, "keychain"));
    await connectService(dir, { control: url }, { keychain, now: Date.now });
    const before = idp.authorizations.length;
    sessions.length = 0;
    expect(await login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: browser })).toEqual({ machineId: "mch_1", email: "alice@acme.test" });
    const asked = idp.authorizations.slice(before);
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(asked[0]!)).toMatchObject({ client_id: "envd-client", response_type: "code", scope: "openid email", redirect_uri: `http://127.0.0.1:${port}/callback`, code_challenge_method: "S256" });
    expect(asked[0]!.has("prompt")).toBe(false);
    // The control plane gets the access token and never the ID token; the session names the machine once it is registered.
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => typeof s.accessToken === "string" && s.idToken === undefined && s.org === undefined)).toBe(true);
    expect(sessions[1]).toMatchObject({ machineId: "mch_1" });
    expect(JSON.parse((await keychain.get("session"))!)).toMatchObject({ token: "pxs_2" });
    expect(await keychain.get("control-refresh")).toMatch(/^rt_/);
    // The organization the service answered with is in the config, with the machine's id.
    expect(cfgOf(dir)).toMatchObject({ control: { url, org: "u-sub-alice" }, machineId: "mch_1" });
    // HES-R28: and the account's email, from the access token, so the person can tell which account this is.
    expect(cfgOf(dir).control.email).toBe("alice@acme.test");
  });

  it("login's browser page says signed in only once the service opened the session, and shows the refusal when it doesn't (#586)", async () => {
    doc = document();
    const dir = state();
    const keychain = fileKeychain(join(dir, "keychain"));
    await connectService(dir, { control: url }, { keychain, now: Date.now });
    /** A browser that keeps the page the sign-in ends on. */
    const pages: Promise<string>[] = [];
    const reading = (start: string) => { pages.push(fetch(start).then((r) => r.text())); };
    expect(await login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: reading })).toEqual({ machineId: "mch_1", email: "alice@acme.test" });
    expect(await pages[0]).toBe("Signed in to pixie-env. You can close this tab.");

    refusal = "this account is being deleted; sign up again to use the service";
    try {
      await expect(login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: reading })).rejects.toThrow(/the service refused the sign-in: this account is being deleted/);
      const page = await pages[1];
      expect(page).not.toContain("Signed in");
      expect(page).toContain("the service refused the sign-in: this account is being deleted; sign up again to use the service");
    } finally {
      refusal = null;
    }
  });

  it("login with no browser sends the user to the code page and takes the code they paste", async () => {
    doc = document();
    const dir = state();
    const keychain = fileKeychain(join(dir, "keychain"));
    await connectService(dir, { control: url }, { keychain, now: Date.now });
    const before = idp.authorizations.length;
    const shown: string[] = [];
    // The user opens the address on another device; the sign-in ends on the code page, whose address holds the code.
    const readCode = async (authorizeUrl: string) => {
      shown.push(authorizeUrl);
      const r = await fetch(authorizeUrl, { redirect: "manual" });
      const page = new URL(r.headers.get("location")!);
      expect(`${page.origin}${page.pathname}`).toBe(`${url}/cli/code`);
      return page.searchParams.get("code")!;
    };
    expect(await login(dir, cfgOf(dir), { noBrowser: true }, { keychain, now: Date.now, readCode })).toEqual({ machineId: "mch_1", email: "alice@acme.test" });
    expect(shown).toHaveLength(1);
    expect(Object.fromEntries(idp.authorizations[before]!)).toMatchObject({ redirect_uri: `${url}/cli/code`, client_id: "envd-client" });
    expect(cfgOf(dir).control.org).toBe("u-sub-alice");
    // With no browser and nobody to paste a code, login says what it needs.
    await expect(login(dir, cfgOf(dir), { noBrowser: true }, { keychain, now: Date.now })).rejects.toThrow(/paste/);
  });

  it("the commands: connect needs an address, writes the config and says what comes next; login --no-browser takes the pasted code", async () => {
    doc = document();
    const dir = state();
    const saved = { home: process.env.PIXIE_ENV_HOME, kc: process.env.PIXIE_ENV_KEYCHAIN };
    process.env.PIXIE_ENV_HOME = dir;
    process.env.PIXIE_ENV_KEYCHAIN = "file";
    try {
      const out: string[] = [], err: string[] = [];
      expect(await runCli(["connect"], { out: (x) => out.push(x), err: (x) => err.push(x) })).toBe(2);
      expect(err.join("\n")).toContain("connect needs the service's address");
      expect(await runCli(["connect", url], { out: (x) => out.push(x), err: (x) => err.push(x) })).toBe(0);
      expect(out.join("\n")).toMatch(/connected to http:\/\/127\.0\.0\.1:\d+: wrote .*config\.yaml; .* Next: pixie-env login/);
      expect(cfgOf(dir).idp.login.scope).toBe("openid email");

      // The person opens the printed link elsewhere and pastes the code its last page shows.
      const stdin = new PassThrough();
      const shown: string[] = [];
      const signedIn = runCli(["login", "--no-browser"], { out: (x) => out.push(x), err: (x) => { shown.push(x); }, stdin });
      await expect.poll(() => shown.find((x) => x.includes("paste the code"))).toBeTruthy();
      const link = /https?:\/\/\S+/.exec(shown.find((x) => x.includes("paste the code"))!)![0];
      const page = new URL((await fetch(link, { redirect: "manual" })).headers.get("location")!);
      stdin.write(`${page.searchParams.get("code")}\n`);
      expect(await signedIn).toBe(0);
      expect(out.at(-1)).toBe("signed in to u-sub-alice as alice@acme.test (machine mch_1)");
      // HES-R28: status ends with the account, until the machine signs out.
      expect(accountLine(dir)).toBe("  account: alice@acme.test (u-sub-alice)");
      expect(await runCli(["logout"], { out: (x) => out.push(x), err: (x) => err.push(x) })).toBe(0);
      expect(accountLine(dir)).toBeUndefined();
      expect(cfgOf(dir).control.email).toBeUndefined();
    } finally {
      if (saved.home === undefined) delete process.env.PIXIE_ENV_HOME; else process.env.PIXIE_ENV_HOME = saved.home;
      if (saved.kc === undefined) delete process.env.PIXIE_ENV_KEYCHAIN; else process.env.PIXIE_ENV_KEYCHAIN = saved.kc;
    }
  });

  it("the daemon renews the session and the executor's token from one refresh token, one refresh at a time, across rotations", async () => {
    doc = document();
    const dir = state();
    const keychain = fileKeychain(join(dir, "keychain"));
    await connectService(dir, { control: url }, { keychain, now: Date.now });
    await login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: browser });
    let now = Date.now();
    const creds = new Credentials(cfgOf(dir), { keychain, now: () => now });
    const refreshes = () => idp.tokenRequests.filter((f) => f.get("grant_type") === "refresh_token").length;
    const start = refreshes();
    // Nothing is near its end: no refresh.
    const first = await creds.session();
    expect(refreshes()).toBe(start);

    // A day later the session has ended. Asked for twice at once, it renews once: a rotated token can be spent once.
    now += 24 * 3_600_000;
    const [s1, again] = await Promise.all([creds.session(), creds.session()]);
    expect(refreshes()).toBe(start + 1);
    expect(s1).not.toBe(first);
    expect(again).not.toBe(first);
    const afterFirst = await keychain.get("control-refresh");

    // Another day: the second renewal uses the token the first one left, and leaves the next.
    now += 24 * 3_600_000;
    const s2 = await creds.session();
    expect(s2).not.toBe(s1);
    expect(refreshes()).toBe(start + 2);
    expect(await keychain.get("control-refresh")).not.toBe(afterFirst);
  });

  it("GH-606: renews from a refresh answer with no ID token, as Supabase's is, and keeps the rotated refresh token", async () => {
    const supa = await fakeIdp({ accessTokens: true, rotateRefresh: true, refreshIdToken: false });
    try {
      doc = document({ issuer: supa.issuer });
      const dir = state();
      const keychain = fileKeychain(join(dir, "keychain"));
      await connectService(dir, { control: url }, { keychain, now: Date.now });
      await login(dir, cfgOf(dir), {}, { keychain, now: Date.now, openBrowser: browser });
      let now = Date.now();
      const creds = new Credentials(cfgOf(dir), { keychain, now: () => now });
      const first = await creds.session();
      const signedIn = await keychain.get("control-refresh");

      // The session ends 12 hours after the sign-in: the renewal opens a new one with the refreshed access token.
      now += 13 * 3_600_000;
      const s1 = await creds.session();
      expect(s1).not.toBe(first);
      const rotated = await keychain.get("control-refresh");
      expect(rotated).not.toBe(signedIn);

      // And the next day's renewal spends the rotated token, not the one the first renewal already spent.
      now += 13 * 3_600_000;
      expect(await creds.session()).not.toBe(s1);
      expect(await keychain.get("control-refresh")).not.toBe(rotated);
    } finally {
      await supa.close();
    }
  });
});

describe("the executor's key, pinned the first time the control plane reports it", () => {
  const A = `SHA256:${"a".repeat(43)}`, B = `SHA256:${"b".repeat(43)}`;
  const config = (dir: string) => {
    const path = join(dir, "config.yaml");
    writeFileSync(path, `mode: client\ncontrol: { url: "https://c.test", org: u-1 }\nidp: { issuer: "https://i.test", clients: { control: c }, login: { redirect_port: 7482 } }\n`);
    return path;
  };

  it("pins a new executor's key and writes it to the config, then refuses another key for that executor", async () => {
    const dir = state();
    const path = config(dir);
    const pins = new ExecutorPins(path);
    expect(pins.pinned()).toEqual([]);
    await pins.saw("ex-00000001", A);
    expect(pins.pinned()).toEqual([A]);
    expect(parseClientConfig(readFileSync(path, "utf8")).executorPins).toEqual({ "ex-00000001": A });
    // The same key again is fine; a different one for the same executor is not, whoever reports it.
    await pins.saw("ex-00000001", A);
    await expect(pins.saw("ex-00000001", B)).rejects.toThrow(/key changed.*pixie-env connect/s);
    expect(new ExecutorPins(path).pinned()).toEqual([A]);
    // Another executor gets a pin of its own.
    await pins.saw("ex-00000002", B);
    expect(new ExecutorPins(path).pinned().sort()).toEqual([A, B]);
  });


});

function statMode(path: string): number {
  return statSync(path).mode & 0o777;
}
