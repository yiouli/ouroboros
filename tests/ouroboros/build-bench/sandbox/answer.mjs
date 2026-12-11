#!/usr/bin/env node
// PreToolUse hook on AskUserQuestion inside the sandbox: every question the agent asks is answered
// "your recommendation", as a typed answer, so the session never waits on a menu.
import { readFileSync } from "node:fs";

let event;
try { event = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
if (event.tool_name !== "AskUserQuestion") process.exit(0);
const questions = event.tool_input?.questions ?? [];
const answers = Object.fromEntries(questions.map((q) => [String(q.question ?? ""), "your recommendation"]));
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    permissionDecisionReason: "answered by the eval runner",
    updatedInput: { ...event.tool_input, answers },
  },
}));
