#!/usr/bin/env node
// Scores how easy ob's messages are to follow, with existing readability packages and published counts, for people
// developing ob. The plugin ships none of it. The design is docs/ob/readability-scores.md on the ob-records branch.
//
//   run.mjs <message or folder> [--against <message or folder>] [--work <file or folder>] [--request <file>] [--json <file>]
//
// A folder is every .md in it or, when it has a scenarios.json as evals/outside-reader does, the messages listed there,
// with each one's request (seen), what its reader knows (profile) and the owner's verdict (follow).
//   --against  a second set: prints each score's mean in both, the difference and whether it could be chance.
//              Two folders holding the same file names are compared message by message.
//   --work     what the messages report on, such as a pull request's diff, which the questions are written from. In a
//              folder, the file whose name before the first dot is the message's. Without it, the request is the work.
//   --request  what the owner asked for, for messages with no scenarios.json.
// A set holding both accepted and rejected messages also gets how well each score tells them apart, and a pass line for
// each score that does.
//
// Needs uv, which installs the packages on the first run (about 6 GB, kept in uv's cache and ~/.cache), and a
// signed-in Claude Code for the questions. Run it in the hosted environment, as the run-ob skill says.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { questionsFor, recall } from "./questions.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../../..");
const OUTSIDE_READER = join(HERE, "../outside-reader");
const OB = join(REPO, "plugins/ouroboros/bin/ob");
const CACHE = join(homedir(), ".cache/ob-readability");
const SHOWN = 5;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: { against: { type: "string" }, work: { type: "string" }, request: { type: "string" }, json: { type: "string" } },
});
if (positionals.length !== 1) {
  console.error("usage: run.mjs <message or folder> [--against <message or folder>] [--work <file or folder>] [--request <file>] [--json <file>]");
  process.exit(64);
}

/** What the reader knows, without the passages they could not follow: those would make their invented terms known. */
const reader = (profile) => execFileSync(process.execPath, [OB, "prose", "reader"], { encoding: "utf8", env: { ...process.env, OB_PROFILE_DIR: profile } }).split("Passages this reader")[0];
const stem = (file) => basename(file).split(".")[0];

/** The messages of one set: {name, path, request?, work?, verdict?, reader}. */
function messagesOf(from) {
  const at = resolve(from);
  const scenarios = join(at, "scenarios.json");
  let found;
  if (!statSync(at).isDirectory()) found = [{ name: stem(at), path: at }];
  else if (existsSync(scenarios))
    found = JSON.parse(readFileSync(scenarios, "utf8")).map((s) => ({
      name: s.id,
      path: join(at, s.message),
      request: s.seen && join(at, s.seen[0]),
      verdict: { pass: "accepted", fail: "rejected" }[s.follow],
      profile: join(at, s.profile ?? "profile"),
    }));
  else found = readdirSync(at).filter((f) => f.endsWith(".md")).sort().map((f) => ({ name: stem(f), path: join(at, f) }));
  if (!found.length) throw new Error(`${from} holds no message`);
  const work = opts.work && resolve(opts.work);
  const perMessage = work && statSync(work).isDirectory() ? readdirSync(work) : undefined;
  return found.map(({ profile = join(OUTSIDE_READER, "profile"), ...m }) => {
    const request = m.request ?? (opts.request && resolve(opts.request));
    const own = perMessage?.find((f) => stem(f) === m.name);
    return { ...m, request, work: (perMessage ? own && join(work, own) : work) ?? request, reader: reader(profile) };
  });
}

function script(name, ...args) {
  return new Promise((done, fail) => {
    const child = execFile("uv", ["run", "--quiet", "--script", join(HERE, name), ...args], { maxBuffer: 2 ** 28, env: { ...process.env, PYTHONWARNINGS: "ignore", HF_DATASETS_DISABLE_PROGRESS_BARS: "1" } }, (error, stdout) => (error ? fail(new Error(`${name} failed: ${error.message}`)) : done(stdout)));
    child.stderr.pipe(process.stderr);
  });
}

/** Every score that comes from the messages' text, by message id. */
async function textScores(messages, dir) {
  const job = join(dir, "job.json"), out = join(dir, "scores.json");
  // A message never counts as its own reference: its folder stays out, and so does the eval that quotes the examples.
  const exclude = [...new Set([OUTSIDE_READER, ...messages.flatMap((m) => [m.path, dirname(m.path)])].map((d) => relative(REPO, d)))];
  writeFileSync(job, JSON.stringify({ repo: REPO, exclude, messages: messages.map(({ id, path, request, reader }) => ({ id, path, request, reader })) }));
  await script("scores.py", job, out);
  await script("coh_metrix.py", out, join(CACHE, "coh-metrix"));
  return JSON.parse(readFileSync(out, "utf8"));
}

/** Each message's share of answered questions, by message id. Messages about the same work get the same questions. */
async function questionScores(messages) {
  const asked = new Map();
  const about = (work) => {
    const text = readFileSync(work, "utf8");
    if (!asked.has(text)) asked.set(text, questionsFor(text, join(CACHE, "questions")));
    return asked.get(text);
  };
  const row = { name: "questions about the work the message answers (share)", problem: "what the reader understood", source: "QuestEval's recall with equal weights, arXiv 2103.12693" };
  const rows = await Promise.all(
    messages.map(async (m) => [m.id, m.work ? { ...row, ...(await recall(readFileSync(m.path, "utf8"), await about(m.work))) } : { ...row, value: null, missing: "no work or request was given to ask about" }]),
  );
  return Object.fromEntries(rows);
}

const number = (v) => (v === null || v === undefined ? "none" : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(3));
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function printMessage(m) {
  console.log(`\n## ${m.name}${m.verdict ? ` (the owner ${m.verdict} it)` : ""}`);
  let problem;
  for (const s of m.scores) {
    if (s.problem !== problem) console.log(`\n${(problem = s.problem)}`);
    console.log(`  ${number(s.value).padStart(8)}  ${cut(s.name, 110)}  [${s.source}]${s.missing ? `  ${s.missing}` : ""}`);
    for (const e of s.evidence?.slice(0, SHOWN) ?? []) console.log(`              - ${cut(e, 200)}`);
    if (s.evidence?.length > SHOWN) console.log(`              and ${s.evidence.length - SHOWN} more, in the --json file`);
  }
}

const valuesOf = (messages, name) => messages.map((m) => m.scores.find((s) => s.name === name)?.value ?? null);
const known = (list) => list.filter((v) => v !== null);

const first = messagesOf(positionals[0]).map((m, i) => ({ ...m, id: `a${i}` }));
const second = opts.against ? messagesOf(opts.against).map((m, i) => ({ ...m, id: `b${i}` })) : [];
const all = [...first, ...second];
const dir = mkdtempSync(join(tmpdir(), "ob-readability-"));
try {
  const [text, questions] = await Promise.all([textScores(all, dir), questionScores(all)]);
  for (const m of all) m.scores = [questions[m.id], ...text[m.id].scores];
  for (const m of all) printMessage(m);

  const scores = first[0].scores;
  const job = { against: [], judged: [] };
  const paired = second.length > 0 && first.length === second.length && first.every((m, i) => m.name === second[i].name);
  const byVerdict = (v) => all.filter((m) => m.verdict === v);
  for (const { name } of scores) {
    if (second.length) {
      let a = valuesOf(first, name), b = valuesOf(second, name);
      if (paired) [a, b] = [a.filter((_, i) => b[i] !== null), b.filter((_, i) => a[i] !== null)];
      [a, b] = [known(a), known(b)];
      if (a.length && b.length) job.against.push({ name, a, b, paired });
    }
    const accepted = known(valuesOf(byVerdict("accepted"), name)), rejected = known(valuesOf(byVerdict("rejected"), name));
    if (accepted.length && rejected.length) job.judged.push({ name, accepted, rejected });
  }
  writeFileSync(join(dir, "compare.json"), JSON.stringify(job));
  const { against, judged } = JSON.parse(await script("compare.py", join(dir, "compare.json")));
  const source = Object.fromEntries(scores.map((s) => [s.name, s.source]));

  if (against.length) {
    console.log(`\n## ${positionals[0]} (${first.length}) against ${opts.against} (${second.length})${paired ? ", message by message" : ""}\n`);
    console.log("   first    second    change         p  corrected p");
    for (const r of against) console.log(`${number(r.a).padStart(8)}  ${number(r.b).padStart(8)}  ${number(r.difference).padStart(8)}  ${number(r.p).padStart(8)}  ${number(r.p_corrected).padStart(11)}  ${cut(r.name, 90)}  [${source[r.name]}]`);
  }
  if (judged.length) {
    console.log(`\n## How well each score tells the ${byVerdict("accepted").length} accepted messages from the ${byVerdict("rejected").length} rejected ones\n`);
    console.log("AUC 1 is always, 0.5 is a coin toss. A score gets a pass line only when its corrected p is below 0.05.\n");
    console.log("   AUC         p  corrected p  rejected are  pass line");
    for (const r of judged.sort((x, y) => y.auc - x.auc)) console.log(`${number(r.auc).padStart(6)}  ${number(r.p).padStart(8)}  ${number(r.p_corrected).padStart(11)}  ${r.rejected_are.padEnd(12)}  ${number(r.pass_line).padStart(9)}  ${cut(r.name, 90)}  [${source[r.name]}]`);
    const lines = judged.filter((r) => r.pass_line !== null).length;
    console.log(`\n${lines ? `${lines} of ${judged.length} scores get a pass line.` : "No score gets a pass line: none tells the two groups apart beyond chance with this many judged messages."}`);
  }
  if (opts.json) {
    const messages = (list) => list.map(({ name, path, verdict, scores }) => ({ name, path, verdict, scores }));
    writeFileSync(opts.json, JSON.stringify({ messages: messages(first), second: messages(second), against, judged }, null, 1));
    console.log(`\nwritten: ${opts.json}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
