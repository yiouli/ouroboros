// One small model call: plain headless Claude Code with no user settings (so no plugins or hooks), no tools, no MCP, no
// saved session, and none of this session's CLAUDE* variables. The subscription token stays: in the hosted environment it
// is how the call signs in. Resolves with the answer in the schema's shape, and its cost.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

export function askModel({ model, schema, prompt }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CODE_OAUTH_TOKEN"));
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--no-session-persistence",
      "--model", model, "--effort", "low", "--output-format", "json", "--json-schema", JSON.stringify(schema)],
      { cwd: tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("exit", () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out);
        if (r.is_error || !r.structured_output) throw new Error(r.result || "no structured output");
        resolve({ ...r.structured_output, cost: r.total_cost_usd ?? 0 });
      } catch (e) { reject(new Error(`${e.message} ${err.slice(0, 300)}`)); }
    });
    child.stdin.end(prompt);
  });
}
