import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { ControlApi, ControlEvent } from "../src/protocol/control.js";
import { GatewayRoutes } from "../src/local/events.js";
import { HttpControl } from "../src/local/http-control.js";
import { FakeExposer } from "./fakes.js";

const routes = (env: string, slug: string): ControlEvent[] => [
  { cursor: "", type: "routes", env, slug, routes: [{ kind: "http", name: "web", hostname: `web.${slug}.localhost` }], wakeOnRequest: false },
  { cursor: "", type: "phase", env, phase: "ready", generation: 1, servedGeneration: 1 } as ControlEvent,
];

/**
 * A stand-in hosted control plane for wss /v1/events. Its first connection sends env_1's events and then goes
 * silent without closing, as a connection does when the network drops it: the socket stops reading, so nothing
 * it is sent is ever answered. Every later connection replays the events after its cursor, env_2's included.
 */
async function deadLinkPlane() {
  const log: ControlEvent[] = [...routes("env_1", "one-1111"), ...routes("env_2", "two-2222")].map((e, i) => ({ ...e, cursor: String(i + 1) }));
  const sockets: WebSocket[] = [];
  const server: Server = createServer((_q, r) => r.writeHead(404).end());
  const wss = new WebSocketServer({ server });
  let connections = 0;
  wss.on("connection", (ws, req) => {
    sockets.push(ws);
    const since = Number(new URL(req.url ?? "/", "http://x").searchParams.get("since") ?? 0);
    if (connections++ === 0) {
      for (const e of log.slice(0, 2)) ws.send(JSON.stringify(e));
      // Gone dead: neither end ever hears from the other again, and nothing closes.
      setTimeout(() => (ws as unknown as { _socket: { pause(): void } })._socket.pause(), 50);
      return;
    }
    for (const e of log.filter((x) => Number(x.cursor) > since)) ws.send(JSON.stringify(e));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections: () => connections,
    close: async () => {
      for (const s of sockets) s.terminate();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop) await s();
  stop = [];
});

describe("the hosted event stream on a dead link (GH-875, SEAM-11)", () => {
  it("notices a connection that went dead without closing, reconnects, and registers the environment that became ready meanwhile", async () => {
    const plane = await deadLinkPlane();
    stop.push(plane.close);
    // A short ping interval, so the test sees in a second what production sees within a minute.
    const http = new HttpControl({ url: plane.url, session: async () => "pxs_s1", pingMs: 200 });
    const exposer = new FakeExposer();
    const control = Object.assign(Object.create(http) as ControlApi, { activity: async () => {} });
    const follower = new GatewayRoutes({ control, exposer, rpc: { upstream: async () => ({ host: "127.0.0.1", port: 1 }) } as never, clock: { now: () => Date.now() } as never, retryMs: 50 });
    follower.start();
    stop.push(async () => follower.stop());

    await expect.poll(() => exposer.routes.has("env_1"), { timeout: 2_000 }).toBe(true);
    // env_2 became ready after the link died: only a new connection can bring its events.
    await expect.poll(() => exposer.routes.has("env_2"), { timeout: 5_000, interval: 100 }).toBe(true);
    expect(plane.connections()).toBeGreaterThanOrEqual(2);
  }, 15_000);
});
