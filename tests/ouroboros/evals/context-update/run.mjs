// The update eval (issue #1058): when a requirement, decision or design changes in a conversation, does the graph end
// up holding the change? Each case in cases.json is a real stretch of a past session where the owner changed one.
// For each case the runner:
//   1. clones this repository as it stood when the stretch began, adds the work record and design docs the session
//      had written by its end (the case's work and docs), and loads those records and code into an emptied graph
//      group of its own;
//   2. runs the update path every session goes through, ingestion, on the stretch's lines of the real transcript
//      (this machine's, under ~/.claude/projects, or the folder OB_TRANSCRIPTS names);
//   3. has Opus grade what the graph gained, and what a lookup on the case's probe question returns, against the
//      changes the graph must hold and the misreadings it must not.
// A run passes when the graph holds every expected change and no misreading. Each case runs 3 times (--runs), and
// passes when most of its runs pass: one run varies too much to show a change.
// The requirement confirmation and the project manager also write to the graph, in build sessions; this eval does
// not replay them yet.
//   node run.mjs [--case U1]... [--runs 3]
// Needs a logged-in Claude Code and a test graph in OB_GRAPH_BOLT and OB_GRAPH_SERVICE, whose case groups it empties.
// Writes tests/ouroboros/.reports/context-update/<time>/results.json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cypher, emptyGroup } from "../../lib/graph.mjs";
import { baseline, clone, context, envFor, judge, OB, recordsRoot, seed, sessionLogOf } from "../../lib/history.mjs";
import { REPO } from "../../lib/ob-eval.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const only = argv.flatMap((a, i) => (a === "--case" ? [argv[i + 1]] : []));
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8")).filter((c) => !only.length || only.includes(c.id));
const TRANSCRIPTS = process.env.OB_TRANSCRIPTS || join(homedir(), ".claude/projects/-home-yol-repo-pixie-swe");

/** Every entity and link of the group, as the backup writes them, one line each. */
function snapshot(at, env) {
  const root = recordsRoot(at, env);
  // The engine writes the backup where it reads it from here: ob's own backup goes out only once an hour.
  execFileSync(join(dirname(OB), "ob-engine"), ["context", "backup"], { cwd: at.repo, env: { ...env, OB_STORE_ROOT: root }, stdio: "ignore" });
  const read = (f) => (existsSync(join(root, "context/graph", f)) ? readFileSync(join(root, "context/graph", f), "utf8").split("\n").filter(Boolean) : []);
  return new Set([...read("entities.jsonl"), ...read("links.jsonl")]);
}

const JUDGE = (c, gained, probe) => `You grade whether a project's context graph took up a change the owner made in a conversation.
After the conversation below ran through the graph's update path, the graph gained the entities and links listed, and a
lookup on the probe question returned what is shown.

For each expected change, say whether the graph now holds it: in what it gained, or in what the probe lookup returns as
current. For each misreading, say whether the graph now holds it as current.

<what-changed-in-the-conversation>
${c.changes.map((x) => `- ${x}`).join("\n")}
</what-changed-in-the-conversation>

<expected>
${c.expected.map((x, i) => `${i + 1}. ${x}`).join("\n")}
</expected>

<misreadings>
${c.misreadings.map((x, i) => `${i + 1}. ${x}`).join("\n")}
</misreadings>

<graph-gained>
${gained.join("\n").slice(0, 60_000) || "(nothing)"}
</graph-gained>

<probe question="${c.probe}">
${probe.slice(0, 20_000)}
</probe>

Answer with only a JSON object:
{"expected":[{"n":1,"held":true|false,"why":"<one sentence>"}],"misreadings":[{"n":1,"held":true|false,"why":"<one sentence>"}]}`;

const out = join(REPO, "tests/ouroboros/.reports/context-update", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const RUNS = argv.includes("--runs") ? Number(argv[argv.indexOf("--runs") + 1]) : 3;
const results = [];
for (const c of cases) for (let run = 1; run <= RUNS; run++) {
  const at = clone(c);
  const env = envFor(`update-${c.id}`, at);
  await emptyGroup(`update-${c.id}`);
  baseline(at, env, c);
  seed(at, env);
  const before = snapshot(at, env);
  const [from, to] = c.lines.split(":").map(Number);
  const { log, lines } = sessionLogOf(join(TRANSCRIPTS, `${c.session}.jsonl`), from, to);
  const ingest = context(at, env, "ingest", log, "--lines", `0:${lines}`, "--session", c.session).trim();
  const gained = [...snapshot(at, env)].filter((l) => !before.has(l));
  const probe = context(at, env, "context", c.probe);
  let grade;
  try { grade = judge(JUDGE(c, gained, probe)); } catch (e) { grade = { error: e.message }; }
  // Each expected change counts once, by its number: a judge can return a verdict twice.
  const held = new Set((grade.expected ?? []).filter((x) => x.held && x.n >= 1 && x.n <= c.expected.length).map((x) => x.n)).size;
  const wrong = (grade.misreadings ?? []).filter((x) => x.held).length;
  const pass = !grade.error && held === c.expected.length && wrong === 0;
  results.push({ id: c.id, run, pass, held, expected: c.expected.length, misreadings: wrong, ingest, gained, grade });
  console.log(`${pass ? "PASS" : "FAIL"}  ${c.id} run ${run}  held ${held}/${c.expected.length}  misreadings ${wrong}  gained ${gained.length}  ingest: ${ingest.split("\n").at(-1)}${grade.error ? `  judge error: ${grade.error}` : ""}`);
  writeFileSync(join(out, "results.json"), JSON.stringify({ results }, null, 2));
}
const tally = cases.map((c) => ({ id: c.id, passed: results.filter((r) => r.id === c.id && r.pass).length }));
for (const c of tally) console.log(`CASE  ${c.id}  ${c.passed} of ${RUNS} runs passed: ${c.passed * 2 > RUNS ? "PASS" : "FAIL"}`);
console.log(`${tally.filter((c) => c.passed * 2 > RUNS).length}/${tally.length} cases passed  report: ${join(out, "results.json")}`);
