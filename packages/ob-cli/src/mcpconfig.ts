/**
 * `ob mcp-config`: the plugin's MCP servers as an --mcp-config file, for sessions launched with
 * --strict-mcp-config (such as slack-relay's). Under that flag a plugin loads but its servers do
 * not, so each server is re-keyed plugin_<plugin>_<server>, which keeps every tool's name
 * mcp__plugin_<plugin>_<server>__<tool>. The S1 spike proved that keying.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ProfileError } from "./profile.js";

/** The plugin directory: OB_PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT, else the parent of bin/ob. */
export function pluginRoot(env = process.env, argv1 = process.argv[1] ?? ""): string {
  return env.OB_PLUGIN_ROOT ?? env.CLAUDE_PLUGIN_ROOT ?? dirname(dirname(resolve(argv1)));
}

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");

/** A plugin server's tool as a session names it: mcp__plugin_<plugin>_<server>__<tool>. */
export function pluginServerTool(server: string, tool: string, root = pluginRoot()): string {
  const name = (JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { name?: string }).name ?? "ob";
  return `mcp__plugin_${sanitize(name)}_${sanitize(server)}__${tool}`;
}

export function mcpConfig(root = pluginRoot()): { mcpServers: Record<string, unknown> } {
  const manifest = join(root, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) throw new ProfileError(`no plugin manifest at ${manifest}`);
  const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name;
  if (!name) throw new ProfileError(`${manifest} has no name`);
  const mcp = join(root, ".mcp.json");
  const servers = existsSync(mcp) ? ((JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {}) : {};
  const text = JSON.stringify(servers).replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replaceAll("\\", "\\\\"));
  const resolved = JSON.parse(text) as Record<string, unknown>;
  return { mcpServers: Object.fromEntries(Object.entries(resolved).map(([k, v]) => [`plugin_${sanitize(name)}_${sanitize(k)}`, v])) };
}
