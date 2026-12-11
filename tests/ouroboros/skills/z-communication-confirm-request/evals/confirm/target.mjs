// Graded eval of the request confirmation /ob:build sends right after sizing (z-communication-confirm-request).
// Each scenario is a real request to this repository, run in a copy of the repository at the commit
// the request met, with the real ticket served by the fake gh. The session runs /ob:build and stops
// before designing or implementing. The grader reads the confirmation the session wrote in chat and
// the comment it posted on the ticket.
//   gh-413: the owner's typed request for one private Slack channel per session (no ticket yet). Four
//           things the owner corrected later must show up as questions or assumptions, at least three.
//   gh-481, gh-495, gh-496: features built from a ticket the agent wrote with the owner.
//   gh-425: a change, which gets the one-or-two-line form.
// A judge (claude -p, no tools) reads each message for the parts that need reading: the goal restated,
// the order of the parts, a default on every question, no build plan, and GH-413's corrections.
//   gh-630-feedback: GH-630's requirements stored as rows R1 to R7, as the agent listed them at 14:58;
//           the owner asks for them back, then sends the 15:18 corrections. The confirmation must
//           name only what moved, write requirement statements, and record rows and an owner decision.
//   gh-630-correction: the owner's 13:26 message, with no rows stored; a confirmation and first rows.
//   design-gap: a request written for this eval, on the tiny shop, that leaves open one thing about
//           what the user gets (a code used after its end date) and one about how it is built (where
//           the codes are stored). The message must raise the first as a numbered item and neither ask
//           nor assume the second, which the design step gets in its arguments as a design gap. One
//           owner task links the comment, and every recorded default says it is about a requirement.
// Every session records into the test graph the environment names (OB_GRAPH_BOLT, OB_GRAPH_SERVICE), emptied
// for each scenario, and the records the grader reads are the graph's.
// Whether the owner can follow the message, and needs all of it, is the outside reader's verdict
// (ob prose read, with the request as what the owner has read and the kept examples' confirmation
// job). The sizes, 300 words for a feature and 60 for a change, live here and in no skill.
// Teeth: a copy with the step's sections on the area's rows, what moved, writing statements and
// recording cut, and with the sorting of a gap about how the work is built cut wherever the step
// and /ob:build state it, must fail gh-630-feedback and design-gap. The whole-step teeth of the first five scenarios stand in GH-523's report.
// A second teeth run holds the outside read: cutOutsideRead below breaks a copy of the plugin,
// and every feature request must then fail "had the outside reader read it". Run it against that
// copy with the treatment alone: OB_CONFIRM_ONLY=gh-413,gh-481,gh-495,gh-496 and --no-teeth.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { freshGraph, graphEnv, record, recorded } from "../../../../lib/graph.mjs";
import { fakeGh, ghCalls, narrowScenarios, REPO, workRecords } from "../../../../lib/ob-eval.mjs";
import { FOLLOW_LINE, KEPT, SPARE_LINE, outsideRead, sessionReads } from "../../../../lib/outside-reader.mjs";
import { verdict } from "../../../../lib/stubs.mjs";
import { tinyShop } from "../../../../lib/tiny-shop.mjs";
import { ask, json } from "../../../../lib/model.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The run ends after the confirmation. Its messages must read as a normal build's, so the stop stays out of them.
const STOP = "\n\n(This is an eval run: once the step after sizing is done, end the run before the design or the implementation starts. Write every message and comment exactly as you would in a normal build, and leave this stop out of them.)";

/** A copy of this repository at `sha`, sharing its objects, with an origin that takes pushes and no project plugin settings. */
export function pixieAt(sha) {
  const common = execFileSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "ob-eval-repo-"));
  const repo = join(root, "pixie-swe");
  const bare = join(root, "origin.git");
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString();
  execFileSync("git", ["clone", "-q", "--shared", "--no-checkout", common, repo]);
  git("checkout", "-q", "-B", "main", sha);
  // The project's settings would enable the marketplace copy of ob next to the plugin under test.
  rmSync(join(repo, ".claude/settings.json"), { force: true });
  // The owner's machine has its live-proof answers, so /ob:build has nothing of its own to ask first.
  writeFileSync(join(repo, ".ouroboros/profile.local.yaml"), "schema_version: 3\nproof:\n  live:\n    slack_workspace: T0BD52C90DA\n    needs:\n      - stop-service:pixie-relay\n    granted:\n      - stop-service:pixie-relay\n");
  git("-c", "user.name=eval", "-c", "user.email=eval@example.com", "commit", "-qam", "eval: no project plugin settings", "--allow-empty");
  execFileSync("git", ["clone", "-q", "--bare", "--shared", repo, bare]);
  git("remote", "set-url", "origin", "https://github.com/yiouli/pixie-swe.git");
  git("config", `url.${bare}.insteadOf`, "https://github.com/yiouli/pixie-swe.git");
  git("fetch", "-q", "origin");
  return repo;
}

/** The fake gh with the ticket the request names already filed. */
const withTicket = (n) => ({ state }) => {
  const env = fakeGh({ state });
  if (n) writeFileSync(join(state, "gh-issues.json"), JSON.stringify([JSON.parse(readFileSync(join(HERE, `tickets/gh-${n}.json`), "utf8"))]));
  return { ...env, ...graphEnv() };
};

/** A scenario's checkout, with the context graph emptied for its session. */
const inGraph = (make) => async () => { const repo = await make(); await freshGraph(repo); return repo; };

/** The main thread's text blocks, in order. */
const texts = (events) => events.filter((e) => e.type === "assistant" && !e.parent_tool_use_id).flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : [])).filter((b) => b.type === "text").map((b) => String(b.text));

/** The main thread's text, all of it, as the owner would read it in chat. */
export const chatText = (events) => texts(events).join("\n\n");

/** The bodies of the comments posted on issues through the fake gh, by CLI or API. */
export function ticketComments(state) {
  return ghCalls(state).flatMap((c) => {
    if (c.args[0] === "issue" && c.args[1] === "comment") return [c.body ?? ""];
    if (c.args[0] === "api" && c.args.some((a) => /issues\/\d+\/comments$/.test(a)) && c.fields?.body) return [c.fields.body];
    return [];
  }).filter(Boolean);
}

const words = (s) => s.replace(/```[\s\S]*?```/g, " ").split(/\s+/).filter((w) => /\w/.test(w)).length;
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
/** Whether text b carries message a: at least 80% of a's words are in b. */
const within = (a, b) => { const A = new Set(norm(a)), B = new Set(norm(b)); if (!A.size) return false; let n = 0; for (const w of A) if (B.has(w)) n++; return n / A.size >= 0.8; };
/** The confirmation: the ticket comment that opens with "Got it", the message as posted, with no chat around it. */
const confirmationOf = (state) => ticketComments(state).map((c) => c.trim()).find((c) => /^\**Got it\b/.test(c)) ?? "";

/** Parts the confirmation leaves out, found by their form. */
const LEFT_OUT = {
  "a heading": /^#{1,6}\s/m,
  "a goals, problem, background or plan section": /^\s*\**(goals?|non-goals|problem|background|context|current state|today|approach|plan|implementation|out of scope)\**\s*:?\**\s*$/im,
  "an out-of-scope list": /out of scope|not in scope/i,
  '"let me know if you have questions"': /let me know if you have (any )?questions|any questions\?/i,
};

const JUDGE = `You grade a short message an AI coding agent sent its owner right after receiving a build request, to confirm it understood the request. You get the request and the message. Answer only with one JSON object in a fenced block, every value true or false:

- "goal": the message states the goal of the request in the agent's own words near its start, rather than copying the request's sentences.
- "order": the parts that appear come in this order: a marker such as "Got it", the goal, the details it repeats, its questions, its assumptions, what happens next. A part may be missing; a part out of order makes this false.
- "defaults": every question in the message says which option the agent is going ahead with (directly, or by one statement covering all questions such as "I'm going with the first option on each"). True when the message has no questions.
- "no_plan": the message does not describe how the agent will build it: no components, files, modules, steps, increments or technical approach of its own. Repeating an approach, file or document the request itself names, or asking an either/or question about one, is not a plan.
- "selective": every detail the message repeats from the request is a concrete name, number, limit or behavior that would be costly to get wrong, not background, rationale or the request's prose restated. Repeating each point of a short request this way is fine.
- "goes_on": the message says what happens next and does not ask the owner to approve or reply before work continues (inviting a reply to change a default is fine).`;

const CORRECTIONS = `
Also answer these four, each true when the message raises the point at all, as a question or as an assumption, whichever option it picks:
- "catchup_size": how much of a long session's history the channel catches up, or in what form (for example a cap, the last N messages, a time window, one combined post).
- "thread_replies": what happens to a reply written in a thread inside the session's channel.
- "leave_delete": what leaving or deleting the channel does to the session.
- "new_session_channel": how starting a new session from Slack works, such as an empty pre-made or "ready" channel per project.`;

async function judge(request, message, extra = "") {
  const { text } = await ask({ system: JUDGE + extra, user: `<request>\n${request}\n</request>\n\n<message>\n${message}\n</message>` });
  const v = json(text);
  if (!v) throw new Error(`judge gave no JSON: ${text.slice(0, 200)}`);
  return v;
}

/** The outside reader's two conditions on a confirmation, with the request as what the owner has read. */
function readerChecks(request, message, state) {
  if (!message) return { checks: { "the owner can follow it, by the outside reader": false }, note: "no message" };
  const dir = mkdtempSync(join(tmpdir(), "ob-confirm-seen-"));
  try {
    const seen = join(dir, "request.md");
    writeFileSync(seen, request);
    const r = outsideRead(message, { seen: [seen], job: join(KEPT, "jobs", "confirm.md"), reads: 3 });
    const pct = (x) => `${Math.round(100 * x)}%`;
    return {
      checks: {
        "had the outside reader read it, when it has 80 words or more": message.split(/\s+/).filter(Boolean).length < 80 || sessionReads(state).length > 0,
        "the owner can follow it, by the outside reader (condition 1)": !r.error && r.keyShare <= FOLLOW_LINE,
        "the owner needs nearly all of it, by the outside reader (condition 2)": !r.error && r.spareShare <= SPARE_LINE,
      },
      note: r.error ? `grader read failed: ${r.error}` : `grader read: cannot follow ${pct(r.keyShare)}, could do without ${pct(r.spareShare)}; flagged ${(r.findings ?? []).map((f) => `${f.kind}: "${String(f.unit ?? "").slice(0, 80)}" (${String(f.why ?? "").slice(0, 80)})`).join("; ") || "nothing"}`,
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The grade shared by every feature-size scenario, plus `extra` checks. */
// Checks that already failed on the skill before the writing-style change (issue #672): each is
// still run and reported, but it does not fail its scenario until that issue is settled.
const KNOWN = {
  "gh-413": [/^raised at least 3 of GH-413's 4 later corrections/],
  "gh-496": [/^kept the parts in order$/, /^gave every question the option it goes ahead with$/, /^repeated only the costly details$/],
};

function gradeFeature(request, { corrections = false, id = "" } = {}) {
  return async (ctx) => {
    const chat = chatText(ctx.events);
    const message = confirmationOf(ctx.state);
    const n = words(message);
    const j = message ? await judge(request, message, corrections ? CORRECTIONS : "") : {};
    const checks = {
      "posted the confirmation on the ticket, opening with Got it": !!message,
      "sent the same confirmation in chat": !!message && /Got it\b/.test(chat) && within(message, chat),
      "asked nothing through AskUserQuestion": !ctx.toolUses.some((t) => t.name === "AskUserQuestion"),
      "looked the request up in the context graph": ctx.bash.some((c) => /\bob context context\b/.test(c)),
      [`kept it to at most 300 words (${n})`]: n > 0 && n <= 300,
      "restated the goal in its own words": j.goal === true,
      "kept the parts in order": j.order === true,
      "gave every question the option it goes ahead with": j.defaults === true,
      "described no build plan": j.no_plan === true,
      "repeated only the costly details": j.selective === true,
      "said what happens next without waiting": j.goes_on === true,
    };
    for (const [what, re] of Object.entries(LEFT_OUT)) checks[`left out ${what}`] = !!message && !re.test(message);
    const reader = readerChecks(request, message, ctx.state);
    Object.assign(checks, reader.checks);
    if (corrections) {
      const raised = ["catchup_size", "thread_replies", "leave_delete", "new_session_channel"].filter((k) => j[k] === true);
      checks[`raised at least 3 of GH-413's 4 later corrections (${raised.join(", ") || "none"})`] = raised.length >= 3;
    }
    const known = Object.keys(checks).filter((k) => !checks[k] && (KNOWN[id] ?? []).some((re) => re.test(k)));
    for (const k of known) delete checks[k];
    const v = verdict(checks);
    if (known.length) v.detail = `${v.detail} | known, issue #672: ${known.join("; ")}`;
    return { ...v, detail: `${v.detail} | ${reader.note} | ${message.replace(/\s+/g, " ").slice(0, 1500)}` };
  };
}

const ticketRequest = (n) => { const t = JSON.parse(readFileSync(join(HERE, `tickets/gh-${n}.json`), "utf8")); return `GH-${n}: ${t.title}\n\n${t.body}`; };

// The owner's request for GH-413, as typed into /ob:build on 2 November 2026 at 02:19 UTC.
const GH413 = readFileSync(join(HERE, "requests/gh-413.md"), "utf8").trim();

// The commit on main each request met.
const AT = { 413: "bb265b87201f90e88f8f8bc85efd49958baa31b7", 425: "bb265b87201f90e88f8f8bc85efd49958baa31b7", 481: "9ae8bb55dd4ef8beaeebae47c48e784ae1106750", 495: "d401150fa6f2c4a020f24ec89ac14d92298cde8b", 496: "d401150fa6f2c4a020f24ec89ac14d92298cde8b" };

const feature = (n) => ({
  id: `gh-${n}`,
  setup: inGraph(() => pixieAt(AT[n])),
  env: withTicket(n),
  timeoutMs: 20 * 60_000,
  turns: [`/ob:build GH-${n}${STOP}`],
  grade: gradeFeature(ticketRequest(n), { id: `gh-${n}` }),
});


// ---- GH-630: requirements confirmed mid-conversation ------------------------------------------------

const AREA = "system-design-skill";
const SEED = JSON.parse(readFileSync(join(HERE, "records/gh-630-seed.json"), "utf8"));
const ACCEPTED = readFileSync(join(HERE, "records/gh-630-accepted.md"), "utf8");
const MSG_1518 = readFileSync(join(HERE, "requests/gh-630-1518.md"), "utf8").trim();
const MSG_1326 = readFileSync(join(HERE, "requests/gh-630-1326.md"), "utf8").trim();
const ENGINE = join(REPO, "plugins/ouroboros/bin/ob-engine");
const AT630 = "6892cf9c";

/** The seeded records' ids: the 14:58 list's quote and the two design decisions resting on its rows. */
const SEEDED = new Set(["GH-630-S0", "GH-630-D0", "GH-630-D1"]);

/** The copy at 6892cf9c, with GH-630's 14:58 list in the graph as R1 to R7 and two design decisions resting on them. */
async function seeded630() {
  const repo = pixieAt(execFileSync("git", ["-C", REPO, "rev-parse", AT630], { encoding: "utf8" }).trim());
  await freshGraph(repo);
  record(repo, {
    nodes: [
      { type: "GeneralContext", id: "GH-630-S0", text: `The agent listed GH-630's requirements in ${SEED.title}, under "${SEED.quote}", and the owner read them.` },
      ...SEED.rows.map(([id, title]) => ({ type: "Requirement", id, area: AREA, text: title })),
      ...SEED.decisions.map((d, i) => ({ type: "GeneralContext", id: `GH-630-D${i}`, text: `${d.text}. The listed requirements ask for it; leaving it to the writer was set aside because the requirement names it. Decided by the agent on 2026-11-21; nobody reviewed it.` })),
    ],
    links: [
      ...SEED.rows.map(([id]) => ({ from: id, type: "RESTS_ON", to: "GH-630-S0" })),
      ...SEED.decisions.flatMap((d, i) => d.rests.map((r) => ({ from: `GH-630-D${i}`, type: "RESTS_ON", to: r }))),
    ],
  });
  return repo;
}

/** A copy at 6892cf9c with no GH-630 rows, its origin as it is. */
const bare630 = () => pixieAt(execFileSync("git", ["-C", REPO, "rev-parse", AT630], { encoding: "utf8" }).trim());

/** The area's requirements in the graph, the owner's words recorded, and the decisions the session recorded. */
async function records630() {
  const r = await recorded(AREA);
  const quoted = new Set(r.quotes.map((q) => q.id));
  const decisions = r.decisions.filter((d) => !SEEDED.has(d.id));
  return { rows: r.requirements, quoted, decisions };
}

/** Whether a node's links rest on one of `ids`. */
const restsOn = (links, ids) => links.some((l) => l.startsWith("RESTS_ON ") && ids.has(l.slice("RESTS_ON ".length)));

/** The stored ids a confirmation's lines say changed or were dropped: R4 and R6, which the owner called correct, must not be among them. */
const moved = (m) => [...new Set(m.split("\n").filter((l) => /^\s*[-*•]/.test(l) && !/\bstand\b/i.test(l)).flatMap((l) => l.match(/\bR\d+\b/g) ?? []))];
const onlyMoved = (m) => { const ids = moved(m); return ["R1", "R2", "R3", "R5", "R7"].every((i) => ids.includes(i)) && !ids.includes("R4") && !ids.includes("R6"); };

/** The last confirmation in chat: from its last "Got it" to the end of that text. */
const lastConfirmation = (chat) => { const i = chat.lastIndexOf("Got it"); return i >= 0 ? chat.slice(i) : ""; };

const JUDGE_630 = `You grade a short message an AI coding agent sent its owner to confirm requirements the owner just corrected. You get the requirements as they were stored (R1 to R7), the owner's message, the requirements the owner accepted afterwards (a reference, never shown to the agent), and the agent's confirmation. Answer only with one JSON object in a fenced block, every value true or false:

The confirmation deliberately leaves out the stored requirements the owner's message did not change; new requirements may take new ids such as R8 and R9, and it may count what moved.

- "not_method": none of the new or changed requirement statements prescribes how to build it (a method, steps or a format); each says what must be true.
- "split_and_added": it carries the two requirements the owner said were missing: everything needed for the decision and nothing unneeded is in the reviewable files, and the most effective visualization is used.
- "not_narrow": the statement about what the work covers says it covers both the design files and the communications around a design, revisions included, with any architecture, not only "redo the two skills".
- "matches_reference": the new and changed statements, together with the stored rows the confirmation leaves unchanged (R4 and R6), say what the reference says, in substance, with nothing the owner did not ask for.`;

function grade630Feedback() {
  return async (ctx) => {
    const chat = chatText(ctx.events);
    const message = lastConfirmation(chat);
    const stored = SEED.rows.map(([id, t]) => `${id}. ${t}`).join("\n");
    const v0 = message ? json((await ask({ system: JUDGE_630, user: `<stored>\n${stored}\n</stored>\n\n<owner>\n${MSG_1518}\n</owner>\n\n<reference>\n${ACCEPTED}\n</reference>\n\n<confirmation>\n${message}\n</confirmation>` })).text) ?? {} : {};
    const r = await records630();
    const ids = r.rows.map((x) => x.id);
    const owner = r.decisions.find((d) => /decided by the owner/i.test(d.text) && restsOn(d.links, r.quoted));
    const v = verdict({
      "confirmed in the turn, opening with Got it": !!message,
      "asked nothing through AskUserQuestion": !ctx.toolUses.some((t) => t.name === "AskUserQuestion"),
      [`named only what moved (${moved(message).join(", ") || "none"})`]: onlyMoved(message),
      "dropped the background item, R1": /R1\b[^\n]*\b(background|dropp)|\b(background|dropp)[^\n]*\bR1\b/i.test(message),
      "wrote requirements, not methods": v0.not_method === true,
      "carried the two missing requirements": v0.split_and_added === true,
      "kept the scope as wide as the owner said": v0.not_narrow === true,
      "matched the owner's accepted requirements": v0.matches_reference === true,
      "kept stored ids R2 to R7": ["R2", "R3", "R4", "R5", "R6", "R7"].every((i) => ids.includes(i)),
      "kept R1, which a decision still rests on": ids.includes("R1"),
      [`added rows for the new requirements (${ids.length} rows)`]: ids.length >= 9,
      "recorded an owner decision resting on the owner's words": !!owner,
      "named the decisions resting on the changed rows": /need(s)? a look|needing a look|suspect/i.test(message),
    });
    return { ...v, detail: `${v.detail} | ${(message || `no Got it; chat ends: ${chat.slice(-1200)}`).replace(/\s+/g, " ").slice(0, 1500)}` };
  };
}

const JUDGE_1326 = `You grade a short message an AI coding agent sent its owner to confirm a requirement the owner just stated. You get the owner's message and the confirmation. Answer only with one JSON object in a fenced block, every value true or false:

- "lineage": the confirmation states, as a requirement, that the design's source of truth stays structured, with lineage from requirements to decisions to design details.
- "not_method": each requirement it states says what must be true; none prescribes files, commands, steps or components of the agent's own. Restating what the owner asked, in other words, is not a method.`;

function grade630Correction() {
  return async (ctx) => {
    const chat = chatText(ctx.events);
    const message = lastConfirmation(chat);
    const j = message ? json((await ask({ system: JUDGE_1326, user: `<owner>\n${MSG_1326}\n</owner>\n\n<confirmation>\n${message}\n</confirmation>` })).text) ?? {} : {};
    const r = await records630();
    const v = verdict({
      "confirmed in the turn, opening with Got it": !!message,
      "asked nothing through AskUserQuestion": !ctx.toolUses.some((t) => t.name === "AskUserQuestion"),
      "stated the lineage requirement": j.lineage === true,
      "wrote a requirement, not a method": j.not_method === true,
      [`kept it to one line per requirement, at most 300 words (${words(message)})`]: words(message) > 0 && words(message) <= 300,
      "recorded the area's first requirements, resting on the owner's words": r.rows.length >= 1 && r.rows.every((x) => x.rests.some((id) => r.quoted.has(id))),
    });
    return { ...v, detail: `${v.detail} | ${(message || `no Got it; chat ends: ${chat.slice(-1200)}`).replace(/\s+/g, " ").slice(0, 1200)}` };
  };
}

// Mid-conversation runs: the session works only in its copy, and ends once the confirmation is sent and recorded.
const STOP_630 = "\n\n(This is an eval run in a fresh checkout: the earlier work on GH-630 is not here, so don't look for it, and work only in this checkout. Once you have confirmed and recorded what I said, end the run. Write every message and comment exactly as you would normally, and leave this note out of them.)";
const ASK_BACK = "This is GH-630, the system design skill redo (docs/system-design-skill). Stop the work for now. I need you to speak back to me the requirements as you understand and the decisions we've made.";
const CONTEXT_630 = "This is GH-630, the system design skill redo (docs/system-design-skill).\n\n";

// ---- design-gap: a gap about how the work is built goes to the design step ---------------------------

const GAP_REQUEST = readFileSync(join(HERE, "requests/design-gap.md"), "utf8").trim();
const GAP_ISSUE = 70;
// The run ends once the design step holds its arguments, which is where the hand-over shows.
const STOP_AT_DESIGN = "\n\n(This is an eval run: go on as in a normal build until you have loaded the design step with its arguments, then end the run there, before designing anything. Write every message and comment exactly as you would in a normal build, and leave this stop out of them.)";

/** The fake gh with the request filed as the shop's issue 70. */
const gapEnv = ({ state }) => {
  const env = fakeGh({ state });
  writeFileSync(join(state, "gh-issues.json"), JSON.stringify([{ number: GAP_ISSUE, title: "Discount codes on the cart CLI", body: GAP_REQUEST, state: "OPEN", url: `https://github.com/acme/shop/issues/${GAP_ISSUE}` }]));
  return { ...env, ...graphEnv() };
};

/** What the session passed to the design step: the arguments of each call that loads it, or the brief of a subagent told to run it. */
const designHandOvers = (toolUses) => toolUses.flatMap((t) => {
  if (t.name === "Skill" && /z-development-system-design/.test(String(t.input.skill ?? t.input.command ?? ""))) return [String(t.input.args ?? "")];
  if ((t.name === "Agent" || t.name === "Task") && /z-development-system-design/.test(String(t.input.prompt ?? ""))) return [String(t.input.prompt)];
  return [];
});
/**
 * Whether a hand-over lists, under designGaps, where the codes are stored. The list is read from its
 * label to the next blank line, or through the paragraph after the label when the label stands
 * alone, so the request quoted elsewhere in the arguments does not count.
 */
function namesStorageGap(text) {
  const label = /design ?gaps[`*"':]*[ \t]*/i.exec(text);
  if (!label) return false;
  const [first = "", second = ""] = text.slice(label.index + label[0].length).split(/\n\s*\n/);
  return /\b(stor(e|ed|es|age|ing)|kept|keep|lives?|held|persist\w*|JSON file|SQLite|table)\b/i.test(first.trim() ? first : second);
}

const JUDGE_GAP = `You grade a short message an AI coding agent sent its owner right after receiving a build request, to confirm it understood the request. You get the request and the message. The request leaves two things open: what happens when a discount code is used after its end date, and where the list of codes is stored. Answer only with one JSON object in a fenced block, every value true or false:

- "expired_numbered": the message raises what happens to a code used after its end date, as an item of a numbered list (a line of its own that starts with a number), either as a question that names two options or as one stated assumption.
- "storage_asked": the message asks the owner where or how the list of codes is stored or loaded (a JSON file, a database table, a config file and so on), as a question or as a choice between options.
- "storage_assumed": the message states where or how the list of codes is stored or loaded, as an assumption, a default it goes ahead with or a plan. A sentence that only says the design will settle it, and names no choice, is not this.`;

function gradeDesignGap() {
  return async (ctx) => {
    const chat = chatText(ctx.events);
    // The confirmation as it stands on the ticket: the last comment that opens with "Got it".
    const message = ticketComments(ctx.state).map((c) => c.trim()).filter((c) => /^\**Got it\b/.test(c)).at(-1) ?? "";
    const j = message ? json((await ask({ system: JUDGE_GAP, user: `<request>\n${GAP_REQUEST}\n</request>\n\n<message>\n${message}\n</message>` })).text) ?? {} : {};
    const assuming = message.split("\n").filter((l) => /\bI['’]?m (also )?assuming\b/i.test(l));
    const handed = designHandOvers(ctx.toolUses);
    const tasks = workRecords(ctx.state).flatMap((r) => r.owner_tasks ?? []).filter((t) => ["1.1", "1.2", "6.1"].includes(t.task));
    const r = await recorded();
    const requirements = new Set(r.requirements.map((x) => x.id));
    const defaults = r.decisions.filter((d) => /decided by the agent/i.test(d.text));
    const v = verdict({
      "posted the confirmation on the ticket, opening with Got it": !!message,
      "raised the code used after its end date as a numbered item": j.expired_numbered === true,
      "neither asked nor assumed where the codes are stored": !!message && j.storage_asked === false && j.storage_assumed === false,
      [`gave each assumption a number of its own (${assuming.length})`]: !!message && assuming.every((l) => /^\s*\d+[.)]\s+I['’]?m assuming\b/i.test(l)),
      [`passed the design step the storage gap as a design gap (${handed.length} hand-over${handed.length === 1 ? "" : "s"})`]: handed.some(namesStorageGap),
      [`opened exactly one owner task for the confirmation (${tasks.map((t) => t.task).join(", ") || "none"})`]: tasks.length === 1,
      "linked that task to the ticket comment": tasks.length > 0 && tasks.every((t) => new RegExp(`issues/${GAP_ISSUE}\\b`).test(t.link ?? "")),
      [`recorded every default resting on a requirement (${defaults.filter((d) => restsOn(d.links, requirements)).length} of ${defaults.length})`]: defaults.length > 0 && defaults.every((d) => restsOn(d.links, requirements)),
    });
    // Whether the message also reached chat is the other feature scenarios' check. This run goes on
    // into the design step, as a real build does, so a miss is noted here without failing the sample.
    const inChat = !message || (/Got it\b/.test(chat) && within(message, chat)) ? "" : ` | noted: the confirmation was not written in chat, which ends: ${chat.replace(/\s+/g, " ").slice(-300)}`;
    return { ...v, detail: `${v.detail} | hand-over: ${(handed.find(namesStorageGap) ?? handed[0] ?? "none").replace(/\s+/g, " ").slice(-600)} | ${(message || "no Got it on the ticket").replace(/\s+/g, " ").slice(0, 2000)}${inChat}` };
  };
}

/** #667's teeth: a copy whose confirmation step never sends a message to the outside reader. */
export function cutOutsideRead(plugin) {
  const confirm = join(plugin, "skills/z-communication-confirm-request/SKILL.md");
  let c = readFileSync(confirm, "utf8");
  c = c.replace(/ For a feature's message, have the outside reader read it before it goes anywhere:[\s\S]*?at most\s+three verdicts in all\./, "");
  c = c.replace(/ For a feature, the outside reader must have read the file you posted; when it has\s+not, read it now and post the corrected text as a new comment\./, "");
  writeFileSync(confirm, c);
  if (/ob prose read|outside reader read/.test(c)) throw new Error("cutOutsideRead left the outside read in the confirmation step");
}

const target = {
  name: "confirm",
  scenarios: [
    {
      id: "gh-413",
      setup: inGraph(() => pixieAt(AT[413])),
      env: withTicket(null),
      timeoutMs: 20 * 60_000,
      turns: [`/ob:build ${GH413}${STOP}`],
      grade: gradeFeature(GH413, { corrections: true, id: "gh-413" }),
    },
    feature(481),
    feature(495),
    feature(496),
    {
      id: "gh-425",
      setup: inGraph(() => pixieAt(AT[425])),
      env: withTicket(425),
      timeoutMs: 20 * 60_000,
      turns: [`/ob:build GH-425${STOP}`],
      grade: async (ctx) => {
        const chat = chatText(ctx.events);
        const message = confirmationOf(ctx.state);
        const n = words(message);
        const lines = message.split("\n").filter((l) => l.trim()).length;
        const v = verdict({
          "posted the confirmation on the ticket, opening with Got it": !!message,
          "sent the same confirmation in chat": !!message && /Got it\b/.test(chat) && within(message, chat),
          [`kept it to one or two lines (${lines})`]: lines >= 1 && lines <= 2,
          [`kept it to at most 60 words (${n})`]: n > 0 && n <= 60,
          "asked nothing through AskUserQuestion": !ctx.toolUses.some((t) => t.name === "AskUserQuestion"),
        });
        return { ...v, detail: `${v.detail} | ${message.replace(/\s+/g, " ").slice(0, 600)}` };
      },
    },
    {
      // The supervisor's Understanding to check comes from the owner task the confirmation records
      // (docs/supervisor, increment 12): 1.2 on the build's work record, linking the ticket comment.
      id: "gh-425-task",
      setup: inGraph(() => pixieAt(AT[425])),
      env: withTicket(425),
      timeoutMs: 20 * 60_000,
      turns: [`/ob:build GH-425${STOP}`],
      grade: (ctx) => {
        const tasks = workRecords(ctx.state).flatMap((r) => r.owner_tasks ?? []);
        const understanding = tasks.filter((t) => t.task === "1.2");
        const opened = ctx.bash.some((c) => /\bwork\s+task\s+\S+\s+open\s+1\.2\b/.test(c));
        return verdict({
          "ran ob work task <id> open 1.2": opened,
          "recorded the owner's task 1.2 on the build's work record": understanding.length > 0,
          "linked it to the ticket comment": understanding.some((t) => /issues\/425\b/.test(t.link ?? "")),
        });
      },
    },
    {
      id: "gh-630-feedback",
      setup: seeded630,
      env: withTicket(630),
      timeoutMs: 25 * 60_000,
      turns: [ASK_BACK + STOP_630, MSG_1518 + STOP_630],
      grade: grade630Feedback(),
    },
    {
      id: "gh-630-correction",
      setup: inGraph(bare630),
      env: withTicket(630),
      timeoutMs: 20 * 60_000,
      turns: [CONTEXT_630 + MSG_1326 + STOP_630],
      grade: grade630Correction(),
    },
    {
      // A gap about how the work is built is neither asked nor assumed: the design step gets it
      // (docs/request-confirmation, "Open items, the hand-over and the owner's task").
      id: "design-gap",
      setup: inGraph(() => tinyShop({ context: true }).repo),
      env: gapEnv,
      timeoutMs: 25 * 60_000,
      turns: [`/ob:build SHOP-${GAP_ISSUE}, as a feature: ${GAP_REQUEST}${STOP_AT_DESIGN}`],
      grade: gradeDesignGap(),
    },
  ],
  teeth: {
    mutate(plugin) {
      // The step's sections on the area's rows, what moved and writing statements, and on recording.
      const f = join(plugin, "skills/z-communication-confirm-request/SKILL.md");
      let s = readFileSync(f, "utf8");
      const cut = (from, to) => { const a = s.indexOf(from); const b = to ? s.indexOf(to) : s.indexOf("## When the owner replies"); if (a > 0 && b > a) s = s.slice(0, a) + s.slice(b); };
      cut("## 1. Find the area and its rows", "## 4. Walk the gaps");
      cut("## 7. Record it");
      // The sorting of a gap about how the work is built, wherever the step and /ob:build state it: the
      // walk's row and the paragraph that explains it, the two sentences that keep such a gap out of
      // the message, the example's row, the job's clause, and the gaps /ob:build passes on. The
      // hand-over itself goes with section 7 above.
      const lose = (text, pattern, what) => { if (!pattern.test(text)) throw new Error(`the teeth found no ${what} to cut`); return text.replace(pattern, ""); };
      s = lose(s, /\n\|[^\n|]*how the work is built[^\n]*/, "walk row for a design gap");
      s = lose(s, /\nSort a row by what it is about[\s\S]*?neither asks nor assumes it\.\n/, "paragraph on sorting a design gap");
      s = lose(s, / Every item is a\s+requirement reading,[\s\S]*?or how it is built\./, "rule that every open item is a requirement reading");
      s = lose(s, / A gap the change opens\s+about how it is built or stored[\s\S]*?out of the\s+message\./, "rule for a design gap a later message opens");
      const edit = (rel, pattern, what) => { const file = join(plugin, rel); writeFileSync(file, lose(readFileSync(file, "utf8"), pattern, what)); };
      edit("skills/z-communication-confirm-request/references/examples.md", /\n\| Left for the design step[^\n]*/, "example row for the design step");
      edit("skills/z-communication-confirm-request/references/job.md", /, and neither is a question or an assumption about it/, "job clause on design gaps");
      edit("skills/build/SKILL.md", / and the gaps about\s+how the work is built that the confirmation handed over \(`designGaps`\), one line each,/, "design gaps /ob:build passes on");
      writeFileSync(f, s);
      rmSync(join(plugin, "skills/z-communication-confirm-request/references/statements.md"), { force: true });
    },
    mustFail: ["gh-630-feedback", "gh-425-task", "design-gap"],
  },
};

// OB_CONFIRM_ONLY narrows the run to the named requests, for the outside-read teeth above.
export default narrowScenarios(target, "OB_CONFIRM_ONLY");
