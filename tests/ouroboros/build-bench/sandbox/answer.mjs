#!/usr/bin/env node
// PreToolUse hook on AskUserQuestion inside the sandbox: every question the agent asks is answered as a typed answer,
// so the session never waits on a menu. The answer is "your recommendation", unless a port is given: then the case's
// requester (lib/requester.mjs) answers there.
//   node answer.mjs [<port>]
import { readFileSync } from "node:fs";

let event;
try { event = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
if (event.tool_name !== "AskUserQuestion") process.exit(0);
const questions = event.tool_input?.questions ?? [], port = process.argv[2];

async function fromRequester() {
  for (let i = 1; ; i++) {
    const r = await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: JSON.stringify(questions) });
    if (r.ok) return r.json();
    if (i === 3) throw new Error(`the requester did not answer: ${await r.text()}`);
  }
}
const answers = port ? await fromRequester() : Object.fromEntries(questions.map((q) => [String(q.question ?? ""), "your recommendation"]));
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    permissionDecisionReason: "answered by the eval runner",
    updatedInput: { ...event.tool_input, answers },
  },
}));
