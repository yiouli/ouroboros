// The menu hook, run as Claude Code runs it: with the menu on its standard input.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { replyOf, serveRequester } from "./requester.mjs";

const HOOK = fileURLToPath(new URL("../sandbox/answer.mjs", import.meta.url));
const questions = [{ question: "Which colour?", options: [{ label: "Red", description: "loud" }, { label: "Blue" }] }, { question: "Any tests?" }];
const ask = (...args) => new Promise((resolve) => {
  const hook = spawn(process.execPath, [HOOK, ...args], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  hook.stdout.on("data", (d) => (out += d));
  hook.on("close", () => resolve(JSON.parse(out).hookSpecificOutput.updatedInput));
  hook.stdin.end(JSON.stringify({ tool_name: "AskUserQuestion", tool_input: { questions } }));
});

test("without a requester every question gets the agent's recommendation", async () => {
  assert.deepEqual(await ask(), { questions, answers: { "Which colour?": "your recommendation", "Any tests?": "your recommendation" } });
});

test("a requester answers each question, and is asked again when it fails", async () => {
  const asked = [];
  let failures = 1;
  const port = await serveRequester(async (q) => { asked.push(q); if (failures-- > 0) throw new Error("busy"); return q.startsWith("Which") ? "Blue." : "your recommendation"; });
  assert.deepEqual((await ask(String(port))).answers, { "Which colour?": "Blue.", "Any tests?": "your recommendation" });
  assert.ok(asked.includes("Which colour?\n- Red: loud\n- Blue"));
});

test("only a settled question gets more than the agent's recommendation", () => {
  const open = { about: "where the tests go", kind: "question", point: 0, reply: "" }, settled = { about: "the colour", kind: "plan", point: 2, reply: "Blue." };
  const done = { about: "the size it built", kind: "plan", point: 1, reply: "Small." };
  assert.equal(replyOf({ parts: [open, open] }), "your recommendation");
  assert.equal(replyOf({ built: true, parts: [open, done] }), "your recommendation");
  assert.equal(replyOf({ parts: [open, settled] }), "Blue. On where the tests go: your recommendation.");
});
