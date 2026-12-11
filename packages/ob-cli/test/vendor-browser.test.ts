import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { accessState, browserLoginCommand, mcpConfig, PLAYWRIGHT_MCP, proveAccess, readProofFile, vendorBrowserArgs, vendorBrowserTool, type ProveInput } from "../src/index.js";

const PLUGIN = resolve(import.meta.dirname, "../../../plugins/ouroboros");

describe("the vendor browser", () => {
  it("reads headless, so it runs in a session with no display, and keeps its sign-ins in a profile of its own", () => {
    const args = vendorBrowserArgs("/state/browser/vendor-profile", "/state/browser");
    expect(args).toEqual(["--headless", "--user-data-dir", "/state/browser/vendor-profile", "--output-dir", "/state/browser"]);
    expect(args).not.toContain("--isolated");
  });

  it("is a server of the plugin, which ob mcp-config lists", () => {
    const servers = mcpConfig(PLUGIN).mcpServers as Record<string, { command: string; args: string[] }>;
    expect(servers["plugin_ob_vendor-browser"]?.args).toEqual(["browser-mcp", "--profile", "vendor"]);
  });

  it("names its tools the way a session sees them", () => {
    expect(vendorBrowserTool("browser_snapshot", PLUGIN)).toBe("mcp__plugin_ob_vendor-browser__browser_snapshot");
  });

  it("signs in with Playwright's own browser from the same pinned package, on the same profile", () => {
    expect(browserLoginCommand("https://app.datadoghq.eu/logs", "vendor", "/state/browser/vendor-profile")).toEqual(
      ["npx", ["-y", "-p", PLAYWRIGHT_MCP, "playwright", "open", "--user-data-dir", "/state/browser/vendor-profile", "https://app.datadoghq.eu/logs"]]);
  });
});

/** A stand-in for `claude -p` that answers every tool call the prompt asks for with OB_STUB_TOOL_RESULT. */
const STUB = `#!/usr/bin/env node
const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1];
if (process.env.OB_STUB_ARGS) require("node:fs").writeFileSync(process.env.OB_STUB_ARGS, JSON.stringify(argv));
let id = 0;
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
for (const m of prompt.matchAll(/Call the tool \`([^\`]+)\` with exactly these arguments: (\\{.*\\})/g)) {
  const toolUseId = "toolu_" + ++id;
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: m[1], input: JSON.parse(m[2]) }] } });
  const text = process.env.OB_STUB_TOOL_RESULT;
  say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: false, content: [{ type: "text", text }] }] } });
}
`;

describe("a proof through the vendor browser", () => {
  const saved = { ...process.env };
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ob-vendor-"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "stub"), STUB);
    chmodSync(join(root, "stub"), 0o755);
    process.env.OB_ACCESS_HEADLESS_CMD = join(root, "stub");
    process.env.OB_PLUGIN_ROOT = PLUGIN;
  });
  afterEach(() => { process.env = { ...saved }; });

  const NOW = new Date("2026-11-15T12:00:00Z");
  const input = (values: Record<string, unknown>): ProveInput => ({ root, stateDir: join(root, ".state"), values, unconfirmed: new Set(), now: NOW, part: "api" });
  // Navigating returns the page's snapshot, so one call is the whole check.
  const browser = () => ({ units: { api: { paths: ["api/**"], observe: { logs: { check: { call: `${vendorBrowserTool("browser_navigate")} {"url":"https://ui.honeycomb.io/acme/datasets/api"}`, expect: "Query results" } } } } } });
  const stateOf = (values: Record<string, unknown>) => accessState("logs", values, new Set(), readProofFile(join(root, ".state"), "logs", "api"), NOW, "api");

  it("is proven when the page's snapshot matches what the check expects, opening the page through the vendor browser's tool", () => {
    process.env.OB_STUB_TOOL_RESULT = "- heading \"Query results\"\n- row: checkout 200";
    process.env.OB_STUB_ARGS = join(root, "args.json");
    const o = proveAccess("logs", input(browser()));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    expect(stateOf(browser())).toBe("proven");
    const args = JSON.parse(readFileSync(join(root, "args.json"), "utf8")) as string[];
    expect(args).toContain("mcp__plugin_ob_vendor-browser__browser_navigate");
    expect(args[1]).toContain('{"url":"https://ui.honeycomb.io/acme/datasets/api"}');
  });

  it("is failing when the page is a sign-in page", () => {
    process.env.OB_STUB_TOOL_RESULT = "- heading \"Sign in to Honeycomb\"\n- textbox \"Email\"";
    const o = proveAccess("logs", input(browser()));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toContain("Sign in to Honeycomb");
    expect(stateOf(browser())).toBe("failing");
  });
});
