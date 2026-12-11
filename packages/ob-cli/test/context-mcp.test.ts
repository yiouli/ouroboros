// The context MCP server: the tools an agent calls to look the project's context graph up when it decides to.
// A stand-in engine prints the command it was given, so each test sees what the tool ran.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTEXT_INSTRUCTIONS, CONTEXT_TOOLS } from "../src/context-mcp.js";
import { reply } from "../src/work-mcp.js";

let saved: NodeJS.ProcessEnv;
let cwd: string;
beforeEach(() => {
  saved = { ...process.env };
  cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "ob-context-mcp-"));
  const engine = join(dir, "ob-engine");
  writeFileSync(engine, `const a = process.argv.slice(2); if (a[1] === "get" && a[2] === "X-9") { console.error("no node X-9"); process.exit(1); } console.log(a.join(" "));\n`);
  chmodSync(engine, 0o755);
  process.env.OB_ENGINE_BIN = engine;
  process.chdir(dir);
});
afterEach(() => { process.env = saved; process.chdir(cwd); });

const call = (name: string, args: object) => reply({ id: 1, method: "tools/call", params: { name, arguments: args as Record<string, unknown> } }, CONTEXT_TOOLS, "ob-context") as {
  result: { content: { text: string }[]; isError?: boolean };
};

describe("the context MCP server", () => {
  it("lists a lookup and a get tool, both read-only so plan mode allows them", () => {
    const r = reply({ id: 1, method: "tools/list" }, CONTEXT_TOOLS, "ob-context") as { result: { tools: { name: string; annotations?: object }[] } };
    expect(r.result.tools.map((t) => [t.name, t.annotations])).toEqual([["context_lookup", { readOnlyHint: true }], ["context_get", { readOnlyHint: true }]]);
  });

  it("looks text up in the graph, and gets one node", () => {
    expect(call("context_lookup", { text: "where quick checks run" }).result.content[0]!.text).toBe("context context where quick checks run");
    expect(call("context_get", { id: "SV-R36" }).result.content[0]!.text).toBe("context get SV-R36");
  });

  it("returns the engine's refusal as an error", () => {
    const r = call("context_get", { id: "X-9" }).result;
    expect(r).toMatchObject({ isError: true, content: [{ text: "no node X-9" }] });
  });

  it("tells the session when to look context up, in its instructions", () => {
    const r = reply({ id: 1, method: "initialize", params: {} }, CONTEXT_TOOLS, "ob-context", CONTEXT_INSTRUCTIONS) as { result: { instructions?: string } };
    expect(r.result.instructions).toContain("call context_lookup");
  });
});
