// Which of a setup's units have nothing to run, read from the menus /ob:hello showed (profile.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { judged } from "./profile.mjs";

const menu = (unit, ...labels) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "AskUserQuestion", input: { questions: [
  { question: `What should I set up for ${unit}?`, multiSelect: true, options: labels.map((label) => ({ label })) }] } }] } });
const none = { proven: false, steps: [], why: "the setup recorded no launch and driver for it" };
const ok = { proven: true, steps: [{ step: "run.launch", code: 0 }] };

test("a unit whose menu offers no Run doesn't count against the setup, and one that offered it does", () => {
  const stream = [menu("lib", "Checks", "Deploy"), menu("app", "Checks", "Run")].join("\n");
  const good = judged({ proven: false, units: { lib: { ...none }, app: ok } }, stream);
  assert.equal(good.proven, true);
  assert.equal(good.units.lib.nothing_to_run, true);
  assert.equal(good.units.lib.why, undefined);
  assert.equal(judged({ proven: false, units: { lib: ok, app: none } }, stream).proven, false);
  assert.equal(judged({ proven: false, units: { lib: none } }, stream).proven, false, "a setup that runs nothing proves nothing");
});

test("a unit with checks alone gets no menu while the others do, and doesn't count either", () => {
  const setup = { proven: false, units: { lib: { ...none }, app: ok } };
  assert.equal(judged(setup, menu("app", "Checks", "Run")).proven, true);
  assert.equal(judged(setup, "").proven, false, "with no menu at all, nothing is known");
});
