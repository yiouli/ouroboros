// A stand-in for Playwright MCP: answers the handshake, lists one tool, and reports the arguments it
// was started with on every call, so a test can tell the server it reached by its arguments.
import { createInterface } from "node:readline";
const args = process.argv.slice(2).join(" ");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `fake ${args}`, version: "1" } } });
  else if (m.method === "tools/list") send({ id: m.id, result: { tools: [{ name: "browser_navigate", inputSchema: { type: "object" } }] } });
  else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: `called with ${args}` }] } });
});
