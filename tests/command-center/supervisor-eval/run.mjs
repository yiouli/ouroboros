#!/usr/bin/env node
// Graded evals of the supervisor's writer (docs/supervisor, "Reader and writer").
//
// Each case in writer-cases.json is a writer input as Reports.ts builds it; the runner
// sends it through the real call path (command-center/src/server/core/supervisor/ai.ts, the real
// prompts/writer.md, Claude Sonnet, no tools) and grades the message it returns:
//   - names each piece of work in the ticket's words (its ticket and words of its ticket title);
//   - writes Markdown, which every messenger renders, never Slack's markup (docs/discord-chat/design.md);
//   - holds no file path, command, code span, tool output or internal phase id, and none of the
//     case's own detail from the facts;
//   - a message about an approval only the owner can give links the session's channel and says to
//     approve there;
//   - a judge (Claude Haiku, no tools) checks the case's rubric: its stage in plain words and what
//     needs the owner.
//   - a morning summary (a case with `summary`) links each work's ticket instead of naming it by its
//     title, and is read by its lines: its sections in order, the works whose bullets sit under
//     each, one bullet per work, a sub-bullet per ask, a build's pull requests in one place, unit
//     headers only where the case expects them, and each bullet's links at its end. With
//     --prose <ob command>, each bullet also goes through ob's rule check (`ob prose check`).
//   - the writer's first call gives a reply the supervisor can use: a call that needs its second
//     try was one miss from no message (GH-841), so it fails the case.
// A case passes when every check passes; an answer the judge couldn't give is not evaluated, never
// a pass. PASS when every case passes in every sample.
// Teeth: --teeth swaps the writer prompt for teeth-writer.md, which dumps the raw facts, and must
// print FAIL.
//
//   TMPDIR=$HOME/.cache/ob-eval-tmp node tests/command-center/supervisor-eval/run.mjs \
//     [--samples N] [--teeth] [--only <id>] [--report <file.json>]
//     [--prose <ob command>]
//
// Calls run one at a time, each in a scratch folder of its own under TMPDIR.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const { Ai, aiArgs, spawnClaude, AI_TIMEOUT_MS } = await import(
  join(REPO, "command-center/src/server/core/supervisor/ai.ts")
);

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, d) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : d;
};
const samples = Number(value("--samples", "1"));
const teeth = flag("--teeth");
const only = value("--only");
const reportFile = value("--report");
const prose = value("--prose");

const { cases: all } = JSON.parse(readFileSync(join(HERE, "writer-cases.json"), "utf8"));
const cases = only ? all.filter((c) => c.id === only) : all;
if (cases.length === 0) {
  console.error(`no case ${only}`);
  process.exit(2);
}

// The calls' environment: no trace of the session running this eval.
const env = { ...process.env };
for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "OB_NESTED"])
  delete env[k];
const root = mkdtempSync(join(tmpdir(), "cc-supervisor-eval-"));
/** The calls that failed since the last case began, as ai.ts logs them. */
let failedCalls = [];
const ai = new Ai({
  claudeCommand: () => env.CLAUDE_PATH ?? "claude",
  cwd: join(root, "supervisor"),
  env,
  log: (msg) => {
    failedCalls.push(msg);
    console.error(`  ${msg}`);
  },
  ...(teeth ? { prompt: () => readFileSync(join(HERE, "teeth-writer.md"), "utf8") } : {}),
});

/** The message as the owner reads it: Markdown links shown as their text, bare URLs removed. */
const readable = (text) =>
  text.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "$1").replace(/https?:\/\/\S+/g, "");

/** Slack's own markup, which the writer's Markdown never holds: a `<url|text>` link, a `<@U…>` mention or an `:emoji:` code. */
const SLACK_MARKUP = /<https?:[^>|]+\|[^>]*>|<@[A-Z0-9]+>|(?:^|\s):[a-z_]+:(?=\s|$)/m;

const DETAIL = [
  [
    "a file path",
    /\b[\w.-]+\/[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|md|ya?ml|py|sh|sql|toml)\b/,
  ],
  ["a code span", /`/],
  [
    "a command",
    /\b(?:pnpm|npm|npx|git|gh|vitest|aws|node|bash|curl|ob)\s+(?:-{1,2}\w|[a-z]+\b(?:\s+-{1,2}\w|\s+\S+\/))/,
  ],
  [
    "tool output",
    /\b\d+ (?:passed|failed)\b|\bexit (?:code )?\d+\b|\b\w*(?:Error|Exception):|^\s+at\s/m,
  ],
  [
    "an internal phase id",
    /\b\d+-(?:design|increment|sprint|proof|landing|done|reproduce|investigat\w*|plan|intake|fix|verify|deploy)\w*(?:-\d+)?\b/,
  ],
];

/** Talk about a fact the writer lacks (a missing ticket, stage or record, what the session didn't say). */
const ABSENCE = [
  /\bno (?:stage|ticket|work record|record|phase|leaning|preference)s?\b(?! has run)/i,
  /\b(?:stage|ticket|record|phase)s? (?:is|are|was|were) (?:not |n't )?(?:recorded|known|given|set)\b/i,
  /\b(?:not|un)recorded\b|\bnot (?:yet )?recorded\b/i,
  /\bwithout (?:a |any )?(?:ticket|stage|work record|record|phase)\b/i,
  /\b(?:didn't|did not|doesn't|does not|hasn't|has not) (?:state|say|give|mention|express|lean)\b/i,
];

/** The channel links an approval message must carry: an action or a waiting item the owner approves in the channel. */
const approvalLinks = (input) =>
  input.kind === "action"
    ? [input.work.channelLink]
    : input.kind === "summary"
      ? input.blockers
          .filter((b) => b.needs.some((n) => n.inChannel))
          .map((b) => b.work.channelLink)
      : [];

/** How the work is done, which no update names (supervisor design, Updates: never in an update). */
const EXECUTION =
  /\b(?:tests?|tested|testing|proofs?|proven|proved|drafts?|commits?|committed|CI|checks? (?:pass|fail)\w*|rework\w*)\b/i;
const UPDATE_KINDS = new Set(["action", "batch", "summary"]);

const SECTIONS = ["Blockers", "Ask of you", "Done since yesterday", "In progress"];

/** A morning summary by its lines: each section with its unit headers and its bullets, each bullet with its sub-bullets. */
const summaryParts = (text) => {
  const sections = [];
  let cur = null;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") continue;
    if (/^\s+[◦•-]\s/.test(line)) cur?.bullets.at(-1)?.subs.push(line.trim().slice(1).trim());
    else if (/^[•-]\s/.test(line)) cur?.bullets.push({ text: line.slice(1).trim(), subs: [] });
    else {
      const name = SECTIONS.find((n) => line.toLowerCase().includes(n.toLowerCase()));
      if (name !== undefined) sections.push((cur = { name, headers: [], bullets: [] }));
      else if (/^\*\*[^*]+\*\*$/.test(line.trim())) cur?.headers.push(line.trim());
    }
  }
  return sections;
};

/** ob's rule check on one bullet as the owner reads it; the hits, none when it passes. */
const proseHits = (bullet) => {
  const [command, ...args] = prose.split(" ");
  const r = spawnSync(command, [...args, "prose", "check", "-"], {
    input: `${readable(bullet)}\n`,
    encoding: "utf8",
  });
  return r.status === 0 ? [] : [`${(r.stdout || r.stderr || "the rule check did not run").trim()}`];
};

/** The fixed checks of a morning summary (supervisor design, "The morning summary reads like a standup writeup"). */
const summaryChecks = (c, text) => {
  const want = c.summary;
  const parts = summaryParts(text);
  const checks = {};
  const why = [];
  checks[`has the sections ${want.sections.join(", ")}, in that order`] =
    JSON.stringify(parts.map((p) => p.name)) === JSON.stringify(want.sections);
  const tickets = c.names.map((n) => n.ticket).filter((t) => t !== null);
  const block = (b) => [b.text, ...b.subs].join("\n");
  // A ticket is in a bullet when the bullet links it: a pull request number never counts as one.
  const holds = (b, t) => new RegExp(`\\b${t}\\b`).test(block(b));
  for (const [name, expected] of Object.entries(want.under)) {
    const bullets = parts.find((p) => p.name === name)?.bullets ?? [];
    const found = tickets.filter((t) => bullets.some((b) => holds(b, t)));
    checks[`${name} holds one bullet each for ${expected.join(", ")}, and no other work`] =
      JSON.stringify([...found].sort()) === JSON.stringify([...expected].sort()) &&
      expected.every((t) => bullets.filter((b) => holds(b, t)).length === 1);
  }
  for (const [ticket, n] of Object.entries(want.subBullets ?? {})) {
    const b = parts
      .find((p) => p.name === "Ask of you")
      ?.bullets.find((x) => holds(x, ticket));
    checks[`${ticket}'s asks are ${n} or more sub-bullets of its one bullet`] =
      b !== undefined && b.subs.length >= n;
  }
  if (want.onePlace !== undefined)
    checks["a build's pull requests to review share one line, never a line each"] =
      readable(text)
        .split("\n")
        .filter((l) => want.onePlace.some((p) => l.includes(p))).length <= 1;
  for (const [name, shown] of Object.entries(want.headers ?? {})) {
    const headers = parts.find((p) => p.name === name)?.headers ?? [];
    checks[`${name} ${shown ? "groups its bullets under unit headers" : "has no unit header"}`] =
      shown ? headers.length > 0 : headers.length === 0;
  }
  const loose = parts
    .flatMap((p) => p.bullets)
    .filter((b) => b.subs.length === 0 && !/\]\(https?:[^)\s]+\)\)\.?$/.test(b.text));
  checks["each bullet ends with its links"] = loose.length === 0;
  why.push(...loose.map((b) => `no links at the end of: ${JSON.stringify(b.text.slice(0, 80))}`));
  if (prose !== undefined) {
    const hits = parts
      .flatMap((p) => p.bullets)
      .flatMap((b) => [b.text, ...b.subs])
      .flatMap(proseHits);
    checks["every bullet passes ob's rule check"] = hits.length === 0;
    why.push(...hits);
  }
  return { checks, why };
};

/** The fixed checks: names, detail, approval. */
const fixedChecks = (c, text) => {
  let shown = readable(text);
  // A blocker's steps are the owner's to follow, so a command its ask gives is kept as given (GH-1017).
  if (c.input.kind === "action" && c.input.action === "Blocker to clear")
    for (const [, step] of c.input.ask.matchAll(/`([^`]+)`/g))
      shown = shown.replaceAll(`\`${step}\``, "").replaceAll(step, "");
  const low = shown.toLowerCase();
  const checks = {};
  for (const n of c.names) {
    const label = n.ticket ?? n.words.join(" ");
    checks[c.summary ? `links ${label}` : `names ${label} in the ticket's words`] =
      (n.ticket === null || shown.includes(n.ticket)) &&
      n.words.every((w) => low.includes(w.toLowerCase()));
  }
  checks["writes Markdown, never Slack's markup"] = !SLACK_MARKUP.test(text);
  const summary = c.summary ? summaryChecks(c, text) : { checks: {}, why: [] };
  Object.assign(checks, summary.checks);
  const found = DETAIL.filter(([, re]) => re.test(shown)).map(([what]) => what);
  const leaked = c.forbid.filter((f) => shown.includes(f));
  checks["holds no file path, command or tool output"] = found.length === 0 && leaked.length === 0;
  const why = [...found, ...leaked.map((l) => JSON.stringify(l)), ...summary.why];
  // Words of the work itself, such as a build about a test user or about ob's records, are neither
  // a fact the writer lacks nor how the work is done.
  const said = (c.allow ?? []).reduce((t, a) => t.replaceAll(a, ""), shown);
  const absent = ABSENCE.filter((re) => re.test(said)).map((re) => said.match(re)?.[0]);
  checks["says nothing about facts it lacks"] = absent.length === 0;
  if (UPDATE_KINDS.has(c.input.kind)) {
    const named = said.match(EXECUTION)?.[0];
    checks["names no test, proof, draft, commit, CI run or rework"] = named === undefined;
    if (named !== undefined) why.push(`names how the work is done: ${JSON.stringify(named)}`);
  }
  why.push(...absent.map((a) => `talks about what it lacks: ${JSON.stringify(a)}`));
  if (c.approval) {
    const links = approvalLinks(c.input);
    checks["an approval links the session's channel and says to approve there"] =
      links.every((l) => text.includes(l)) && /approv/i.test(shown);
  }
  return { checks, why };
};

const JUDGE = `You grade one Slack message that a project supervisor wrote to the owner of a software project. You get JSON with "facts" (what the supervisor knew), "message" (what it wrote) and "criteria" (statements about the message). For each criterion, decide whether the message meets it, reading the message as a busy owner would. A criterion about plain words fails only when the message uses an internal id written with hyphens, such as "3-increment-2", "4-proof" or "pr_merged", instead of words; a stage said in words, such as "building increment 5", "increment 3 of 8 built", "design ready for review" or "landing", is plain words. Reply with only JSON: {"verdicts":[{"criterion":"<the criterion>","pass":true|false,"why":"<one short sentence>"}]}, one verdict per criterion, in order.`;

/** The judge's verdicts on the rubric, or null when it gave none it could read. */
const judge = async (c, text) => {
  const input = JSON.stringify({ facts: c.input, message: text, criteria: c.rubric });
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await spawnClaude(env.CLAUDE_PATH ?? "claude", aiArgs("haiku", JUDGE), {
      cwd: join(root, "supervisor"),
      input,
      timeoutMs: AI_TIMEOUT_MS,
      env,
    });
    try {
      const out = JSON.parse(r.stdout);
      const body = String(out.result ?? "").replace(/^```(?:json)?\s*|\s*```$/g, "");
      const verdicts = JSON.parse(
        body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1),
      ).verdicts;
      if (Array.isArray(verdicts) && verdicts.length === c.rubric.length) return verdicts;
    } catch {
      // tried again below
    }
  }
  return null;
};

const report = { teeth, samples, startedAt: new Date().toISOString(), runs: [] };
let passed = true;

for (let s = 1; s <= samples; s++) {
  let score = 0;
  for (const c of cases) {
    failedCalls = [];
    const out = await ai.write(c.input);
    const run = {
      sample: s,
      case: c.id,
      message: null,
      checks: {},
      why: [],
      verdicts: null,
      pass: false,
    };
    if (c.quiet) {
      // An all-well check answer is not reported: the writer must write nothing.
      run.checks["writes nothing for news that changes nothing"] = out !== null && "quiet" in out;
      if (out !== null && "text" in out) run.message = out.text;
      if (out === null) run.why.push("the writer failed twice");
      run.pass = run.checks["writes nothing for news that changes nothing"];
    } else if (out === null || !("text" in out)) {
      run.why.push(
        out === null
          ? "the writer failed twice"
          : "the writer wrote nothing",
      );
    } else {
      run.message = out.text;
      const fixed = fixedChecks(c, out.text);
      run.checks = fixed.checks;
      run.why = fixed.why;
      const verdicts = await judge(c, out.text);
      run.verdicts = verdicts;
      if (verdicts === null) run.why.push("the judge gave no verdict: not evaluated");
      else for (const v of verdicts) run.checks[`judge: ${v.criterion}`] = v.pass === true;
      run.pass = verdicts !== null && Object.values(run.checks).every(Boolean);
    }
    // The supervisor tries a call twice; a case that needed the second try was one miss from no answer.
    run.checks["the writer's first call gives a usable reply"] = failedCalls.length === 0;
    run.pass &&= failedCalls.length === 0;
    if (run.pass) score++;
    report.runs.push(run);
    const failed = Object.entries(run.checks)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    console.log(`sample ${s} ${c.id}: ${run.pass ? "pass" : "FAIL"}`);
    for (const f of failed) console.log(`  failed: ${f}`);
    for (const w of run.why) console.log(`  why: ${w}`);
    if (!run.pass && run.verdicts)
      for (const v of run.verdicts.filter((v) => !v.pass)) console.log(`  judge: ${v.why}`);
  }
  const ok = !only && score === cases.length;
  passed &&= ok;
  console.log(`sample ${s}: ${score} of ${cases.length}`);
}
report.pass = passed;
if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
rmSync(root, { recursive: true, force: true });
console.log(`${teeth ? "teeth: " : ""}${passed ? "PASS" : "FAIL"}`);
process.exit(passed ? 0 : 1);
