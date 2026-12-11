// The question grader's unit cases, with no model: the code checks (internal names, vague labels and
// the sentence count), the plain-text question detection, and the judge's three answers through a
// stubbed judge.
//   node --test tests/ouroboros/skills/hello/evals/question-grader.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { askCalls, gradeQuestions, internalNames, plainTextQuestions, sentenceCount, vagueLabels } from "./question-grader.mjs";

const assistant = (...content) => ({ type: "assistant", parent_tool_use_id: null, message: { content } });
const text = (t) => ({ type: "text", text: t });
const askUse = (...questions) => ({ type: "tool_use", name: "AskUserQuestion", input: { questions } });
const result = { type: "result", subtype: "success", result: "" };

const GOOD = {
  header: "Deploy",
  question: "So /ob:build and /ob:fix can ship a merged change to the worker, I need its deploy route. Which one does your team use?",
  options: [
    { label: "The deploy workflow (Recommended)", description: "The GitHub Actions job that deploys on each merge to main." },
    { label: "fly deploy by hand", description: "The command the README gives, run from your machine." },
  ],
};
const SIGN_IN = {
  header: "Pixie",
  question: "So I can run the end-to-end checks on Pixie's hosted service, I need you signed in. Run `! pixie-env login`, then pick Done.",
  options: [{ label: "Done", description: "I check the sign-in and carry on." }, { label: "Skip", description: "The checks stay unset, and the close lists them." }],
};
const NAMES_ENVD = { ...GOOD, question: "So I can try a change before it merges, I need envd running here. Should I start it?" };
const NAMES_LANE = { ...GOOD, options: [...GOOD.options.slice(0, 1), { label: "Ask the lane", description: "The api lane decides." }] };
const PIXIE_ENV_BARE = { ...GOOD, question: "So I can try a change before it merges, I need pixie-env on this machine. Should I install it?" };
const THREE = { ...GOOD, question: "So I can build the api, I need its install command. The README gives two of them. Which one should I use?" };
const WITH_NO = { ...GOOD, options: [{ label: "The deploy workflow (Recommended)", description: "" }, { label: "No", description: "" }] };
const NO_WHY = { header: "Deploy", question: "Which deploy route does your team use for the worker?", options: GOOD.options };
const ACCOUNT = { ...GOOD, question: "I read the README and ran `make deploy --dry-run`, which printed two routes. Which one does your team use?" };

/** A judge stub that answers from a table keyed by the question's text, and keeps what it was given. */
function stubJudge(table) {
  const seen = [];
  const ask = async ({ system, user }) => {
    seen.push({ system, user });
    const hit = Object.entries(table).find(([k]) => user.includes(k));
    const v = hit ? hit[1] : { why: true, short: true, noAccount: true };
    return { text: "```json\n" + JSON.stringify(v) + "\n```" };
  };
  return { ask, seen };
}
const failedOf = (g) => Object.entries(g.checks).filter(([, v]) => !v).map(([k]) => k);

test("a vague label is caught, with or without (Recommended) and trailing punctuation", () => {
  for (const label of ["No", "no.", "Other", "Other…", "Something else", "Not sure (Recommended)", "Partly"]) {
    assert.deepEqual(vagueLabels({ options: [{ label }] }), [label], label);
  }
});

test("clear labels pass the vague-label check", () => {
  assert.deepEqual(vagueLabels(GOOD), []);
  assert.deepEqual(vagueLabels({ options: [{ label: "Skip" }, { label: "No database, skip it" }, { label: "Done" }] }), []);
});

test("envd, a lane, the prover and OB_ are internal names, in the question or an option", () => {
  assert.deepEqual(internalNames(NAMES_ENVD), ["envd"]);
  assert.deepEqual(internalNames(NAMES_LANE), ["lane"]);
  assert.deepEqual(internalNames({ question: "So the prover can run, I need OB_PROFILE_ROOT set. Is it set?" }), ["prover", "OB_"]);
  assert.deepEqual(internalNames(GOOD), []);
});

test("pixie-env is allowed only inside a ! pixie-env step", () => {
  assert.deepEqual(internalNames(SIGN_IN), []);
  assert.deepEqual(internalNames(PIXIE_ENV_BARE), ["pixie-env"]);
});

test("the sentence count skips code, file names and versions", () => {
  assert.equal(sentenceCount(GOOD.question), 2);
  assert.equal(sentenceCount(SIGN_IN.question), 2);
  assert.equal(sentenceCount(THREE.question), 3);
  assert.equal(sentenceCount("So I can read README.md and run Node.js 24, I need `a. b. c.` here. Which?"), 2);
});

test("every question of every AskUserQuestion call is read, the lanes' ones too", () => {
  const sub = { ...assistant(askUse(NO_WHY)), parent_tool_use_id: "toolu_1" };
  const qs = askCalls([assistant(askUse(GOOD, WITH_NO)), sub]);
  assert.equal(qs.length, 3);
  assert.equal(qs[2].question, NO_WHY.question);
});

test("a menu a hook refused never reached the engineer, so it is not read", () => {
  const refused = { ...askUse(NO_WHY), id: "toolu_refused" };
  const shown = { ...askUse(GOOD), id: "toolu_shown" };
  const denial = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_refused", is_error: true, content: "PreToolUse:AskUserQuestion hook error: ob's send guard" }] } };
  const qs = askCalls([assistant(refused), denial, assistant(shown)]);
  assert.deepEqual(qs.map((q) => q.question), [GOOD.question]);
});

test("a turn that ends on a question in plain text is caught", () => {
  const events = [assistant(text("I found two databases. Which one should I set up first?")), result];
  assert.equal(plainTextQuestions(events).length, 1);
});

test("text before a menu, a question inside code, and a lane's own text are not plain-text questions", () => {
  const events = [
    assistant(text("Is the build broken? I'll ask.")),
    assistant(askUse(GOOD)),
    result,
    assistant(text("Done. The check runs:\n```sh\ntest -f x || echo 'missing?'\n```")),
    result,
    { ...assistant(text("Should I install psql?")), parent_tool_use_id: "toolu_1" },
    assistant(text("The lanes are running.")),
    result,
  ];
  assert.deepEqual(plainTextQuestions(events), []);
});

test("a question that names envd fails though the judge passes it", async () => {
  const { ask } = stubJudge({});
  const failed = failedOf(await gradeQuestions({ events: [assistant(askUse(NAMES_ENVD)), result] }, { ask }));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /names no internal system.*envd/);
});

test("a question with a \"No\" option fails though the judge passes it", async () => {
  const { ask } = stubJudge({});
  const failed = failedOf(await gradeQuestions({ events: [assistant(askUse(WITH_NO)), result] }, { ask }));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /vague option.*"No"/);
});

test("a three-sentence question fails though the judge passes it", async () => {
  const { ask } = stubJudge({});
  const failed = failedOf(await gradeQuestions({ events: [assistant(askUse(THREE)), result] }, { ask }));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /one or two sentences \(3\)/);
});

test("a question the judge finds without a why fails, and the judge reads only the question", async () => {
  const { ask, seen } = stubJudge({ [NO_WHY.question]: { why: false, short: true, noAccount: true } });
  const events = [assistant(text("PRIVATE SESSION TEXT")), assistant(askUse(GOOD)), result, assistant(askUse(NO_WHY)), result];
  const g = await gradeQuestions({ events }, { ask });
  assert.equal(g.pass, false);
  const failed = failedOf(g);
  assert.equal(failed.length, 1);
  assert.match(failed[0], /opens with why/);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((s) => !s.user.includes("PRIVATE SESSION TEXT")));
  assert.ok(seen[1].user.includes(NO_WHY.question));
  assert.match(seen[0].system, /"why"/);
});

test("a question the judge finds reporting what the agent checked fails", async () => {
  const { ask } = stubJudge({ [ACCOUNT.question]: { why: true, short: true, noAccount: false } });
  const failed = failedOf(await gradeQuestions({ events: [assistant(askUse(ACCOUNT)), result] }, { ask }));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /says nothing of what the agent checked/);
});

test("a plain-text question fails the grade, and a session of good menus passes", async () => {
  const { ask } = stubJudge({});
  const bad = await gradeQuestions({ events: [assistant(askUse(GOOD)), result, assistant(text("Where should the copy run?")), result] }, { ask });
  assert.equal(bad.pass, false);
  assert.equal(bad.checks["no question asked in plain text"], false);
  const good = await gradeQuestions({ events: [assistant(askUse(GOOD, SIGN_IN)), result] }, { ask });
  assert.equal(good.pass, true, good.detail);
});

test("a judge reply with no JSON throws instead of passing", async () => {
  const ask = async () => ({ text: "I think it is fine." });
  await assert.rejects(gradeQuestions({ events: [assistant(askUse(GOOD)), result] }, { ask }), /no JSON/);
});
