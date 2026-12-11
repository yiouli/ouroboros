#!/usr/bin/env node
// A FAKE agent command for the agent runner's tests: no model runs. It reads the request on standard
// input and does what `fake-agent.json` in its working folder says.
//
// As an agent (the request's `mcp` names a file) it reads the MCP configuration, takes the run's
// folder from the drivers server's last argument, and makes each call of `calls` through the run's
// driver bridge, speaking the bridge's own lines on its socket. It writes what each call answered
// to `answers.json`, then answers with `verdict` and one account per entry of `accounts`.
// As a judge (`mcp` is null) it appends the request to `judge-requests.jsonl` and answers `judge`.
// `exit` makes it exit with that code, and `garbage` makes it print text that is not JSON.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const plan = JSON.parse(readFileSync("fake-agent.json", "utf8"));

if (request.mcp === null) {
  appendFileSync("judge-requests.jsonl", `${JSON.stringify(request)}\n`);
  process.stdout.write(JSON.stringify({ verdict: plan.judge ?? "yes", why: plan.why ?? "the calls back the account" }));
  process.exit(0);
}
if (plan.exit) { process.stderr.write("the fake agent was told to fail\n"); process.exit(plan.exit); }
if (plan.garbage) { process.stdout.write("this is not JSON"); process.exit(0); }

writeFileSync("agent-request.json", JSON.stringify(request));
const server = Object.values(JSON.parse(readFileSync(request.mcp, "utf8")).mcpServers)[0];
const folder = server.args.at(-1);
const socket = connect(JSON.parse(readFileSync(join(folder, "drivers-bridge.json"), "utf8")).socket);
const waiting = new Map();
createInterface({ input: socket }).on("line", (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m.result); });
let n = 0;
const ask = (msg) => new Promise((done) => { const id = ++n; waiting.set(id, done); socket.write(`${JSON.stringify({ id, ...msg })}\n`); });
await new Promise((done, fail) => { socket.once("connect", done); socket.once("error", fail); });
const { tools } = await ask({ method: "tools" });
const answers = [];
for (const c of plan.calls ?? []) answers.push(await ask({ method: "call", name: c.tool, arguments: { step: c.step, call: c.call } }));
writeFileSync("answers.json", JSON.stringify({ tools, answers }));
socket.destroy();
process.stdout.write(JSON.stringify({ verdict: plan.verdict ?? "pass", steps: Object.entries(plan.accounts ?? {}).map(([id, account]) => ({ id, account })) }));
