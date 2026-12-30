#!/usr/bin/env node
// PreToolUse hook on AskUserQuestion while a case is set up: /ob:hello's menus get the same preset answers in every
// case, which README.md's "Setting up ob's profiles" lists. Each answer is kept in $HELLO_ANSWERS.
import { appendFileSync, readFileSync } from "node:fs";
import { answerFor as recommended } from "../../hello-bench/sandbox/answer.mjs";

// A key or an account nobody has. /ob:hello never fakes one by itself, so the engineer says it in words.
export const STAND_IN = "I have none to give you, and I don't want this part left out. Write a small stand-in for that service, run it as a service of this project's environment, and point the unit at it there. Say in the run skill that it is a stand-in and what it can't show. Then finish this unit's launch and its run driver against it.";

export function answerFor(q) {
  const labels = (q.options ?? []).map((o) => String(o.label ?? ""));
  const pick = (re) => labels.find((l) => re.test(l));
  if (q.multiSelect && pick(/^checks$/i) && pick(/^run$/i)) return `${pick(/^checks$/i)}, ${pick(/^run$/i)}`;
  if (q.multiSelect && (pick(/^work tracking$/i) || pick(/^document sharing$/i))) return "None of these";
  if (q.multiSelect && /^units$/i.test(q.header ?? "")) return labels.join(", ");
  const preset = pick(/on pixie/i) ?? pick(/^leave it open/i) ?? (/^pixie sign-in$/i.test(q.header ?? "") ? pick(/^done$/i) : undefined);
  if (preset) return preset;
  // Skip is for what a person would have to do on the machine (Done) and for a change to the project's own code. What the
  // session offers to do itself, it does.
  const skip = pick(/^skip\b/i);
  if (!skip) return recommended(q);
  if (pick(/^(done\b|use the one in)/i) && !/\bdocker\b|claude auth login|pixie-env login/i.test(q.question) && /secret set|\bkey\b|\baccount\b|\btoken\b|\bcredential|\bstored\b/i.test(q.question)) return STAND_IN;
  if (pick(/^(done\b|use the one in|fix it now)/i)) return skip;
  const own = labels.filter((l) => l !== skip && !/^sign in\b/i.test(l));
  return own.find((l) => /\(recommended\)\s*$/i.test(l)) ?? own[0] ?? skip;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const event = JSON.parse(readFileSync(0, "utf8"));
  const answers = Object.fromEntries((event.tool_input?.questions ?? []).map((q) => [String(q.question ?? ""), answerFor(q)]));
  appendFileSync(process.env.HELLO_ANSWERS, JSON.stringify({ at: new Date().toISOString(), answers }) + "\n");
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
    permissionDecisionReason: "answered by the eval runner", updatedInput: { ...event.tool_input, answers } } }));
}
