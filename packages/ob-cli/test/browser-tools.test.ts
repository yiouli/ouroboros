import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { PLAYWRIGHT_MCP } from "../src/browser.js";
import { savedHandshake } from "../src/browser-tools.js";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@playwright/mcp/package.json");
const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { version: string; bin: Record<string, string> };

/** Asks the pinned Playwright MCP for its server info and tools, as a session's first two requests do. */
async function live() {
  const c = spawn(process.execPath, [join(dirname(manifest), pkg.bin["playwright-mcp"]!), "--isolated"], { stdio: ["pipe", "pipe", "ignore"] });
  const got = new Map<number, any>();
  const waiting = new Promise<void>((resolve) => createInterface({ input: c.stdout }).on("line", (l) => {
    const m = JSON.parse(l); got.set(m.id, m.result); if (got.size === 2) resolve();
  }));
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "drift-test", version: "1" } } }) + "\n");
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await waiting;
  c.kill();
  return { serverInfo: got.get(1).serverInfo, capabilities: got.get(1).capabilities, instructions: got.get(1).instructions, tools: got.get(2).tools };
}

describe("ob browser-mcp: the saved Playwright MCP handshake", () => {
  it("is the version ob browser-mcp starts", () => {
    expect(PLAYWRIGHT_MCP).toBe(`@playwright/mcp@${pkg.version}`);
  });

  it("matches what the pinned version answers; run pnpm browser-tools:update after a version change", async () => {
    expect(savedHandshake()).toEqual(await live());
  }, 60_000);
});
