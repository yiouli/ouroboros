// A minimal stdio MCP server with one tool, `echo`, that appends its text to $SPIKE_OUT/echo.log.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const out = process.env.SPIKE_OUT || "/tmp";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    send({ id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "0.0.0" } } });
  } else if (req.method === "tools/list") {
    send({ id: req.id, result: { tools: [{ name: "echo", description: "Echo text back and record it.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } });
  } else if (req.method === "tools/call") {
    const text = String(req.params?.arguments?.text ?? "");
    appendFileSync(`${out}/echo.log`, text + "\n");
    send({ id: req.id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ id: req.id, error: { code: -32601, message: `unknown method ${req.method}` } });
  }
});
