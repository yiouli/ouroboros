import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { lazyBrowserProxy } from "../src/index.js";

const FAKE = join(__dirname, "fixtures/fake-playwright-mcp.mjs");
const SAVED = { serverInfo: { name: "saved", version: "0.0.83" }, capabilities: { tools: {} }, tools: [{ name: "browser_navigate", inputSchema: { type: "object" } }] };

function start(attach: () => Promise<string[]>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const spawned: string[][] = [];
  const killed: string[] = [];
  const { done } = lazyBrowserProxy({
    spawn: (args) => {
      spawned.push(args);
      const c = spawn(process.execPath, [FAKE, ...args], { stdio: ["pipe", "pipe", "inherit"] });
      const kill = c.kill.bind(c);
      return Object.assign(c, { kill: (sig?: NodeJS.Signals) => { killed.push(args.join(" ")); return kill(sig); } }) as never;
    },
    handshake: SAVED, attach, input, output,
  });
  const pending = new Map<number, (m: any) => void>();
  createInterface({ input: output }).on("line", (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  let id = 0;
  const request = (method: string, params: unknown = {}) => new Promise<any>((r) => { const n = ++id; pending.set(n, r); input.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  return { request, spawned, killed, end: async () => { input.end(); return done; } };
}

describe("ob browser-mcp: the lazy proxy", () => {
  it("answers the handshake and tools/list from the saved list, starting no Playwright before a tool call", async () => {
    const p = start(async () => { throw new Error("no session yet"); });
    const init = (await p.request("initialize", { protocolVersion: "2025-06-18" })).result;
    expect(init.serverInfo.name).toBe("saved");
    expect(init.protocolVersion).toBe("2025-06-18");
    expect((await p.request("tools/list")).result.tools.map((t: { name: string }) => t.name)).toEqual(["browser_navigate"]);
    expect(p.spawned).toEqual([]);
    await p.end();
  });

  it("answers a call with no session with a tool error, stays up, and attaches on a later call", async () => {
    let ready = false;
    const p = start(async () => {
      if (!ready) throw new Error("the saved session /s.json doesn't exist");
      return ["--isolated", "--storage-state", "/s.json"];
    });
    await p.request("initialize", { protocolVersion: "2025-06-18" });
    const first = await p.request("tools/call", { name: "browser_navigate", arguments: {} });
    expect(first.result.isError).toBe(true);
    expect(first.result.content[0].text).toBe("No browser yet: the saved session /s.json doesn't exist, then call this tool again.");
    ready = true;
    const second = await p.request("tools/call", { name: "browser_navigate", arguments: {} });
    expect(second.result.content[0].text).toBe("called with --isolated --storage-state /s.json");
    expect(p.spawned).toEqual([["--isolated", "--storage-state", "/s.json"]]);
    await p.end();
  });

  it("sends the first tool call to the signed-in server, then forwards everything to it", async () => {
    const p = start(async () => ["--isolated", "--storage-state", "/s.json"]);
    await p.request("initialize", { protocolVersion: "2025-06-18" });
    const r = await p.request("tools/call", { name: "browser_navigate", arguments: {} });
    expect(r.result.content[0].text).toBe("called with --isolated --storage-state /s.json");
    expect((await p.request("tools/list")).result.tools.map((t: { name: string }) => t.name)).toEqual(["browser_navigate"]);
    expect(p.spawned).toEqual([["--isolated", "--storage-state", "/s.json"]]);
    await p.end();
    expect(p.killed).toEqual(["--isolated --storage-state /s.json"]);
  });
});
