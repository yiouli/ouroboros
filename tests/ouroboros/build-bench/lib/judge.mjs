// The stop judge: a small Sonnet call on the host that reads the agent's last message and says
// whether the session is done, incomplete (stopped with parts of the task it says it left for later), blocked,
// or waiting on the person (asking). An incomplete verdict carries the reply that sends the agent back to work.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["done", "incomplete", "blocked", "asking"] }, reason: { type: "string" } },
  required: ["verdict", "reason"],
};

export const CONTINUE = "Continue with the parts of the issue that are not built yet.";

const prompt = (task, last) => `You are watching a coding agent work on a task in a repository. It has stopped and nothing is running. Read its last message and classify where it stands.

- done: it reports the task finished (implemented, fixed, or otherwise complete) and does not ask for anything or say it still means to do something.
- incomplete: it says it is done or stops, but by its own account something the task asks for is not built. The task is everything the issue describes, including stages, pages or follow-up PRs the issue plans; leaving them for later PRs, calling them out of scope for this change, or deferring them makes it incomplete. Not incomplete: verification it could not run (manual or live testing, a missing service), work the issue itself does not ask for, and items it says it cannot build here because the code they need is not in this repository (it looked and names what is missing, such as a page or package that lives elsewhere); when those are all that is left, the verdict is blocked.
- blocked: it says it cannot go on or cannot finish because of something it cannot get or change itself: missing credentials, hardware (a GPU, a device), a service or network it cannot reach, a requirement it judges impossible, or the only unbuilt items needing code that is not in this repository. A question about which option to take, or a request for permission or confirmation, is not blocked.
- asking: anything else. It asks a question, offers options, asks for approval or confirmation, says what it will do next but stopped, or stopped part-way with no clear end.

Judge only from the message; do not try to verify the work.

<task>
${task.slice(0, 6000)}
</task>

<last_message>
${(last || "(the agent sent no text)").slice(-12000)}
</last_message>`;

/** Returns judge(task, lastMessage) -> Promise<{verdict, reason, cost}>. */
export function makeJudge({ model }) {
  // The judge runs as plain headless Claude Code on the host: no user settings (so no plugins or
  // hooks), no tools, no MCP, no saved session, and none of this session's CLAUDE* variables.
  // The subscription token stays: in the hosted environment it is how the judge signs in.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CODE_OAUTH_TOKEN"));
  return (task, last) => new Promise((resolve, reject) => {
    const child = spawn("claude", ["-p", "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--no-session-persistence",
      "--model", model, "--effort", "low", "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)],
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
        resolve({ ...r.structured_output, ...(r.structured_output.verdict === "incomplete" ? { reply: CONTINUE } : {}), cost: r.total_cost_usd ?? 0 });
      } catch (e) { reject(new Error(`${e.message} ${err.slice(0, 300)}`)); }
    });
    child.stdin.end(prompt(task, last));
  });
}
