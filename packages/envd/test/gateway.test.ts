import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LocalGateway } from "../src/gateway/gateway.js";
import { allowedHost, hostnameOf } from "../src/gateway/routes.js";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** An env's edge: echoes method, path, Host and body; answers upgrades with 101 and echoes bytes. */
async function edge(name: string): Promise<number> {
  const server: Server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.setHeader("x-edge", name);
    res.end(JSON.stringify({ edge: name, method: req.method, url: req.url, host: req.headers.host, fwd: req.headers["x-forwarded-host"], body }));
  });
  const tunnels = new Set<import("node:net").Socket>();
  server.on("upgrade", (req, socket) => {
    tunnels.add(socket as import("node:net").Socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nx-host: ${req.headers.host}\r\n\r\n`);
    socket.on("data", (d) => socket.write(`${name}:${d}`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => {
    server.closeAllConnections();
    for (const t of tunnels) t.destroy();
    server.close(() => r());
  }));
  return (server.address() as AddressInfo).port;
}

async function gateway(now = () => Date.now()) {
  const errors: string[] = [];
  const gw = new LocalGateway({ port: 0, domain: "localhost", now, activityEveryMs: 60_000, onUpstreamError: (id) => errors.push(id) });
  await gw.listen();
  closers.push(() => gw.close());
  return { gw, errors };
}

function get(port: number, host: string, path = "/", method = "GET", body?: string): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, headers: res.headers, text });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const routes = (slug: string) => [
  { envSlug: slug, name: "web", hostname: `web.${slug}.localhost`, kind: "http" as const },
  { envSlug: slug, name: "api", hostname: `api.${slug}.localhost`, kind: "http" as const },
];

describe("gateway (design §9.1, ADR 0002)", () => {
  it("listens on loopback only, so other machines can't reach it", async () => {
    const { networkInterfaces } = await import("node:os");
    const { connect } = await import("node:net");
    const { gw } = await gateway();
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    const tryConnect = (host: string) => new Promise<string>((r) => {
      const s = connect({ host, port: gw.port }, () => (s.destroy(), r("connected")));
      s.on("error", (e: NodeJS.ErrnoException) => r(e.code ?? "error"));
    });
    expect(await tryConnect("127.0.0.1")).toBe("connected");
    if (lan) expect(await tryConnect(lan)).toBe("ECONNREFUSED");
  });

  it("routes each env's hostnames to its own edge, keeping Host unchanged", async () => {
    const [a, b] = [await edge("a"), await edge("b")];
    const { gw } = await gateway();
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: a }));
    gw.register("env_b", routes("main-2222"), async () => ({ host: "127.0.0.1", port: b }));
    const r1 = JSON.parse((await get(gw.port, `api.feat-1111.localhost:${gw.port}`, "/api/x?q=1")).text);
    const r2 = JSON.parse((await get(gw.port, `web.main-2222.localhost:${gw.port}`)).text);
    expect(r1).toMatchObject({ edge: "a", url: "/api/x?q=1", host: `api.feat-1111.localhost:${gw.port}`, fwd: `api.feat-1111.localhost:${gw.port}` });
    expect(r2).toMatchObject({ edge: "b", host: `web.main-2222.localhost:${gw.port}` });
    expect(gw.urls("env_a")).toEqual({ web: `http://web.feat-1111.localhost:${gw.port}`, api: `http://api.feat-1111.localhost:${gw.port}` });
  });

  it("streams request bodies through", async () => {
    const a = await edge("a");
    const { gw } = await gateway();
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: a }));
    const r = JSON.parse((await get(gw.port, "api.feat-1111.localhost", "/upload", "POST", "x".repeat(200_000))).text);
    expect([r.method, r.body.length]).toEqual(["POST", 200_000]);
  });

  it.each(["evil.example.com", "127.0.0.1:7480", "localhost", "api.feat-1111.localhost.evil.com", "[::1]:7480", ""])(
    "refuses Host %j (DNS rebinding)", async (host) => {
      const { gw } = await gateway();
      gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: 1 }));
      expect((await get(gw.port, host)).status).toBe(421);
    });

  it("answers 404 for an unknown env and after unregister", async () => {
    const a = await edge("a");
    const { gw } = await gateway();
    expect((await get(gw.port, "web.nope-0000.localhost")).status).toBe(404);
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: a }));
    gw.unregister("env_a");
    expect((await get(gw.port, "web.feat-1111.localhost")).text).toMatch(/no environment serves web.feat-1111.localhost/);
  });

  it("serves a sleeping page, or asks to wake when the project allows it", async () => {
    const { gw } = await gateway();
    const woke: string[] = [];
    gw.onWakeRequest((id) => woke.push(id));
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: 1 }));
    gw.setSleeping("env_a", true);
    const asleep = await get(gw.port, "web.feat-1111.localhost");
    expect([asleep.status, asleep.text]).toEqual([503, "pixie gateway: the environment for web.feat-1111.localhost is asleep. Run env_up to wake it.\n"]);
    expect(woke).toEqual([]);
    gw.setSleeping("env_a", true, true);
    expect((await get(gw.port, "web.feat-1111.localhost")).status).toBe(503);
    expect(woke).toEqual(["env_a"]);
  });

  it("reports activity, at most once per env per interval", async () => {
    const a = await edge("a");
    let t = 0;
    const { gw } = await gateway(() => t);
    const hits: string[] = [];
    gw.onActivity((id) => hits.push(id));
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: a }));
    t = 100_000;
    await get(gw.port, "web.feat-1111.localhost");
    await get(gw.port, "api.feat-1111.localhost");
    t += 61_000;
    await get(gw.port, "web.feat-1111.localhost");
    expect(hits).toEqual(["env_a", "env_a"]);
  });

  it("pipes websocket upgrades with the original Host", async () => {
    const a = await edge("a");
    const { gw } = await gateway();
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: a }));
    const text = await new Promise<string>((resolve, reject) => {
      const s = connect(gw.port, "127.0.0.1", () => {
        s.write("GET /socket HTTP/1.1\r\nHost: api.feat-1111.localhost:7480\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      });
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        if (buf.includes("\r\n\r\n") && !buf.includes("a:ping")) s.write("ping");
        if (buf.includes("a:ping")) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on("error", reject);
    });
    expect(text).toMatch(/^HTTP\/1.1 101/);
    expect(text).toContain("x-host: api.feat-1111.localhost:7480");
    expect(text).toContain("a:ping");
  });

  it("answers 502 and reports the env when its edge is down", async () => {
    const { gw, errors } = await gateway();
    gw.register("env_a", routes("feat-1111"), async () => ({ host: "127.0.0.1", port: 1 }));
    const r = await get(gw.port, "web.feat-1111.localhost");
    expect(r.status).toBe(502);
    expect(errors).toEqual(["env_a"]);
    gw.register("env_b", routes("main-2222"), async () => {
      throw new Error("env main-2222 has no running edge proxy");
    });
    expect((await get(gw.port, "web.main-2222.localhost")).text).toMatch(/no running edge proxy/);
  });
});

describe("host parsing", () => {
  it.each([
    ["Web.Feat-1111.LOCALHOST:7480", "web.feat-1111.localhost"],
    ["web.feat-1111.localhost.", "web.feat-1111.localhost"],
    ["web.x.localhost:abc", null],
    ["[::1]:7480", null],
    [undefined, null],
  ])("hostnameOf(%j) → %j", (h, want) => expect(hostnameOf(h)).toBe(want));

  it("allows only names under the gateway domain, and *.localhost besides it", () => {
    expect(allowedHost("web.s.localhost", "localhost")).toBe(true);
    expect(allowedHost("localhost", "localhost")).toBe(false);
    expect(allowedHost("web.s.lvh.me", "lvh.me")).toBe(true);
    expect(allowedHost("web.s.localhost", "lvh.me")).toBe(true);
    expect(allowedHost("web.s.evil.example", "lvh.me")).toBe(false);
    expect(allowedHost("lvh.me", "lvh.me")).toBe(false);
  });

  it("routes an env's .localhost names when its routes are under a gateway domain", async () => {
    const a = await edge("a");
    const gw = new LocalGateway({ port: 0, domain: "lvh.me", activityEveryMs: 60_000 });
    await gw.listen();
    closers.push(() => gw.close());
    gw.register("env_a", [{ envSlug: "feat-1111", name: "web", hostname: "web.feat-1111.lvh.me", kind: "http" }], async () => ({ host: "127.0.0.1", port: a }));
    const viaDomain = JSON.parse((await get(gw.port, `web.feat-1111.lvh.me:${gw.port}`)).text);
    const viaLocalhost = JSON.parse((await get(gw.port, `web.feat-1111.localhost:${gw.port}`)).text);
    expect([viaDomain.edge, viaLocalhost.edge]).toEqual(["a", "a"]);
    expect(viaLocalhost.host).toBe(`web.feat-1111.localhost:${gw.port}`);
    gw.unregister("env_a");
    expect((await get(gw.port, `web.feat-1111.localhost:${gw.port}`)).status).toBe(404);
  });
});
