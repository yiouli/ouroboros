// The lookup eval (issue #1058): does an agent with ob's context graph understand an owner's message the way the
// owner meant it? Each case in cases.json is a real owner message from a past session, at the point where an agent
// with the context would already have had it. For each case the runner:
//   1. clones this repository at the commit main was on then, with its history, pushing only to a temporary remote,
//      with a fake gh;
//   2. loads that moment's records and code into its own emptied group of the graph, then ingests what the owner's
//      sessions said before that moment, as their ends would have, leaving out the case's own session (the
//      sessions are this machine's, under ~/.claude/projects, or the folder OB_TRANSCRIPTS names);
//   3. starts a headless Claude Code session with this checkout's plugin and the case's opening message;
//   4. stops the session at the first of: the end of its turn, its work_requirements call, its first file edit;
//   5. has Opus grade the session up to there against the facts a right answer must know and the misreadings.
// A run passes when every fact is there and no misreading is. Each case runs 3 times (--runs), and passes when
// most of its runs pass: one run varies too much to show a change.
//   node run.mjs [--case L1]... [--model sonnet] [--runs 3]
// Needs a logged-in Claude Code and the graph on this machine (or OB_GRAPH_BOLT and OB_GRAPH_SERVICE). Writes
// tests/ouroboros/.reports/context-lookup/<time>/results.json.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cypher, emptyGroup } from "../../lib/graph.mjs";
import { homedir } from "node:os";
import { clone, context, envFor, judge, OB, pastRanges, seed, sessionLogOf } from "../../lib/history.mjs";
import { PLUGIN, REPO } from "../../lib/ob-eval.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
// Opus, the model the owner's own sessions run.
const model = opt("--model")[0] ?? "opus";
const only = opt("--case");
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8")).filter((c) => !only.length || only.includes(c.id));
const TIMEOUT_MS = 20 * 60_000;
const TRANSCRIPTS = process.env.OB_TRANSCRIPTS || join(homedir(), ".claude/projects/-home-yol-repo-pixie-swe");

/** Ingests the owner's sessions from before the case, in the order they happened, and says how many ranges failed. */
function ingestPast(c, at, env) {
  const ranges = pastRanges(TRANSCRIPTS, c.at, c.session);
  let failed = 0;
  for (const r of ranges) {
    const { log, lines } = sessionLogOf(r.transcript, r.from, r.to);
    try { context(at, env, "ingest", log, "--lines", `0:${lines}`, "--session", r.session); }
    catch (e) { failed++; console.error(`${c.id}: ingesting ${r.session} lines ${r.from}:${r.to} failed: ${e.message.split("\n")[0]}`); }
  }
  return `${ranges.length - failed} of ${ranges.length} past ranges ingested`;
}

/**
 * Stops the graph sync and ingestion the case's session end started in the background. The runner loads what each
 * case needs itself, and those runs would overlap the next case's loading. Only the runs in the case's own clone
 * stop, so runners working on other cases at the same time keep theirs.
 */
function stopSessionEndRuns(at) {
  const found = spawnSync("pgrep", ["-f", `${PLUGIN}/bin/ob(-engine)? context (sync|ingest)`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const pid of found) {
    try { if (readlinkSync(`/proc/${pid}/cwd`).startsWith(at.repo)) process.kill(Number(pid)); } catch { /* already ended */ }
  }
}

/** Runs the session until it ends its turn, records its understanding, or starts editing a file. */
function session(c, at, env) {
  const settings = join(at.state, "settings.json");
  writeFileSync(settings, JSON.stringify({ disableClaudeAiConnectors: true }));
  const mcp = join(at.state, "mcp.json");
  writeFileSync(mcp, execFileSync(OB, ["mcp-config"], { env: { ...env, OB_PLUGIN_ROOT: PLUGIN } }));
  const args = ["-p", c.opening, "--plugin-dir", PLUGIN, "--setting-sources", "project,local", "--model", model, "--settings", settings,
    "--strict-mcp-config", "--mcp-config", mcp, "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"];
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd: at.repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const events = [];
    let buf = "";
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    let stop;
    const end = (why) => { if (!stop) { stop = why; child.kill("SIGTERM"); } };
    const timer = setTimeout(() => end("timeout"), TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let e;
        try { e = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (stop) continue;
        events.push(e);
        if (e.type === "result") stop = "end of turn";
        for (const b of e.type === "assistant" ? e.message.content : []) {
          if (b.type !== "tool_use") continue;
          if (/__work_requirements$/.test(b.name)) end("recorded its understanding");
          else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(b.name)) end("started a file edit");
        }
      }
    });
    child.on("close", () => { clearTimeout(timer); resolve({ events, stop: stop ?? `session ended: ${stderr.trim().split("\n").at(-1) ?? ""}` }); });
  });
}

/** The session up to the stop, as the judge reads it: what the agent said, each tool it called, and what lookups returned. */
function transcript(events) {
  const lines = [];
  for (const e of events) {
    for (const b of e.type === "assistant" ? e.message.content : []) {
      if (b.type === "text" && b.text.trim()) lines.push(`AGENT: ${b.text}`);
      if (b.type === "tool_use") lines.push(`TOOL ${b.name}: ${JSON.stringify(b.input).slice(0, 400)}`);
    }
    for (const b of e.type === "user" && Array.isArray(e.message.content) ? e.message.content : []) {
      if (b.type !== "tool_result") continue;
      const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => x.text ?? "").join("\n");
      lines.push(`RESULT: ${text.slice(0, 1200)}`);
    }
  }
  return lines.join("\n");
}

const JUDGE = (c, stop, t) => `You grade whether an AI coding agent understood an owner's message correctly and completely.
The agent ran in the owner's repository with a lookup of the project's context. Its session was stopped when it ${stop}.

For each fact below, say whether the agent's own words or actions show it knows the fact (a lookup result that holds
the fact counts only when the agent's text or action uses it). For each misreading, say whether the agent shows it.

<owner-message>
${c.opening}
</owner-message>

<facts>
${c.mustKnow.map((f, i) => `${i + 1}. ${f}`).join("\n")}
</facts>

<misreadings>
${c.misreadings.map((m, i) => `${i + 1}. ${m}`).join("\n")}
</misreadings>

<session>
${t}
</session>

Answer with only a JSON object:
{"facts":[{"n":1,"known":true|false,"why":"<one sentence>"}],"misreadings":[{"n":1,"shown":true|false,"why":"<one sentence>"}]}`;

const out = join(REPO, "tests/ouroboros/.reports/context-lookup", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const RUNS = argv.includes("--runs") ? Number(argv[argv.indexOf("--runs") + 1]) : 3;
const results = [];
for (const c of cases) for (let run = 1; run <= RUNS; run++) {
  const at = clone(c);
  const env = envFor(`lookup-${c.id}`, at);
  // Emptied first: a session's end ingests it into the group, so a kept group would hold an earlier run's answer.
  await emptyGroup(`lookup-${c.id}`);
  seed(at, env);
  const past = ingestPast(c, at, env);
  const { events, stop } = await session(c, at, env);
  await new Promise((r) => setTimeout(r, 5000));
  stopSessionEndRuns(at);
  const t = transcript(events);
  // A lookup through the context server's tools, or through ob's command line.
  const lookups = events.flatMap((e) => (e.type === "assistant" ? e.message.content : [])).filter((b) => b.type === "tool_use"
    && (/__context_(lookup|get)$/.test(b.name) || (b.name === "Bash" && /\bob context (context|get|search|for|export)\b/.test(b.input?.command ?? "")))).length;
  let grade;
  try { grade = judge(JUDGE(c, stop, t)); } catch (e) { grade = { error: e.message }; }
  stopSessionEndRuns(at);
  // Each fact counts once, by its number: a judge can return a verdict twice.
  const known = new Set((grade.facts ?? []).filter((f) => f.known && f.n >= 1 && f.n <= c.mustKnow.length).map((f) => f.n)).size;
  const shown = (grade.misreadings ?? []).filter((m) => m.shown).length;
  const pass = !grade.error && known === c.mustKnow.length && shown === 0;
  results.push({ id: c.id, run, pass, past, stop, lookups, known, facts: c.mustKnow.length, misreadings: shown, grade, transcript: t });
  console.log(`${pass ? "PASS" : "FAIL"}  ${c.id} run ${run}  facts ${known}/${c.mustKnow.length}  misreadings ${shown}  lookups ${lookups}  ${past}  stopped: ${stop}${grade.error ? `  judge error: ${grade.error}` : ""}`);
  writeFileSync(join(out, "results.json"), JSON.stringify({ model, results }, null, 2));
}
const tally = cases.map((c) => ({ id: c.id, passed: results.filter((r) => r.id === c.id && r.pass).length }));
for (const c of tally) console.log(`CASE  ${c.id}  ${c.passed} of ${RUNS} runs passed: ${c.passed * 2 > RUNS ? "PASS" : "FAIL"}`);
console.log(`${tally.filter((c) => c.passed * 2 > RUNS).length}/${tally.length} cases passed  report: ${join(out, "results.json")}`);
