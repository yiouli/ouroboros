import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startMcpEndpoint } from "../src/mcp/http.js";
import { harness, WT } from "./fakes.js";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

async function endpoint(h: ReturnType<typeof harness>) {
  const ep = await startMcpEndpoint({ api: h.api, port: 0 });
  stops.push(() => ep.close());
  return ep;
}

/** A client like Claude Code: a bearer token on every request, and roots naming its directory. */
async function connect(url: string, token: string, root?: string) {
  const client = new Client({ name: "test", version: "1" }, { capabilities: root === undefined ? {} : { roots: { listChanged: true } } });
  if (root !== undefined) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(root).href }] }));
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  stops.push(() => client.close());
  return client;
}
const agentToken = (h: ReturnType<typeof harness>, principal = "user:alice") => h.api.mint({ principal, envs: "own", verbs: "agent" }).token;
const json = (r: unknown) => JSON.parse(((r as { content: { text: string }[] }).content)[0]!.text);
const post = (url: string, headers: Record<string, string>) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
});

describe("the shared MCP endpoint (I1 over HTTP, GH-296)", () => {
  it("lists the tools for a valid token", async () => {
    const h = harness();
    const ep = await endpoint(h);
    const c = await connect(ep.url, agentToken(h), WT);
    expect((await c.listTools()).tools.map((t) => t.name)).toContain("env_up");
  });

  it("refuses a request with no token (401), a browser Origin or a foreign Host (403)", async () => {
    const h = harness();
    const ep = await endpoint(h);
    expect((await post(ep.url, {})).status).toBe(401);
    expect((await post(ep.url, { authorization: "Bearer not-a-token" })).status).toBe(401);
    const token = agentToken(h);
    expect((await post(ep.url, { authorization: `Bearer ${token}`, origin: "http://web.feat.localhost:7480" })).status).toBe(403);
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const u = new URL(ep.url);
      const r = request({ host: "127.0.0.1", port: u.port, path: u.pathname, method: "POST", headers: { host: "evil.example:80", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" } }, (res) => resolve(res.statusCode!));
      r.end("{}");
    });
    expect(status).toBe(403);
  });

  it("acts on each session's own directory, from its roots", async () => {
    const h = harness();
    const ep = await endpoint(h);
    const token = agentToken(h);
    const a = await connect(ep.url, token, WT);
    const b = await connect(ep.url, token, "/work/another-worktree");
    const up = json(await a.callTool({ name: "env_up", arguments: {} }));
    expect(up.worktree).toBe(WT);
    expect(json(await a.callTool({ name: "env_status", arguments: {} })).id).toBe(up.id);
    const other = await b.callTool({ name: "env_status", arguments: {} });
    expect(other.isError).toBe(true);
    // A already has an env for WT, so B finding none shows it asked about its own directory.
    expect((other.content as { text: string }[])[0]!.text).toMatch(/^not_found: no env for this worktree/);
  });

  it("asks a client with no roots for an explicit worktree", async () => {
    const h = harness();
    const ep = await endpoint(h);
    const c = await connect(ep.url, agentToken(h));
    const r = await c.callTool({ name: "env_up", arguments: {} });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toMatch(/worktree/);
    const st = json(await c.callTool({ name: "env_up", arguments: { worktree: WT } }));
    expect(st.worktree).toBe(WT);
  });
});
