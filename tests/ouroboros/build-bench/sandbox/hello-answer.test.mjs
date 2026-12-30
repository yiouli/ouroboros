// The preset answers to /ob:hello's menus, asked with the menus' own words from its questions.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STAND_IN, answerFor } from "./hello-answer.mjs";

const text = readFileSync(new URL("../../../../plugins/ouroboros/skills/hello/references/questions.md", import.meta.url), "utf8");
const menu = (name) => {
  const t = text.match(new RegExp("```template " + name + "\\n([\\s\\S]*?)```"))[1];
  return { header: t.match(/^header: (.*)$/m)[1], multiSelect: /^multiSelect: true$/m.test(t), question: t.match(/^question: (.*)$/m)[1],
    options: [...t.matchAll(/^- (.+?): /gm)].map(([, label]) => ({ label })) };
};
for (const [name, answer] of Object.entries({
  "project-wide": "None of these", units: "<unit>, <unit>", activities: "Checks, Run", "heavy-work": "In the cloud, on Pixie", "pixie-sign-in": "Done",
  "sign-in": "Skip", credential: STAND_IN, "credential-found": STAND_IN, save: "Leave it open",
})) test(name, () => assert.equal(answerFor(menu(name)), answer));

test("a lane's own question takes its recommended option, else the typed answer", () => {
  assert.equal(answerFor({ options: [{ label: "A" }, { label: "B (Recommended)" }] }), "B (Recommended)");
  assert.equal(answerFor({ options: [{ label: "Replace it (Recommended)" }, { label: "Skip" }] }), "Replace it (Recommended)");
  assert.equal(answerFor({ options: [{ label: "A" }, { label: "B" }] }), "your recommendation");
});

test("Skip is only for what a person would have to do", () => {
  const answer = (...labels) => answerFor({ options: labels.map((label) => ({ label })) });
  assert.equal(answer("Done", "Skip"), "Skip");
  assert.equal(answer("Fix it now", "Skip"), "Skip");
  assert.equal(answer("Try Pixie once more", "Skip"), "Try Pixie once more");
  assert.equal(answer("Launch with more memory (Recommended)", "Launch at the same size", "Skip"), "Launch with more memory (Recommended)");
  assert.equal(answer("Sign in, so I can read the error (Recommended)", "Try a larger disk", "Skip"), "Try a larger disk");
});

test("a key or an account nobody has becomes a stand-in; a step on the engineer's own machine is skipped", () => {
  const answer = (question) => answerFor({ question, options: [{ label: "Done" }, { label: "Skip" }] });
  assert.equal(answer("So I can ask it a question, I need an OpenAI API key stored on Pixie. Run `pixie-env secret set OPENAI_API_KEY`, then pick Done."), STAND_IN);
  assert.equal(answer("So I can try it on a real pull request, I need a GitHub test account, separate from your own."), STAND_IN);
  assert.equal(answer("So I can work here when you are away, I need Claude Code signed in on this machine. Run `claude auth login`, then pick Done."), "Skip");
  assert.equal(answer("So I can keep past decisions, I need Docker on this machine."), "Skip");
});
