import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpConfig, pluginRoot } from "../src/index.js";

function plugin(mcp: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "ob-plugin-"));
  mkdirSync(join(root, ".claude-plugin"));
  writeFileSync(join(root, ".claude-plugin/plugin.json"), JSON.stringify({ name: "ob" }));
  if (mcp) writeFileSync(join(root, ".mcp.json"), JSON.stringify(mcp));
  return root;
}

describe("mcp-config", () => {
  it("re-keys each server plugin_<plugin>_<server>, the keying the S1 spike proved keeps tool names", () => {
    const root = plugin({ mcpServers: { "pixie-env": { command: "pixie-env-mcp" }, engine: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/x.js"] } } });
    expect(mcpConfig(root)).toEqual({
      mcpServers: {
        "plugin_ob_pixie-env": { command: "pixie-env-mcp" },
        plugin_ob_engine: { command: "node", args: [`${root}/x.js`] },
      },
    });
  });

  it("is empty for a plugin with no servers", () => expect(mcpConfig(plugin(undefined))).toEqual({ mcpServers: {} }));

  it("finds the plugin from the bin's location", () => expect(pluginRoot({}, "/x/plugins/ouroboros/bin/ob")).toBe("/x/plugins/ouroboros"));

  it("starts only the vendor and test browsers, the work tools and the context lookup, through ob", () => {
    const real = JSON.parse(readFileSync(join(__dirname, "../../../plugins/ouroboros/.mcp.json"), "utf8")).mcpServers;
    expect(real).toEqual({
      "vendor-browser": { command: "${CLAUDE_PLUGIN_ROOT}/bin/ob", args: ["browser-mcp", "--profile", "vendor"] },
      "test-browser": { command: "${CLAUDE_PLUGIN_ROOT}/bin/ob", args: ["browser-mcp", "--profile", "test"] },
      work: { command: "${CLAUDE_PLUGIN_ROOT}/bin/ob", args: ["work-mcp"] },
      context: { command: "${CLAUDE_PLUGIN_ROOT}/bin/ob", args: ["context-mcp"] },
    });
  });
});
