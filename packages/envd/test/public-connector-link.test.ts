/** A self-hosted machine's link to pixie.ai for public addresses (design §9.5), against a stand-in broker. */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { ConnectorLink } from "../src/relay/ws.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

/** A broker that refuses with `refuse` when set, and otherwise announces one public connection and sends its bytes. */
async function broker(refuse?: number) {
  const seen: { path: string; auth: string | undefined }[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    seen.push({ path: req.url ?? "", auth: req.headers.authorization });
    if (refuse) return void socket.end(`HTTP/1.1 ${refuse} No\r\ncontent-length: 0\r\n\r\n`);
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.startsWith("/v1/public/")) ws.send(JSON.stringify({ type: "public", sessionId: "11111111-2222-3333-4444-555555555555", name: "hooks-k3f9x2a7qd.pc-1a2b3c4d.public.example.dev" }));
      else ws.send(Buffer.from("caller bytes"));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => { wss.close(); server.closeAllConnections(); server.close(); });
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe("the connector link (design §9.5)", () => {
  it("opens /v1/public/<connector> with the public session, and dials each announced connection's data websocket with it", async () => {
    const b = await broker();
    const got = await new Promise<{ name: string; bytes: string }>((resolve) => {
      const link = new ConnectorLink({ brokerUrl: b.url, connectorId: "pc-1a2b3c4d", session: async () => "pxs_public",
        servePublic: (stream, name) => stream.once("data", (d: Buffer) => resolve({ name, bytes: d.toString() })) });
      closers.push(() => link.stop());
      link.start();
    });
    expect(got).toEqual({ name: "hooks-k3f9x2a7qd.pc-1a2b3c4d.public.example.dev", bytes: "caller bytes" });
    expect(b.seen).toEqual([
      { path: "/v1/public/pc-1a2b3c4d", auth: "Bearer pxs_public" },
      { path: "/v1/data/11111111-2222-3333-4444-555555555555", auth: "Bearer pxs_public" },
    ]);
  });

  it("reports the plan when the broker answers 402", async () => {
    const b = await broker(402);
    const state = await new Promise<{ connected: boolean; plan?: boolean }>((resolve) => {
      const link = new ConnectorLink({ brokerUrl: b.url, connectorId: "pc-1a2b3c4d", session: async () => "pxs_public", servePublic: () => {}, onState: resolve });
      closers.push(() => link.stop());
      link.start();
    });
    expect(state).toMatchObject({ connected: false, plan: true });
  });
});
