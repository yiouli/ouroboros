/**
 * The shared MCP endpoint (design section 5.1): the agent tools over MCP's streamable HTTP transport
 * on a loopback port, one server for every agent session on the machine. Each request carries a
 * bearer token, checked like a socket hello; each MCP session's directory comes from its roots.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Api } from "../local/api.js";
import type { TokenScope } from "../protocol/tokens.js";
import { createMcpServer } from "./server.js";
import { sessionRoots } from "./roots.js";

export const MCP_PORT = 7481;
const IDLE_MS = 24 * 3_600_000;

interface Session { transport: StreamableHTTPServerTransport; tokenHash: string; lastSeen: number }

export interface McpEndpoint { url: string; port: number; close(): Promise<void> }

export async function startMcpEndpoint(opts: { api: Api; port?: number; version?: string; now?: () => number }): Promise<McpEndpoint> {
  const now = opts.now ?? Date.now;
  const sessions = new Map<string, Session>();
  let port = opts.port ?? MCP_PORT;

  const deny = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }));
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Browser pages, an environment's included, always send Origin; MCP clients don't.
    if (req.headers.origin !== undefined) return deny(res, 403, "requests from a browser page are refused");
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return deny(res, 403, "unexpected Host");
    if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") return deny(res, 404, "not found");
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    let scope: TokenScope;
    try {
      if (!token) throw new Error("no token");
      scope = opts.api.authenticate(token);
    } catch {
      return deny(res, 401, "a valid bearer token is required (pixie-env mcp-headers prints one)");
    }
    const tokenHash = createHash("sha256").update(token!).digest("hex");
    const id = req.headers["mcp-session-id"];
    if (typeof id === "string") {
      const s = sessions.get(id);
      if (!s) return deny(res, 404, "unknown MCP session; initialize again");
      if (s.tokenHash !== tokenHash) return deny(res, 403, "this session belongs to another token");
      s.lastSeen = now();
      return s.transport.handleRequest(req, res);
    }
    const server = createMcpServer(
      (m, p, onProgress) => opts.api.handle(scope, m, p, (phase, message) => onProgress?.({ type: "progress", id: 0, phase, message })),
      { cwd: (requestId) => roots.dir(requestId), ...(opts.version ? { version: opts.version } : {}) },
    );
    const roots = sessionRoots(server);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => { sessions.set(sid, { transport, tokenHash, lastSeen: now() }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((err) => { if (!res.headersSent) deny(res, 500, err instanceof Error ? err.message : String(err)); });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", () => resolve());
  });
  port = (http.address() as AddressInfo).port;
  const sweep = setInterval(() => {
    for (const [sid, s] of sessions) if (now() - s.lastSeen > IDLE_MS) { sessions.delete(sid); void s.transport.close(); }
  }, 3_600_000);
  sweep.unref();

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    async close() {
      clearInterval(sweep);
      for (const s of sessions.values()) await s.transport.close();
      sessions.clear();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
