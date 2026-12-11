/**
 * Acceptance check 22 (design §16, GH-738): in the hosted mode, with the large stack naming pixie and its `rt` and
 * `hooks` routes public, on a paid account: `env_up` without `public` gives `public_off` and an empty
 * ENV_PUBLIC_URL_hooks; after `env_up` with `public: true`, a request from outside the account to the hooks address
 * gets the API's version, a websocket to the rt address echoes, the certificate it is served is the executor's own,
 * the marker never reaches the hosted service's logs, and the VMs' and executor's groups still have no ingress rule.
 *
 * Runs with the hosted checks' session (PIXIE_ENV_E2E_BYOC=1) and a staging deployment with a public domain
 * (PIXIE_ENV_E2E_PUBLIC_DOMAIN, such as public.envd-staging.gopixie.ai).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import { beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { MIN } from "./harness.js";
import { HOSTED, SANDBOX, api, awsJson, ingressFindings, log, markerCount, ready, sleep, stackResource, staging, type Session } from "./hosted.js";

const DOMAIN = process.env.PIXIE_ENV_E2E_PUBLIC_DOMAIN ?? "";

interface PublicRoute { route: string; address: string | null; reason?: string; hint?: string }

describe.skipIf(!HOSTED || !DOMAIN)("check 22: public routes on pixie.ai in the hosted mode (PIXIE_ENV_E2E_BYOC=1, PIXIE_ENV_E2E_PUBLIC_DOMAIN)", () => {
  let s: Session;
  let routes: PublicRoute[] = [];
  const addressOf = (route: string) => routes.find((r) => r.route === route)?.address ?? "";

  beforeAll(async () => {
    s = await ready();
  }, 3 * 60 * MIN);

  it("env_up without public gives each public route public_off, and the api container's PUBLIC_HOOKS_URL (from ENV_PUBLIC_URL_hooks) is empty", async () => {
    const c = await api(s);
    const st = (await c.call("env.status", { env: s.envId! })) as { publicRoutes?: PublicRoute[] };
    expect(st.publicRoutes?.map((r) => [r.route, r.address, r.reason]).sort()).toEqual([["hooks", null, "public_off"], ["rt", null, "public_off"]]);
    const v = (await c.call("env.exec", { env: s.envId!, service: "api", argv: ["printenv", "PUBLIC_HOOKS_URL"] })) as { stdout: string };
    expect(v.stdout.trim()).toBe("");
  }, 10 * MIN);

  it("env_up with public: true gives each public route its address under the executor's name, and the api container's PUBLIC_HOOKS_URL holds it", async () => {
    const c = await api(s);
    await c.call("env.up", { worktree: s.wt!, public: true, waitSeconds: 600 });
    // The executor gets its certificate from Let's Encrypt on the first public names: until then the routes say why.
    for (let i = 0; i < 60; i++) {
      routes = ((await c.call("env.status", { env: s.envId! })) as { publicRoutes?: PublicRoute[] }).publicRoutes ?? [];
      if (routes.length && routes.every((r) => r.address && !r.reason)) break;
      log(`public routes: ${JSON.stringify(routes)}`);
      await sleep(10_000);
    }
    const name = (route: string) => new RegExp(`^https://${route}-[a-z0-9]{10}\\.${s.executorId}\\.${DOMAIN.replace(/\./g, "\\.")}$`);
    expect(addressOf("hooks")).toMatch(name("hooks"));
    expect(addressOf("rt")).toMatch(name("rt"));
    expect(routes.every((r) => !r.reason), JSON.stringify(routes)).toBe(true);
    const v = (await c.call("env.exec", { env: s.envId!, service: "api", argv: ["printenv", "PUBLIC_HOOKS_URL"] })) as { stdout: string };
    expect(v.stdout.trim()).toBe(addressOf("hooks"));
  }, 20 * MIN);

  it("a request from outside the account to the hooks address gets the API's version, served with the executor's own certificate", async () => {
    const version = /VERSION\s*=\s*"([^"]+)"/.exec(readFileSync(join(s.wt!, "services/api/src/version.ts"), "utf8"))?.[1];
    expect(version).toBeTruthy();
    const url = `${addressOf("hooks")}/api/version?m=${s.marker}`;
    // A new name takes a little while to resolve everywhere: the wildcard record was written when the executor enrolled.
    let res: Response | null = null;
    for (let i = 0; i < 30 && !res; i++) res = await fetch(url).catch(() => null) ?? (await sleep(10_000), null);
    expect(res?.status).toBe(200);
    expect(await res!.text()).toBe(version);
    const host = new URL(addressOf("hooks")).hostname;
    const cert = await new Promise<PeerCertificate>((resolve, reject) => {
      const sock = tlsConnect({ host, port: 443, servername: host }, () => { resolve(sock.getPeerCertificate()); sock.end(); });
      sock.on("error", reject);
    });
    expect(cert.subjectaltname).toContain(`DNS:*.${s.executorId}.${DOMAIN}`);
    expect(cert.issuer.O).toMatch(/Let's Encrypt/);
  }, 10 * MIN);

  it("a websocket to the rt address echoes a message", async () => {
    const wsUrl = addressOf("rt").replace(/^https/, "wss");
    const got = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.once("open", () => ws.send(`ping-${s.marker}`));
      ws.once("message", (m) => { resolve(String(m)); ws.close(); });
      ws.once("error", reject);
      setTimeout(() => reject(new Error("no echo in 30 s")), 30_000);
    });
    expect(got).toBe(`ping-${s.marker}`);
  }, 5 * MIN);

  it("the marker in the public request never reaches the hosted service's logs", () => {
    const logs = staging(s, "logs", "all");
    expect(logs).toMatch(/Started pixie-cloud\.service/);
    expect(markerCount(logs, s.marker!)).toBe(0);
  }, 10 * MIN);

  it("the executor's and the VMs' groups still have zero ingress rules", () => {
    const groups = [stackResource(s, "ExecutorSecurityGroup"), stackResource(s, "VmSecurityGroup")];
    const described = awsJson(SANDBOX, "ec2", "describe-security-groups", "--group-ids", ...groups).SecurityGroups as { GroupId: string; IpPermissions: unknown[] }[];
    expect(ingressFindings(described)).toEqual([]);
  }, 5 * MIN);
});
