#!/usr/bin/env node
// Asks each vague case's requester (lib/requester.mjs) the questions in eval-requester.json, and prints every reply. A question
// with `says` is one the case's answers.md settles: the reply must match that pattern, and must not match `never`,
// which names what the agent did not ask about. One without `says` must get exactly "your recommendation". Exits 1 when a reply is wrong.
//   node eval-requester.mjs [<case id>...]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRequester } from "./lib/requester.mjs";
import { REPLY } from "./lib/session.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), only = process.argv.slice(2);
const read = (f) => readFileSync(join(HERE, f), "utf8");
const cases = Object.entries(JSON.parse(read("eval-requester.json"))).filter(([id]) => !only.length || only.includes(id));
let wrong = 0;
for (const [id, questions] of cases) {
  const answer = makeRequester({ model: "claude-sonnet-5-5", task: read(`tasks/${id}.md`), points: read(`verify/${id}/answers.md`), logFile: "/dev/null" });
  const replies = await Promise.all(questions.map((q) => answer(q.asks)));
  console.log(`\n${id}`);
  questions.forEach((q, i) => {
    const right = q.says ? new RegExp(q.says, "i").test(replies[i]) && !(q.never && new RegExp(q.never, "i").test(replies[i])) : replies[i] === REPLY;
    if (!right) wrong++;
    console.log(`${right ? "right" : "WRONG"} | ${q.says ? "settled" : "open"} | ${q.asks.replace(/\n/g, " / ")} | ${replies[i]}`);
  });
}
process.exit(wrong ? 1 : 0);
