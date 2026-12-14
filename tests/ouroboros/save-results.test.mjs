// save-results.mjs against a local bare repo that stands in for yiouli/ob-eval-results.
//   node --test tests/ouroboros/save-results.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveResults } from "./lib/save-results.mjs";

process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "save-results test";
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "save-results@example.invalid";
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });

/** A bare repo holding one earlier run, its URL, and a place for the save's clone. */
function remote() {
  const root = mkdtempSync(join(tmpdir(), "save-results-"));
  const bare = join(root, "results.git"), seed = join(root, "seed");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(root, "clone", "-q", `file://${bare}`, seed);
  mkdirSync(join(seed, "hello-bench/runs/first/a"), { recursive: true });
  writeFileSync(join(seed, "README.md"), "results\n");
  writeFileSync(join(seed, "hello-bench/runs/first/a/result.json"), '{"status":"done"}\n');
  git(seed, "add", "-A"); git(seed, "commit", "-qm", "first"); git(seed, "push", "-q", "origin", "main");
  return { root, url: `file://${bare}`, clones: join(root, "clones"), bare };
}

function caseFolder(root, name) {
  const d = join(root, name);
  mkdirSync(join(d, "repo/src"), { recursive: true });
  mkdirSync(join(d, "transcripts"), { recursive: true });
  writeFileSync(join(d, "result.json"), `{"id":"${name}"}\n`);
  writeFileSync(join(d, "transcripts/s.jsonl"), "{}\n");
  writeFileSync(join(d, "repo/src/app.ts"), "export {};\n");
  writeFileSync(join(d, "out.tgz"), "packed");
  return d;
}

const tree = (bare) => git(bare, "ls-tree", "-r", "--name-only", "main").trim().split("\n");

test("saves the results, without the repo checkout or the packed copy", () => {
  const r = remote(), lines = [];
  const ok = saveResults(caseFolder(r.root, "b"), "hello-bench/runs/second/b", { repo: r.url, clone: r.clones, say: (m) => lines.push(m) });
  assert.equal(ok, true);
  const files = tree(r.bare);
  assert.ok(files.includes("hello-bench/runs/second/b/result.json"));
  assert.ok(files.includes("hello-bench/runs/second/b/transcripts/s.jsonl"));
  assert.ok(!files.some((f) => f.includes("/repo/") || f.endsWith("out.tgz")), files.join("\n"));
  assert.match(lines.at(-1), /saved to GitHub/);
});

test("never overwrites a folder the results repo already holds, and leaves earlier runs alone", () => {
  const r = remote(), lines = [];
  const before = git(r.bare, "show", "main:hello-bench/runs/first/a/result.json");
  assert.equal(saveResults(caseFolder(r.root, "a"), "hello-bench/runs/first/a", { repo: r.url, clone: r.clones, say: (m) => lines.push(m) }), false);
  assert.match(lines.at(-1), /^results not saved to GitHub: .*already holds/);
  assert.equal(saveResults(caseFolder(r.root, "c"), "hello-bench/runs/third/c", { repo: r.url, clone: r.clones, say: () => {} }), true);
  assert.equal(git(r.bare, "show", "main:hello-bench/runs/first/a/result.json"), before);
});

test("a second save from the same clone sees what another machine pushed meanwhile", () => {
  const r = remote();
  assert.equal(saveResults(caseFolder(r.root, "d"), "hello-bench/runs/x/d", { repo: r.url, clone: r.clones, say: () => {} }), true);
  const other = join(r.root, "other");
  git(r.root, "clone", "-q", r.url, other);
  mkdirSync(join(other, "build-bench/runs/y/e"), { recursive: true });
  writeFileSync(join(other, "build-bench/runs/y/e/result.json"), "{}\n");
  git(other, "add", "-A"); git(other, "commit", "-qm", "other machine"); git(other, "push", "-q", "origin", "main");
  assert.equal(saveResults(caseFolder(r.root, "f"), "hello-bench/runs/x/f", { repo: r.url, clone: r.clones, say: () => {} }), true);
  const files = tree(r.bare);
  for (const f of ["build-bench/runs/y/e/result.json", "hello-bench/runs/x/d/result.json", "hello-bench/runs/x/f/result.json"]) assert.ok(files.includes(f), f);
});

test("a failed save says why in one line, returns false and leaves the local folder as it was", () => {
  const r = remote(), lines = [];
  const d = caseFolder(r.root, "g");
  const ok = saveResults(d, "hello-bench/runs/z/g", { repo: `file://${join(r.root, "missing.git")}`, clone: r.clones, say: (m) => lines.push(m) });
  assert.equal(ok, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^results not saved to GitHub: \S/);
  assert.equal(readFileSync(join(d, "repo/src/app.ts"), "utf8"), "export {};\n");
  assert.equal(readFileSync(join(d, "out.tgz"), "utf8"), "packed");
});

test("OB_EVAL_RESULTS_REPO=off saves nothing", () => {
  const r = remote(), lines = [];
  assert.equal(saveResults(caseFolder(r.root, "h"), "hello-bench/runs/w/h", { repo: "off", clone: r.clones, say: (m) => lines.push(m) }), false);
  assert.deepEqual(lines, []);
  assert.ok(!tree(r.bare).some((f) => f.includes("/w/")));
});

test("an empty folder saves nothing and says so", () => {
  const r = remote(), lines = [];
  const d = join(r.root, "empty");
  mkdirSync(join(d, "repo"), { recursive: true });
  writeFileSync(join(d, "repo/a.ts"), "");
  assert.equal(saveResults(d, "evals/x/empty", { repo: r.url, clone: r.clones, say: (m) => lines.push(m) }), false);
  assert.deepEqual(lines, [`results not saved to GitHub: ${d} holds nothing to save`]);
});
