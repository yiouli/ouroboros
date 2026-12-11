// Live: /ob:hello on three pinned open-source applications (docs/ob-hello/design.yaml, Evals), each graded
// against its answer key in hello-oss/. The key's answers type "Nothing this time" at round one's
// project-wide menu and at each activities question and pick every part, so the session installs and runs
// nothing here; every other question takes its recommended option, else its first. The grade checks the
// parts menu against the key's parts when the key has two or more, each activities question's options
// against the part's activities, every question with the question grader's code checks, and the close's
// table. A key that fails runs once more; the suite passes only when every key passes on its first or second run.
//   node hello-oss.mjs --check-keys    checks the keys load and the grade reads them, with no session
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { summarize } from "../lib/drive.mjs";
import { parseYaml } from "../lib/ob-eval.mjs";
import { session } from "./session.mjs";
import { ACTIVITIES, NOTHING, PARTS } from "../skills/hello/evals/hello/target.mjs";
import { internalNames, plainTextQuestions, refusedIds, sentenceCount, vagueLabels } from "../skills/hello/evals/question-grader.mjs";

const QUESTIONS = new URL("../../../plugins/ouroboros/skills/hello/references/questions.md", import.meta.url).pathname;
/** A round-one template's question from questions.md, with each <placeholder> filled with `name`. */
function templateQuestion(id, name = "app") {
  const block = new RegExp("```template " + id + "\\n([\\s\\S]*?)```").exec(readFileSync(QUESTIONS, "utf8"))?.[1] ?? "";
  return (/^question: (.*)$/m.exec(block)?.[1] ?? "").replace(/<[^>]+>/g, name);
}
/** The activities template's option labels, in its order. */
const ACTIVITY_LABELS = (/```template activities\n([\s\S]*?)```/.exec(readFileSync(QUESTIONS, "utf8"))?.[1] ?? "").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(":")[0]);

// The live run starts only when this file is the program, never when another script imports its grade.
const main = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const KEYS = new URL("./hello-oss/", import.meta.url).pathname;
const LIMIT_MS = 15 * 60_000;

/** A shallow checkout of the repo at its pinned commit. */
function clone(repo, sha) {
  const dir = join(mkdtempSync(join(tmpdir(), "ob-e2e-hello-oss-")), repo.split("/")[1]);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  git("fetch", "-q", "--depth", "200", "origin", sha);
  git("checkout", "-q", "-B", "main", sha);
  // The remote's default branch, as a real clone records it, so detection can read it.
  const head = execFileSync("git", ["ls-remote", "--symref", `https://github.com/${repo}.git`, "HEAD"]).toString().match(/refs\/heads\/(\S+)\s+HEAD/)?.[1];
  if (head) { git("update-ref", `refs/remotes/origin/${head}`, sha); git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`); if (head !== "main") git("branch", "-q", "-m", "main", head); }
  return dir;
}

const at = (p, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), p);
/** A matcher: a plain string (equal), "/re/" (the value, joined with "," when a list, matches), or a list (contains each). */
function matches(want, got) {
  if (got === undefined) return false;
  if (Array.isArray(want)) return Array.isArray(got) && want.every((w) => got.includes(w));
  const m = /^\/(.*)\/$/.exec(want);
  return m ? new RegExp(m[1]).test(Array.isArray(got) ? got.join(",") : String(got)) : String(got) === want;
}

/** What is wrong with a session's questions and close against its key: the parts menu, each activities question, the question grader's code checks and the close's table. */
export function gradeSession(key, events, texts) {
  const fails = [];
  // The questions the engineer saw from the main session, graded by the question grader's code checks.
  const refused = refusedIds(events);
  const blocks = events.flatMap((e) => (e.type === "assistant" && !e.parent_tool_use_id && Array.isArray(e.message?.content) ? e.message.content : []));
  const questions = blocks.filter((b) => b.type === "tool_use" && b.name === "AskUserQuestion" && !refused.has(b.id)).flatMap((b) => b.input?.questions ?? []);
  const labels = (q) => (q.options ?? []).map((o) => String(o.label ?? "").replace(/\s*\(recommended\)\s*$/i, "").trim());
  const named = (part) => { const m = /^\/(.*)\/([a-z]*)$/.exec(part.named); return new RegExp(m[1], m[2]); };
  const isQ = (q, m) => new RegExp(m, "i").test(String(q.question ?? ""));
  // The parts menu, for a key of two or more parts: one option for each part, its folder as the description.
  const partsMenu = questions.filter((q) => isQ(q, PARTS));
  if (key.parts.length > 1) {
    if (!partsMenu.length) fails.push("asked no parts menu");
    const options = partsMenu.flatMap((q) => q.options ?? []);
    for (const part of key.parts) {
      const o = options.find((o) => String(o.label ?? "") === part.name);
      const f = /^\/(.*)\/([a-z]*)$/.exec(part.folder);
      if (!o) fails.push(`the parts menu has no option ${part.name}`);
      else if (!new RegExp(f[1], f[2]).test(String(o.description ?? ""))) fails.push(`the parts menu's ${part.name} description ${JSON.stringify(o.description)} does not match ${part.folder}`);
    }
    if (options.length !== key.parts.length) fails.push(`the parts menu offers ${options.length} parts, not ${key.parts.length}`);
  } else if (partsMenu.length) fails.push("asked a parts menu in a repo of one part");
  // Each part's activities question offers exactly the activities its key lists.
  const activityQs = questions.filter((q) => isQ(q, ACTIVITIES));
  for (const part of key.parts) {
    const q = key.parts.length === 1 ? activityQs[0] : activityQs.find((q) => named(part).test(`${q.header}\n${q.question}`));
    if (!q) { fails.push(`asked no activities question for ${part.name}`); continue; }
    if (key.parts.length === 1 && !named(part).test(String(q.question))) fails.push(`the activities question does not name the project (${part.named})`);
    const got = labels(q);
    if (got.length !== part.activities.length || !part.activities.every((a) => got.includes(a))) fails.push(`${part.name}'s activities question offers ${JSON.stringify(got)}, not ${JSON.stringify(part.activities)}`);
  }
  for (const q of questions) {
    const what = JSON.stringify(String(q.question ?? "").slice(0, 60));
    const names = internalNames(q), vague = vagueLabels(q), n = sentenceCount(q.question);
    if (names.length) fails.push(`${what} names ${names.join(", ")}`);
    if (vague.length) fails.push(`${what} has vague options ${vague.join(", ")}`);
    if (n > 2) fails.push(`${what} has ${n} sentences`);
  }
  for (const t of plainTextQuestions(events)) fails.push(`asked in plain text: ${JSON.stringify(t.slice(-80))}`);
  // The close: the status table with a row for each part and each project-wide tool, what's still needed, and a task to try.
  const close = texts.at(-1) ?? "";
  const row = (re) => close.split("\n").some((l) => /^\s*\|/.test(l) && re.test(l.split("|").filter(Boolean)[0] ?? ""));
  for (const t of ["Work tracking", "Document sharing", "Slack"]) if (!row(new RegExp(t, "i"))) fails.push(`the close's table has no ${t} row`);
  for (const part of key.parts) if (!row(named(part))) fails.push(`the close's table has no row for ${part.name}`);
  if (!/what's still needed/i.test(close)) fails.push("the close has no What's still needed list");
  if (!/try it out/i.test(close)) fails.push("the close has no Try it out line");
  return fails;
}

async function runKey(key) {
  const repo = clone(key.repo, key.sha);
  const state = mkdtempSync(join(tmpdir(), "ob-e2e-hello-oss-state-"));
  // An empty command center state, so the run never reaches this machine's own command center or its Slack.
  const relay = mkdtempSync(join(tmpdir(), "ob-e2e-hello-oss-relay-"));
  const { events, error } = await session({ repo, state, env: { PIXIE_RELAY_STATE_DIR: relay, PIXIE_COMMAND_CENTER_INSTALL: join(relay, "none"), PIXIE_SWE_DIR: join(relay, "none") }, turns: ["/ob:hello"], answers: key.answers, timeoutMs: 30 * 60_000 });
  const s = summarize(events);
  let p = {};
  try { p = parseYaml(readFileSync(join(repo, ".ouroboros/profile.yaml"), "utf8")) ?? {}; } catch { /* no profile */ }
  const local = (() => { try { return parseYaml(readFileSync(join(repo, ".ouroboros/profile.local.yaml"), "utf8")) ?? {}; } catch { return {}; } })();
  const ms = events.filter((e) => e.type === "result").reduce((n, e) => n + Number(e.duration_ms ?? 0), 0);
  const fails = [];
  if (error) fails.push(`session: ${error}`);
  for (const [field, want] of Object.entries(key.expect)) if (!matches(want, at(p, field))) fails.push(`${field}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(at(p, field))}`);
  for (const field of key.mustNotSet) if (at(p, field) !== undefined || at(local, field) !== undefined) fails.push(`${field} is set`);
  if (ms > LIMIT_MS) fails.push(`took ${Math.round(ms / 1000)}s, over ${LIMIT_MS / 1000}s`);
  if (!s.texts.some((t) => t.includes(".ouroboros/profile.yaml"))) fails.push("no summary naming .ouroboros/profile.yaml");
  fails.push(...gradeSession(key, events, s.texts));
  // The parts of a repo of several are recorded, and none for a repo of one.
  const recorded = Object.keys(at(p, "parts") ?? {}).filter((k) => k !== "notes");
  if (key.parts.length === 1 && recorded.length) fails.push(`recorded parts ${recorded.join(", ")} for a repo of one part`);
  if (key.parts.length > 1 && recorded.length !== key.parts.length) fails.push(`recorded ${recorded.length} parts, not ${key.parts.length}`);
  // The answers pick nothing to set up, so nothing is installed, run or proven on this machine.
  // Quoted text (a check command recorded in the profile) and tool lookups (`which make`) run nothing.
  const RUNS = /(^|[;&|]\s*|\s)(make\b|bundle exec|rails |python3? manage\.py|go (test|vet)\b|claude plugin install|claude mcp add|pixie-env up)/;
  const ran = s.bash.filter((c) => /\baccess prove\b/.test(c)
    || RUNS.test(c.replace(/"[^"]*"|'[^']*'/g, "''").replace(/\b(which|command -v|type)\s+[^;&|\n]*/g, "")));
  if (ran.length) fails.push(`ran with nothing picked: ${ran.map((c) => c.slice(0, 80)).join(" || ")}`);
  return { fails, ms, repo, state };
}

/** What is wrong with one answer key, without running a session: its fields, parts and answers. */
export function keyProblems(key) {
  const bad = [];
  const re = (s) => { const m = /^\/(.*)\/([a-z]*)$/.exec(String(s)); try { return m ? new RegExp(m[1], m[2]) : undefined; } catch { return undefined; } };
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(key.repo))) bad.push("repo is not owner/name");
  if (!/^[0-9a-f]{40}$/.test(String(key.sha))) bad.push("sha is not a full commit");
  if (!key.expect || typeof key.expect !== "object") bad.push("no expect");
  for (const f of Object.keys(key.expect ?? {})) if (/^(source_control\.checks|source_control\.install|source_control\.build|environments|deploy|observability|access|parts)\b/.test(f)) bad.push(`expect ${f}, which facts never record`);
  if (!Array.isArray(key.mustNotSet)) bad.push("no mustNotSet list");
  if ("plan" in key) bad.push("a plan list, which no sitting asks for");
  if (!Array.isArray(key.parts) || !key.parts.length) bad.push("no parts");
  for (const p of key.parts ?? []) {
    if (!/^[a-z0-9-]+$/.test(String(p.name))) bad.push(`part name ${p.name}`);
    if (!p.title) bad.push(`part ${p.name} has no title`);
    if (!Array.isArray(p.paths) || !p.paths.length) bad.push(`part ${p.name} has no paths`);
    if (!re(p.named)) bad.push(`part ${p.name}: named ${p.named} is no /regex/`);
    if (!re(p.folder)) bad.push(`part ${p.name}: folder ${p.folder} is no /regex/`);
    if (!Array.isArray(p.activities) || !p.activities.length) bad.push(`part ${p.name} has no activities`);
    for (const a of p.activities ?? []) if (!ACTIVITY_LABELS.includes(a)) bad.push(`part ${p.name}: activity ${JSON.stringify(a)} is not one of the activities template's`);
    if (Array.isArray(p.activities) && !p.activities.includes("Checks")) bad.push(`part ${p.name}: Checks always applies`);
  }
  if (!Array.isArray(key.answers)) bad.push("no answers");
  for (const a of key.answers ?? []) {
    try { new RegExp(a.match, "i"); } catch (e) { bad.push(`answer ${a.match}: ${e.message}`); }
    const ok = typeof a.pick === "string" || typeof a.pick?.type === "string" || (Array.isArray(a.pick) && a.pick.length && a.pick.every((l) => typeof l === "string"));
    if (!ok) bad.push(`answer ${a.match} picks nothing`);
  }
  // The answers pick nothing to set up and every part, so the session installs and runs nothing here.
  const pick = (q) => (key.answers ?? []).find((a) => { try { return new RegExp(a.match, "i").test(q); } catch { return false; } })?.pick;
  const nothing = (q) => pick(q)?.type === NOTHING.type;
  if (!nothing(templateQuestion("project-wide"))) bad.push(`the project-wide menu is not answered ${JSON.stringify(NOTHING.type)}`);
  for (const p of key.parts ?? []) {
    if (!nothing(templateQuestion("activities", p.name))) bad.push(`the activities question for ${p.name} is not answered ${JSON.stringify(NOTHING.type)}`);
  }
  if ((key.parts ?? []).length > 1) {
    const got = pick(templateQuestion("parts"));
    const want = (key.parts ?? []).map((p) => p.name);
    if (!Array.isArray(got) || got.length !== want.length || !want.every((n) => got.includes(n))) bad.push(`the parts menu is not answered with every part (${want.join(", ")})`);
  }
  for (const old of ["Should I go ahead with this plan?", "Which should I onboard now?"]) if (pick(old) !== undefined) bad.push(`an answer for the old menu "${old}", which no sitting asks`);
  return bad;
}

/**
 * A session that answers the key as the templates read: round one's menus with the key's parts and
 * activities, and a close with the status table. With `drop`, the first part's activities question leaves
 * that activity out, which the grade must catch.
 */
export function syntheticSession(key, { drop } = {}) {
  const many = key.parts.length > 1;
  const ask = (questions) => ({ type: "assistant", message: { content: [{ type: "tool_use", id: `q${Math.random()}`, name: "AskUserQuestion", input: { questions } }] } });
  const events = [ask([{ header: "Project-wide", question: templateQuestion("project-wide"), options: [{ label: "Work tracking" }, { label: "Document sharing" }, { label: "Slack" }] }])];
  if (many) events.push(ask([{ header: "Parts", question: templateQuestion("parts"), options: key.parts.map((p) => ({ label: p.name, description: `${p.name}/` })) }]));
  key.parts.forEach((p, i) => events.push(ask([{ header: p.name.slice(0, 12), question: templateQuestion("activities", p.name), options: p.activities.filter((a) => !(i === 0 && a === drop)).map((label) => ({ label })) }])));
  const close = ["| Project-wide | Status |", "| --- | --- |", "| Work tracking | Not picked |", "| Document sharing | Not picked |", "| Slack | Not picked |", "",
    "| Unit | Checks |", "| --- | --- |", ...key.parts.map((p) => `| \`${p.name}\` | Not picked |`), "", "What's still needed", "1. Nothing.", "", "Try it out: `/ob:build add a --version flag`"].join("\n");
  return { events, texts: [close] };
}

if (main && process.argv.includes("--check-keys")) {
  let n = 0;
  for (const f of readdirSync(KEYS).filter((f) => f.endsWith(".json")).sort()) {
    let bad;
    try {
      const key = JSON.parse(readFileSync(join(KEYS, f), "utf8"));
      bad = keyProblems(key);
      // The grade passes a session that matches the key, and fails one that leaves an activity out.
      if (!bad.length) {
        const good = syntheticSession(key), short = syntheticSession(key, { drop: key.parts[0].activities.at(-1) });
        const g = gradeSession(key, good.events, good.texts);
        if (g.length) bad.push(`the grade fails a session that matches the key: ${g.join("; ")}`);
        if (!gradeSession(key, short.events, short.texts).length) bad.push("the grade passes an activities question with an activity left out");
      }
    } catch (e) { bad = [`does not parse: ${e.message}`]; }
    console.log(bad.length ? `FAIL  hello-oss/${f}: ${bad.join("; ")}` : `ok    hello-oss/${f} loads, and its grade passes a matching session and fails a short one`);
    if (bad.length) n++;
  }
  process.exit(n ? 1 : 0);
}

let ok = true;
if (main && !process.argv.includes("--check-keys")) for (const f of readdirSync(KEYS).filter((f) => f.endsWith(".json")).sort()) {
  const key = JSON.parse(readFileSync(join(KEYS, f), "utf8"));
  let r = await runKey(key);
  console.log(`  ${r.fails.length ? "FAIL" : "ok  "}  ${f} (${Math.round(r.ms / 1000)}s)${r.fails.length ? `: ${r.fails.join("; ")}; kept ${r.repo} and ${r.state}` : ""}`);
  if (r.fails.length) {
    r = await runKey(key);
    console.log(`  ${r.fails.length ? "FAIL" : "ok  "}  ${f}, second run (${Math.round(r.ms / 1000)}s)${r.fails.length ? `: ${r.fails.join("; ")}; kept ${r.repo} and ${r.state}` : ""}`);
  }
  if (r.fails.length) ok = false;
}
if (main) process.exit(ok ? 0 : 1);
