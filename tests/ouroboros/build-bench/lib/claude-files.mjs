// Runs one headless Claude Code call over a folder of files, with only read tools, and returns
// its structured output. Used by the checklist maker and the grader, whose inputs (diffs of up to
// tens of thousands of lines) are too large to paste into a prompt.
import { spawn } from "node:child_process";

export function askOverFiles({ dir, prompt, schema, model = "claude-opus-5-5", effort = "medium", timeoutMin = 30 }) {
  // No user settings (no plugins or hooks), no MCP, no saved session, and none of this session's
  // CLAUDE* variables. The subscription token stays, since that is how a hosted run signs in.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CODE_OAUTH_TOKEN"));
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "--setting-sources", "", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--no-session-persistence",
      "--model", model, "--effort", effort, "--output-format", "json", "--json-schema", JSON.stringify(schema)],
      { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMin * 60_000);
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
