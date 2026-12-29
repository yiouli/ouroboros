import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pickCases } from "./pick-cases.mjs";

const cases = JSON.parse(readFileSync(new URL("../build-bench/cases.json", import.meta.url), "utf8"));

test("build-bench's sets stay apart", () => {
  const first = pickCases(cases), vague = pickCases(cases, { set: "vague" });
  assert.equal(first.length, 20);
  assert.equal(vague.length, 10);
  assert.ok(!first.some((c) => vague.includes(c)));
});

test("a named case is taken from any set", () => {
  assert.deepEqual(pickCases(cases, { ids: ["gitea-21633", "pytest-13893"] }).map((c) => c.id), ["gitea-21633", "pytest-13893"]);
});
