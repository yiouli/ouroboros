import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requirementsJudge, type ClaudeRunner } from "../src/index.js";
import * as exported from "../src/index.js";

// No test starts a real session: every model call goes through an injected runner.

/** A runner that records each call and answers with `reply(args, input)`'s text as claude's JSON result. */
function fake(reply: (args: string[], input: string) => string | undefined = () => "{}") {
  const calls: { args: string[]; input: string; cwd?: string; timeoutMs: number; env: NodeJS.ProcessEnv }[] = [];
  const runner: ClaudeRunner = (args, o) => {
    calls.push({ args, ...o });
    const r = reply(args, o.input);
    return r === undefined ? { ok: false, stdout: "" } : { ok: true, stdout: JSON.stringify({ type: "result", result: r }) };
  };
  return { runner, calls };
}

const ctx = (out: string) => (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string; hookEventName: string } }).hookSpecificOutput;


describe("the reader of a session file", () => {
  type SessionEntry = Record<string, unknown>;
  const { entries, userText } = exported as unknown as { entries: (transcript: string, keep?: (line: string) => boolean) => SessionEntry[]; userText: (e: SessionEntry) => string };
  const session = (lines: (SessionEntry | string)[]) => {
    const t = join(mkdtempSync(join(tmpdir(), "ob-session-t-")), "s.jsonl");
    writeFileSync(t, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
    return t;
  };

  it("reads each line of the file as one entry, with every field Claude Code wrote, and skips a line that is no JSON", () => {
    const typed = { type: "user", uuid: "u-1", timestamp: "2026-05-02T09:12:44.118Z", turnOrigin: "human", message: { role: "user", content: "Show twenty items a page." } };
    const t = session([typed, "not json", "", { type: "assistant", uuid: "a-1", message: { content: [{ type: "text", text: "Twenty it is." }] } }]);
    expect(entries(t)).toEqual([typed, { type: "assistant", uuid: "a-1", message: { content: [{ type: "text", text: "Twenty it is." }] } }]);
    expect(entries(join(t, "gone"))).toEqual([]);
    expect(entries("")).toEqual([]);
  });
  it("parses only the lines a filter keeps", () => {
    const t = session([{ type: "user", uuid: "u-1", message: { content: "Show twenty items a page." } }, { type: "user", uuid: "u-2", message: { content: "Hide an item with no price." } }, "twenty, and not json"]);
    const seen: string[] = [];
    expect(entries(t, (line) => { seen.push(line); return line.includes("twenty"); }).map((e) => e.uuid)).toEqual(["u-1"]);
    expect(seen).toHaveLength(4);
  });
  it("gives what a person typed in a user entry, a slash command as typed, and nothing for what Claude Code wrote there", () => {
    expect(userText({ type: "user", message: { content: "Show twenty items a page." } })).toBe("Show twenty items a page.");
    expect(userText({ type: "user", message: { content: [{ type: "text", text: "Show twenty" }, { type: "image", source: {} }, { type: "text", text: "items a page." }] } })).toBe("Show twenty\nitems a page.");
    expect(userText({ type: "user", message: { content: "<command-message>ob:build</command-message>\n<command-name>/ob:build</command-name>\n<command-args>ship the shelf</command-args>" } })).toBe("/ob:build ship the shelf");
    expect(userText({ type: "user", isMeta: true, message: { content: "A hook's feedback." } })).toBe("");
    expect(userText({ type: "user", isCompactSummary: true, turnOrigin: "human", message: { content: "A summary of the session." } })).toBe("");
    expect(userText({ type: "user", message: { content: [{ type: "tool_result", content: "12 passed", tool_use_id: "toolu_1" }] } })).toBe("");
    expect(userText({ type: "user", message: {} })).toBe("");
  });
});

// The requirements judge (docs/request-confirmation, "The judge"): the same model call answers
// whether the owner's message states or changes requirements, seeing the agent's reply before it.
describe("the requirements judge", () => {
  const JUDGE = "Requirements: this message states or changes product or solution requirements.";
  const exchange = (reply: string) => {
    const t = join(mkdtempSync(join(tmpdir(), "ob-judge-t-")), "s.jsonl");
    writeFileSync(t, [
      { type: "user", message: { role: "user", content: "earlier request" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }] } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    return t;
  };
  const typed = (text: string, reply = "1. Catch-up shows the last 50 messages. 2. Thread replies pass to the session.") =>
    ({ hook_event_name: "UserPromptSubmit", prompt: text, session_id: "s", transcript_path: exchange(reply) });

  it("reads only the last 2 MB of a long transcript for the reply before the message (teeth)", () => {
    // A 2.4 MB reply early in the turn, then the reply at its end: only the end is read.
    const t = exchange("EARLY ".repeat(400_000));
    appendFileSync(t, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Catch-up shows the last 50 messages." }] } }) + "\n");
    const m = fake(() => '{"requirements":false}');
    requirementsJudge({ hook_event_name: "UserPromptSubmit", prompt: "refuse thread replies in the channel", session_id: "s", transcript_path: t }, { runner: m.runner, env: {} });
    expect(m.calls[0]!.input).toContain("Catch-up shows the last 50 messages.");
    expect(m.calls[0]!.input).not.toContain("EARLY");
  });

  it("adds the judge's line when the model says the message carries requirements, asking a small model within 12 seconds, nested", () => {
    const m = fake(() => '{"requirements":true}');
    const c = ctx(requirementsJudge(typed("#2 is wrong: refuse thread replies and say send it in the channel"), { runner: m.runner, env: {} }).stdout!);
    expect(c.additionalContext).toContain(JUDGE);
    expect(c.additionalContext).toContain("Load ob:z-communication-confirm-request with the Skill tool");
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]!.args).toEqual(["-p", "--model", "haiku", "--output-format", "json"]);
    expect(m.calls[0]!.timeoutMs).toBe(12_000);
    expect(m.calls[0]!.env.OB_NESTED).toBe("1");
  });
  it("shows the model the agent's reply before the message and what a requirement is, and neither under OB_JUDGE_BARE (teeth)", () => {
    const m = fake(() => '{"requirements":false}');
    requirementsJudge(typed("#2 is wrong, refuse them"), { runner: m.runner, env: {} });
    expect(m.calls[0]!.input).toContain("Thread replies pass to the session.");
    expect(m.calls[0]!.input).toContain("#2 is wrong, refuse them");
    expect(m.calls[0]!.input).toContain("what the product or the\nsolution being built must do");
    requirementsJudge(typed("#2 is wrong, refuse them"), { runner: m.runner, env: { OB_JUDGE_BARE: "1" } });
    expect(m.calls[1]!.input).not.toContain("Thread replies pass to the session.");
    expect(m.calls[1]!.input).not.toContain("must do");
  });
  it("skips the model for a short reply or an acknowledgement", () => {
    const m = fake(() => '{"requirements":true}');
    for (const text of ["ok", "go ahead!", "ship"]) expect(requirementsJudge(typed(text), { runner: m.runner, env: {} }).stdout).toBeUndefined();
    expect(m.calls).toHaveLength(0);
  });
  it("adds nothing when the model says no or the call fails", () => {
    expect(requirementsJudge(typed("is CI running on the stack yet?"), { runner: fake(() => '{"requirements":false}').runner, env: {} }).stdout).toBeUndefined();
    expect(requirementsJudge(typed("is CI running on the stack yet?"), { runner: fake(() => undefined).runner, env: {} }).stdout).toBeUndefined();
  });
  it("judges nothing for a message that starts with a slash command, which runs its own confirmation", () => {
    const m = fake(() => '{"requirements":true}');
    for (const text of ["/ob:build GH-425", "  /ob:fix the login page drops the session"]) {
      const out = requirementsJudge(typed(text), { runner: m.runner, env: {} }).stdout;
      expect(out ?? "").not.toContain(JUDGE);
    }
  });
  it("judges nothing for a subagent's brief or at session start", () => {
    const m = fake(() => '{"requirements":true}');
    for (const event of ["SubagentStart", "SessionStart"]) {
      const out = requirementsJudge({ hook_event_name: event, prompt: "Review the design: refuse thread replies", session_id: "s" }, { runner: m.runner, env: {} }).stdout;
      expect(out ?? "").not.toContain(JUDGE);
    }
  });
});
