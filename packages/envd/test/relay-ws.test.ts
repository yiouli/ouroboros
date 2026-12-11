/**
 * GH-601: a relay session's websockets stay alive while the session is idle. The executor reaches the broker through
 * an AWS NAT gateway, which forgets a connection idle for 350 s without telling either end; a session is kept open
 * for 10 minutes after its last stream, so the first call after 6 to 10 idle minutes went into a dead connection.
 * Each end pings its websocket, which keeps the path open, and closes one whose pings go unanswered, so the next call
 * opens a fresh session.
 */
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { wsWire } from "../src/relay/ws.js";

const servers: WebSocketServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const c of s.clients) c.terminate();
    await new Promise((r) => s.close(r));
  }
});

/** A broker stand-in: a websocket server that answers pings, or one that never does, as a dead path doesn't. */
async function peer(o: { answersPings: boolean }) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", autoPong: o.answersPings });
  servers.push(server);
  await new Promise<void>((r) => server.once("listening", r));
  const pings: number[] = [];
  server.on("connection", (ws) => ws.on("ping", () => pings.push(Date.now())));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  return { ws, pings };
}

describe("a relay session's websocket while the session is idle (GH-601)", () => {
  it("pings its peer, so a NAT on the path never sees the connection idle", async () => {
    const { ws, pings } = await peer({ answersPings: true });
    const wire = wsWire(ws, { pingMs: 40 });
    let closed = false;
    wire.onClose(() => { closed = true; });
    await new Promise((r) => setTimeout(r, 220));
    expect(pings.length).toBeGreaterThanOrEqual(3);
    expect(closed).toBe(false);
    wire.close();
  });

  it("closes when its pings go unanswered, so the next call opens a fresh session instead of writing into a dead one", async () => {
    const { ws } = await peer({ answersPings: false });
    const wire = wsWire(ws, { pingMs: 40 });
    const closed = new Promise<void>((r) => wire.onClose(() => r()));
    const timedOut = new Promise<string>((r) => setTimeout(() => r("still open"), 1000));
    expect(await Promise.race([closed.then(() => "closed"), timedOut])).toBe("closed");
  });

  it("stops pinging once the session closes", async () => {
    const { ws, pings } = await peer({ answersPings: true });
    const wire = wsWire(ws, { pingMs: 40 });
    wire.close();
    await new Promise((r) => setTimeout(r, 150));
    expect(pings.length).toBe(0);
  });
});
