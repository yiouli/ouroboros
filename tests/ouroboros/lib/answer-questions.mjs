#!/usr/bin/env node
// The eval drivers' question answerer: a PreToolUse hook on AskUserQuestion that answers each
// question headlessly, so a session the driver runs never waits on a menu. It answers from the
// scenario's answers, a JSON list read from the file $OB_EVAL_ANSWERS names:
//   [{ "match": "<regular expression over the question>", "pick": "<option label>" | ["<label>", ...] | { "type": "<text>" } }]
// The first entry whose match finds the question wins, and a list answers a multi-select with its
// labels joined by ", ", the way Claude Code answers one; a question no entry matches gets the option
// marked "(Recommended)", else the first option. The hook allows the call with the questions and
// their answers in updatedInput, which Claude Code returns to the model as the person's answers.
import { readFileSync } from "node:fs";

let event;
try { event = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
if (event.tool_name !== "AskUserQuestion") process.exit(0);

let entries = [];
try { if (process.env.OB_EVAL_ANSWERS) entries = JSON.parse(readFileSync(process.env.OB_EVAL_ANSWERS, "utf8")); } catch { entries = []; }

/** The answer to one question: a matching entry's pick, else its recommended option, else its first. */
function answerFor(q, list = entries) {
  const text = String(q.question ?? "");
  for (const e of list) {
    if (!new RegExp(e.match, "i").test(text)) continue;
    if (Array.isArray(e.pick)) return e.pick.map(String).join(", ");
    return typeof e.pick === "string" ? e.pick : String(e.pick?.type ?? "");
  }
  const labels = (q.options ?? []).map((o) => String(o.label ?? ""));
  return labels.find((l) => /\(Recommended\)/i.test(l)) ?? labels[0] ?? "";
}

const questions = event.tool_input?.questions ?? [];
const answers = Object.fromEntries(questions.map((q) => [String(q.question ?? ""), answerFor(q)]));
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    permissionDecisionReason: "answered by the eval driver",
    updatedInput: { ...event.tool_input, answers },
  },
}));
