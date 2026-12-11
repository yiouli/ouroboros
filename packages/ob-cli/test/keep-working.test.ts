import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(__dirname, "..", "..", "..");
const SCRIPT = join(REPO, "plugins/ouroboros/hooks/keep-working.mjs");
const OB = join(REPO, "plugins/ouroboros/bin/ob");
const STATE = mkdtempSync(join(tmpdir(), "ob-keep-working-state-"));
/** Where the hook counts its blocks in a row, one folder for the whole run. */
const COUNTS = mkdtempSync(join(tmpdir(), "ob-keep-working-counts-"));

/** A git repo with a build in flight whose work record lists the session `build`, when given. */
function repo(build?: string): string {
  const r = mkdtempSync(join(tmpdir(), "ob-keep-working-"));
  execFileSync("git", ["init", "-q"], { cwd: r });
  mkdirSync(join(r, ".ouroboros"));
  writeFileSync(join(r, ".ouroboros/profile.yaml"), "schema_version: 7\n");
  if (build) ob(r, build, ["work", "start"]);
  return r;
}

function ob(cwd: string, session: string, args: string[]): void {
  execFileSync(OB, args, { cwd, env: { ...process.env, OB_STATE_HOME: STATE, CLAUDE_CODE_SESSION_ID: session }, stdio: "ignore" });
}

function run(p: Record<string, unknown>): string {
  const r = spawnSync("node", [SCRIPT], { input: JSON.stringify(p), env: { ...process.env, OB_STATE_HOME: STATE, OB_SELF: OB, OB_KEEP_WORKING_DIR: COUNTS }, encoding: "utf8" });
  expect(r.status).toBe(0);
  return r.stdout;
}

const decision = (out: string) => (out === "" ? null : JSON.parse(out));

/** Calls one work tool as the session `session`. */
function tool(cwd: string, session: string, name: string, args: Record<string, unknown>): void {
  execFileSync(OB, ["work-mcp"], { cwd, input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n", env: { ...process.env, OB_STATE_HOME: STATE, CLAUDE_CODE_SESSION_ID: session }, stdio: ["pipe", "ignore", "ignore"] });
}

/** GH-902's last message, where the build ended its turn with work it could do left. */
const GH902 = "Next I build the three code changes as stacked pull requests on top of #877. Nothing is built or merged yet.";

describe("keep-working", () => {
  it("blocks the stop and sends the build back to work while its record holds no blocker, whatever its last message says (teeth)", () => {
    const cwd = repo("s1");
    for (const message of [GH902, "Should the cache live in Redis or in Postgres?", ""]) {
      const out = decision(run({ hook_event_name: "Stop", session_id: "s1", cwd, last_assistant_message: message, stop_hook_active: false }));
      expect(out).toEqual({ decision: "block", reason: expect.stringContaining("Carry on with the work now") });
      expect(out.reason).toContain("work_block");
      expect(out.reason).not.toContain("AskUserQuestion");
    }
  });

  it("lets the stop through while the build has an open blocker, or is delivered (teeth)", () => {
    const blocked = repo("s5");
    tool(blocked, "s5", "work_block", { actions: "Sign in", why: "The proof needs it" });
    expect(run({ hook_event_name: "Stop", session_id: "s5", cwd: blocked, last_assistant_message: GH902 })).toBe("");
    const done = repo("s6");
    tool(done, "s6", "work_stage", { stage: "delivered" });
    expect(run({ hook_event_name: "Stop", session_id: "s6", cwd: done, last_assistant_message: GH902 })).toBe("");
  });

  it("blocks at most three times in a row, then lets the stop through, and counts again after a stop it let through (teeth)", () => {
    const cwd = repo("s7");
    const stop = (active: boolean) => decision(run({ hook_event_name: "Stop", session_id: "s7", cwd, last_assistant_message: GH902, stop_hook_active: active }));
    expect(stop(false)?.decision).toBe("block");
    expect(stop(true)?.decision).toBe("block");
    expect(stop(true)?.decision).toBe("block");
    expect(stop(true)).toBeNull();
    expect(stop(false)?.decision).toBe("block");
  });

  it("lets the stop through while a background task the build started still runs, and blocks once it ended (teeth)", () => {
    const cwd = repo("s12");
    const tx = join(mkdtempSync(join(tmpdir(), "ob-keep-working-tx-")), "t.jsonl");
    const started = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "started" }] }, toolUseResult: { backgroundTaskId: "b42" } };
    writeFileSync(tx, JSON.stringify(started) + "\n");
    const stop = () => decision(run({ hook_event_name: "Stop", session_id: "s12", cwd, transcript_path: tx, last_assistant_message: "Waiting on the checks." }));
    expect(stop()).toBeNull();
    const ended = { type: "queue-operation", operation: "enqueue", content: "<task-notification>\n<task-id>b42</task-id>\n<status>completed</status>\n</task-notification>" };
    writeFileSync(tx, [started, ended].map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(stop()?.decision).toBe("block");
  });

  it("reads the tasks still running from Claude Code's list, without the transcript, when Claude Code sends one (teeth)", () => {
    const cwd = repo("s13");
    const stop = (background_tasks: unknown[]) => decision(run({ hook_event_name: "Stop", session_id: "s13", cwd, transcript_path: "/no/such/transcript.jsonl", background_tasks, last_assistant_message: "Waiting." }));
    expect(stop([{ id: "b42", type: "shell", status: "running", description: "checks" }])).toBeNull();
    expect(stop([])?.decision).toBe("block");
  });

  it("lets the stop through for a session with no build in flight", () => {
    expect(run({ hook_event_name: "Stop", session_id: "other", cwd: repo("s8"), last_assistant_message: GH902 })).toBe("");
    expect(run({ hook_event_name: "Stop", session_id: "s9", cwd: repo(), last_assistant_message: GH902 })).toBe("");
  });

  it("adds the agent's reply at the end of the turn to the session's log, when the log was started", () => {
    const log = join(STATE, "sessions", "logged.jsonl");
    run({ hook_event_name: "Stop", session_id: "logged", cwd: repo(), last_assistant_message: "Before the log starts." });
    expect(existsSync(log)).toBe(false);
    mkdirSync(join(STATE, "sessions"), { recursive: true });
    writeFileSync(log, '{"owner":"Keep totals in cents."}\n');
    run({ hook_event_name: "Stop", session_id: "logged", cwd: repo(), last_assistant_message: "Totals are in cents now." });
    expect(readFileSync(log, "utf8")).toBe('{"owner":"Keep totals in cents."}\n{"agent":"Totals are in cents now."}\n');
  });

  it("is not run on a helper agent's stop", () => {
    const hooks = JSON.parse(readFileSync(join(REPO, "plugins/ouroboros/hooks/hooks.json"), "utf8")).hooks;
    expect(JSON.stringify(hooks.SubagentStop ?? [])).not.toContain("keep-working");
    expect(JSON.stringify(hooks.Stop)).toContain("keep-working");
  });
});
