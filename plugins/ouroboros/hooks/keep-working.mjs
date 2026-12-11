// keep-working: on Stop, adds the agent's reply to the session's log. On Stop of an ob build that is still in flight with no open blocker, the hook blocks the
// stop and sends the build back to work: the work record, not the build's last message, says whether
// it may stop. A build waiting on a background task it started stops: the task's completion notice
// starts its next turn. It blocks at most three stops in a row for one session; past that the stop goes
// through and the command center's supervisor takes over. Only in an ob session: one whose id a build in
// flight's work record lists. Any failure lets the stop through.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BLOCKS = 3;

/**
 * Whether a background task the session started still runs: a tool result that started one (a shell
 * run in the background, a background sub-agent, a monitor) with no completion notice or stop since,
 * as the command center reads it (GH-386).
 */
function backgroundRuns(path) {
  if (!path) return false;
  const running = new Set();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!/backgroundTaskId|async_launched|timeoutMs|task_id|task-notification/.test(line)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const r = e.type === "user" ? e.toolUseResult : undefined;
    if (r && typeof r === "object") {
      const started = typeof r.backgroundTaskId === "string" ? r.backgroundTaskId
        : r.status === "async_launched" && typeof r.agentId === "string" ? r.agentId
        : typeof r.taskId === "string" && "timeoutMs" in r ? r.taskId : null;
      if (started) running.add(started);
      if (typeof r.task_id === "string") running.delete(r.task_id);
    }
    if (e.type === "queue-operation" && e.operation === "enqueue" && typeof e.content === "string"
      && e.content.startsWith("<task-notification>") && e.content.includes("<status>")) {
      const ended = /<task-id>([^<]+)<\/task-id>/.exec(e.content)?.[1];
      if (ended) running.delete(ended);
    }
  }
  return running.size > 0;
}

const CONTINUE = "keep-working: your build isn't done and its work record holds no hard blocker. Carry on with the work now. If something only the owner can do or approve stops you, or a question only the owner can answer, call work_block with what they do and why, then stop. Any other question is yours to decide: take the best option and carry on.";

try {
  const p = JSON.parse(readFileSync(0, "utf8"));
  const session = String(p.session_id ?? "");
  if (!session) process.exit(0);
  // The agent's reply at the end of the turn goes to the session's log, which ingestion reads; ob's
  // UserPromptSubmit hook starts the log when the project's context graph is set up (sessionLog in hooks.ts).
  const log = join(process.env.OB_STATE_HOME ?? join(homedir(), ".ouroboros"), "sessions", `${session.replace(/[^\w-]/g, "_")}.jsonl`);
  if (typeof p.last_assistant_message === "string" && p.last_assistant_message.trim() && existsSync(log)) {
    try { appendFileSync(log, JSON.stringify({ agent: p.last_assistant_message.trim() }) + "\n"); } catch { /* never fail a stop */ }
  }
  const ob = process.env.OB_SELF || join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "ob");
  // Throws when the session has no build in flight: a delivered or abandoned build isn't in flight.
  const rec = JSON.parse(execFileSync(ob, ["work", "session", session], { cwd: p.cwd || process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString());
  if ((rec.blockers ?? []).some((b) => b.cleared_at === null)) process.exit(0);
  // Claude Code lists the tasks still in flight; an older one that doesn't means reading the transcript.
  if (Array.isArray(p.background_tasks) ? p.background_tasks.length > 0 : backgroundRuns(p.transcript_path)) process.exit(0);

  const dir = process.env.OB_KEEP_WORKING_DIR || join(tmpdir(), "ob-keep-working");
  mkdirSync(dir, { recursive: true });
  const countFile = join(dir, `${session.replace(/[^\w-]/g, "_")}.count`);
  let count = 0;
  try { count = Number(readFileSync(countFile, "utf8")) || 0; } catch { /* first stop */ }
  // A stop that isn't a stop hook's continuation starts a new run of blocks.
  if (!p.stop_hook_active) count = 0;
  if (count >= MAX_BLOCKS) { writeFileSync(countFile, "0"); process.exit(0); }
  writeFileSync(countFile, String(count + 1));
  process.stdout.write(JSON.stringify({ decision: "block", reason: CONTINUE }));
} catch { /* never fail a stop */ }
