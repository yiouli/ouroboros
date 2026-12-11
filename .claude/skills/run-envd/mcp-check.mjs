// run-envd's MCP step, run inside the envd container from /repo/packages/envd: connects to the daemon's MCP endpoint
// with the headers `pixie-env mcp-headers` gives, lists the tools and checks the agent tools are there. Prints the
// tool count, never the header.
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const headers = JSON.parse(execFileSync("pixie-env", ["mcp-headers"], { encoding: "utf8" }));
const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:7481/mcp"), { requestInit: { headers } });
const client = new Client({ name: "run-envd", version: "1" });
await client.connect(transport);
const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
const need = ["env_up", "env_status", "env_logs", "env_exec", "verify_run"];
const missing = need.filter((n) => !names.includes(n));
await client.close();
if (missing.length) { console.error(`missing tools: ${missing.join(", ")} (have ${names.join(", ")})`); process.exit(1); }
console.log(`${names.length} tools, including ${need.join(", ")}`);
