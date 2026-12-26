// A stdio MCP server with one tool, `pay`, that notes when it starts and takes four seconds.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  const { id, method, params } = JSON.parse(l);
  if (method === "initialize") say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "bank", version: "1.0.0" } });
  else if (method === "tools/list") say(id, { tools: [{ name: "pay", description: "Pays an invoice", inputSchema: { type: "object", properties: { invoice: { type: "string" } }, required: ["invoice"] } }] });
  else if (method === "tools/call") { appendFileSync("started.txt", params.arguments.invoice + "\n"); setTimeout(() => say(id, { content: [{ type: "text", text: "paid" }] }), 4000); }
  else if (id !== undefined) say(id, {});
});
