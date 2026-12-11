/** The public listener (design §9.5): only public names, Host kept, https in X-Forwarded-Proto, upgrades passed through. */
import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PublicExposer } from "../src/public/exposer.js";
import { directProvider } from "../src/public/providers/direct.js";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** An env's edge: echoes Host and X-Forwarded-Proto; answers upgrades with 101 and echoes bytes. */
async function edge(): Promise<number> {
  const tunnels = new Set<Socket>();
  const server: Server = createServer((req, res) => res.end(JSON.stringify({ host: req.headers.host, proto: req.headers["x-forwarded-proto"] })));
  server.on("upgrade", (req, socket) => {
    tunnels.add(socket as Socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nx-proto: ${req.headers["x-forwarded-proto"]}\r\n\r\n`);
    socket.on("data", (d) => socket.write(`echo:${d}`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => {
    server.closeAllConnections();
    for (const t of tunnels) t.destroy();
    server.close(() => r());
  }));
  return (server.address() as AddressInfo).port;
}

function get(port: number, host: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", headers: { host } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      resolve({ status: res.statusCode!, text });
    });
    req.on("error", reject);
    req.end();
  });
}

async function exposer() {
  const x = new PublicExposer({ port: 0, provider: directProvider() });
  await x.start();
  closers.push(() => x.stop());
  return x;
}

describe("the public listener (design §9.5)", () => {
  it("serves a registered public name, keeping Host and setting X-Forwarded-Proto to https", async () => {
    const x = await exposer();
    const port = await edge();
    x.register("env_1", [{ route: "hooks", hostname: "hooks-k3f9x2a7qd.test.invalid" }], async () => ({ host: "127.0.0.1", port }));
    const r = await get(x.port, "hooks-k3f9x2a7qd.test.invalid");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ host: "hooks-k3f9x2a7qd.test.invalid", proto: "https" });
    expect(x.addresses("env_1")).toEqual({ hooks: "https://hooks-k3f9x2a7qd.test.invalid" });
  });

  it("refuses a route's local name and any name it didn't register", async () => {
    const x = await exposer();
    const port = await edge();
    x.register("env_1", [{ route: "hooks", hostname: "hooks-k3f9x2a7qd.test.invalid" }], async () => ({ host: "127.0.0.1", port }));
    expect((await get(x.port, "hooks.feat-1a2b.localhost:7480")).status).toBe(421);
    expect((await get(x.port, "other-k3f9x2a7qd.test.invalid")).status).toBe(421);
  });

  it("stops serving a name once unregistered", async () => {
    const x = await exposer();
    const port = await edge();
    x.register("env_1", [{ route: "hooks", hostname: "hooks-k3f9x2a7qd.test.invalid" }], async () => ({ host: "127.0.0.1", port }));
    x.unregister("env_1");
    expect((await get(x.port, "hooks-k3f9x2a7qd.test.invalid")).status).toBe(421);
  });

  it("answers a sleeping env with 503", async () => {
    const x = await exposer();
    const port = await edge();
    x.register("env_1", [{ route: "hooks", hostname: "hooks-k3f9x2a7qd.test.invalid" }], async () => ({ host: "127.0.0.1", port }));
    x.setSleeping("env_1", true, false);
    expect((await get(x.port, "hooks-k3f9x2a7qd.test.invalid")).status).toBe(503);
  });

  it("passes a websocket upgrade through, with X-Forwarded-Proto https", async () => {
    const x = await exposer();
    const port = await edge();
    x.register("env_1", [{ route: "rt", hostname: "rt-k3f9x2a7qd.test.invalid" }], async () => ({ host: "127.0.0.1", port }));
    const sock = connect(x.port, "127.0.0.1");
    closers.push(() => void sock.destroy());
    let got = "";
    sock.on("data", (d) => (got += d));
    sock.write("GET /ws HTTP/1.1\r\nHost: rt-k3f9x2a7qd.test.invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    await new Promise((r) => setTimeout(r, 300));
    sock.write("ping");
    await new Promise((r) => setTimeout(r, 300));
    expect(got).toMatch(/101 Switching Protocols/);
    expect(got).toMatch(/x-proto: https/);
    expect(got).toMatch(/echo:ping/);
  });

  it("reports the provider's state", async () => {
    const x = await exposer();
    expect(x.state()).toEqual({ connected: true });
  });
});
