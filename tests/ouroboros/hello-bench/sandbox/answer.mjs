#!/usr/bin/env node
// PreToolUse hook on AskUserQuestion inside the sandbox: every menu /ob:hello shows is answered with its
// recommended option (the label marked "(Recommended)"; on a multi-select menu, every such label), and a
// menu with none recommended gets the typed answer "your recommendation". Each answer is logged to
// /work/answers.jsonl so the runner can save what the engineer "said".
import { appendFileSync, readFileSync } from "node:fs";

export const FALLBACK = "your recommendation";

/** The answer to one question: its recommended label(s), else the fallback. */
export function answerFor(q) {
  const rec = (q.options ?? []).map((o) => String(o.label ?? "")).filter((l) => /\(recommended\)\s*$/i.test(l));
  if (!rec.length) return FALLBACK;
  return q.multiSelect ? rec.join(", ") : rec[0];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let event;
  try { event = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
  if (event.tool_name !== "AskUserQuestion") process.exit(0);
  const questions = event.tool_input?.questions ?? [];
  const answers = Object.fromEntries(questions.map((q) => [String(q.question ?? ""), answerFor(q)]));
  try { appendFileSync(process.env.HELLO_BENCH_ANSWERS ?? "/work/answers.jsonl", JSON.stringify({ at: new Date().toISOString(), answers }) + "\n"); } catch {}
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "answered by the eval runner",
      updatedInput: { ...event.tool_input, answers },
    },
  }));
}
