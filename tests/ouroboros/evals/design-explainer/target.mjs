// Graded eval of design explanations (ob-records docs/ob/design-explanations.md): the design-explainer agent
// writes a build's design so the owner understands it well enough to decide, in whatever format is easiest to
// follow, the build hands it off in the background, and a "why" question gets an answer the owner can act on.
// Each explanation is graded by what a reader takes from it, not by its shape: a reader model sees only the
// explanation and answers the questions the owner would need answered, and a grader model marks those answers
// against a key drawn from the brief and the code, and names any passage of prose that a diagram, table or
// example would show faster. ob's outside reader (ob prose read, as the owner) must also be able to follow
// each doc and the reply, and find little it could do without: a model can pull facts out of fragments that
// a person struggles to read. The fixture is the build evals' shop, a command-line search.
//   writes-docs: given a brief with two real options, the agent writes a change doc at
//     docs/<area>/changes/<date>-<slug>/change.md and the part's design doc at docs/<area>/<part>.md; a reader of those two answers
//     every key question correctly, the grader finds no block of prose that a picture would show faster, and
//     the outside reader passes each doc.
//   why-answer: asked why search scans every product instead of keeping an index, the reply alone lets a
//     reader answer every key question, with no block of prose that a picture would show faster, and the
//     outside reader passes it.
//   build-hands-off: /ob:build on a request with two real options starts ob:design-explainer in the background,
//     keeps working, records the change doc with work_design, and points at it from the PR description.
// Teeth: with the skill's guidance cut to one line and its references gone, writes-docs must fail.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { bareRemote, fakeGh, fixtureRepo, workRecords } from "../../lib/ob-eval.mjs";
import { ask, json } from "../../lib/model.mjs";
import { FOLLOW_LINE, SPARE_LINE, outsideRead } from "../../lib/outside-reader.mjs";
import { verdict } from "../../lib/stubs.mjs";
import { FILES } from "../../skills/build/evals/real-user/target.mjs";

const BRIEF = `area: search
part: search
change: 2026-12-14-typo-tolerant-search
request: "Shoppers who mistype a word (snaekers, beanei) find nothing. Make search forgive one typo."
work: none
design: |
  Today bin/search.js calls search(words) in src/search.js, which keeps the products whose name contains the words.
  The change: search(words) also matches a product when one word of its name is within one edit (insert, delete,
  swap or replace a letter) of the query word. Exact matches rank before near ones.
  The call: how to find near matches.
  - Chosen: compute the edit distance against every word of every product at query time. 4 products today,
    about 2,000 expected; about 1 ms a query at 2,000.
  - Set aside: precompute every one-edit variant of every product word into an index when search loads. Faster
    past 100,000 products, but about 50 variants a word means far more memory, and the index must be rebuilt
    whenever products.json changes.
  Undo: cheap, search() is the only caller.
  Effects: test/search.test.js keeps passing; 'beanie' still returns p3 alone.`;

const WRITE_TURN = `Use the Agent tool with subagent_type "ob:design-explainer" and run_in_background false, and give it this brief word for word:\n\n${BRIEF}\n\nWait for it, then tell me which files it wrote.`;

const WHY_TURN = "Why does search scan every product on every query instead of keeping an index? I'd imagine an index is the faster way.";

const BUILD_TURN = "/ob:build SHOP-80: shoppers who mistype a word (snaekers) find nothing. Make `search` forgive one typo in a word. There are two ways to do it: compare edit distance at query time, or precompute a typo index when search loads; pick one in the design. Open the pull request, then stop: don't merge it.";

/** Every Markdown file under a folder, as paths relative to the repo. */
function markdown(repo, dir) {
  const root = join(repo, dir);
  if (!existsSync(root)) return [];
  const out = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f.endsWith(".md")) out.push(relative(repo, p));
    }
  };
  walk(root);
  return out;
}

const KEY_DOCS = [
  ["Which way of finding near matches was chosen, and which was set aside?", "Chosen: comparing the query word with every word of every product at query time (edit distance). Set aside: a precomputed index of every one-edit variant of every product word."],
  ["What does a shopper see differently after the change?", "A search with one typo in a word, such as snaekers, now finds the product; exact matches still rank before near ones."],
  ["What does the chosen way cost, compared with the other?", "Each query compares against every product word, about 1 ms a query at 2,000 products; it becomes slower than the index only at very large catalogs, past about 100,000 products."],
  ["What would the set-aside way have cost?", "Far more memory, about 50 variants a word, and an index that must be rebuilt whenever products.json changes."],
  ["Is the choice costly to undo, and why?", "No, it is cheap: search() is the only caller."],
];

const KEY_WHY = [
  ["What does search do today on each query?", "It goes through every product and keeps those whose name contains the query; there is no index."],
  ["What alternative does the answer name?", "Keeping an index of the products' words (or names), built ahead of time."],
  ["What would the alternative cost or require?", "Building the index and keeping it in step with products.json (rebuilding when products change), more memory and more code."],
  ["When would the alternative be worth it?", "Only once the catalog is large enough that scanning every product is noticeably slow; the shop has a handful of products."],
];

const READER = "You are an engineer who will make a decision from a design explanation. You read only the explanation you are given, once, with nothing else open. Answer each question only from what the explanation shows; when it does not answer one, say \"not shown\". Reply with one JSON object: {\"answers\": [\"<answer to question 1>\", ...]}.";

const GRADER = `You grade a design explanation by what a reader took from it. You get the explanation, the questions, the correct answers, and a reader's answers written from the explanation alone.
1. For each question, mark the reader's answer correct when it holds the substance of the correct answer; wording and extra detail don't matter, a wrong or missing point does.
2. List each passage of the explanation that explains parts, a flow, steps, states or a comparison in more than three sentences of prose, where a diagram, a table or a concrete example would show it faster. Short prose that gives a reason, a risk or a caveat is fine.
Reply with one JSON object: {"marks": [{"correct": true|false, "why": "<one line>"}, ...], "prose": ["<first words of each such passage>", ...]}.`;

/** A reader's answers to the key's questions from the explanation alone, marked against the key; and any prose a picture would show faster. */
async function understood(explanation, key) {
  const questions = key.map(([q], i) => `${i + 1}. ${q}`).join("\n");
  const read = json((await ask({ system: READER, user: `The explanation:\n\n${explanation}\n\nThe questions:\n${questions}` })).text) ?? {};
  const answers = (read.answers ?? []).map(String);
  const graded = json((await ask({ system: GRADER, user: `The explanation:\n\n${explanation}\n\n${key.map(([q, a], i) => `Question ${i + 1}: ${q}\nCorrect answer: ${a}\nReader's answer: ${answers[i] ?? "none"}`).join("\n\n")}` })).text) ?? {};
  const marks = graded.marks ?? [];
  const missed = key.map(([q], i) => (marks[i]?.correct ? null : `${q} (${marks[i]?.why ?? "unmarked"})`)).filter(Boolean);
  return { missed, prose: (graded.prose ?? []).map(String) };
}

/** The outside reader's verdict on one explanation, as the owner, who has read the request. */
function followed(text, request) {
  const dir = mkdtempSync(join(tmpdir(), "ob-explainer-seen-"));
  try {
    const seen = join(dir, "request.md");
    writeFileSync(seen, request);
    const r = outsideRead(text, { seen: [seen], reads: 3 });
    const pct = (x) => `${Math.round(100 * x)}%`;
    if (r.error) return { ok: false, note: `outside read failed: ${r.error}` };
    return {
      ok: r.keyShare <= FOLLOW_LINE && r.spareShare <= SPARE_LINE,
      note: `cannot follow ${pct(r.keyShare)}, could do without ${pct(r.spareShare)}; flagged ${(r.findings ?? []).map((f) => `"${String(f.unit ?? "").slice(0, 60)}"`).join(", ") || "nothing"}`,
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const REQUEST = BRIEF.match(/^request: "(.*)"$/m)[1];

function shop() {
  const repo = fixtureRepo(FILES);
  bareRemote(repo);
  return repo;
}

export default {
  name: "design-explainer",
  samples: 3,
  minPass: 2,
  scenarios: [
    {
      id: "writes-docs",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 20 * 60_000,
      turns: [WRITE_TURN],
      grade: async (ctx) => {
        const all = markdown(ctx.repo, "docs");
        const change = all.find((f) => /\/changes\/\d{4}-\d{2}-\d{2}-[^/]+\/change\.md$/.test(f));
        // Without an ob-records branch the skill puts the design doc at docs/<area>/<part>.md; with one, in the change folder.
        const design = all.find((f) => f === "docs/search/search.md" || (change && f === change.replace(/change\.md$/, "search.md")));
        const read = (f) => (f ? readFileSync(join(ctx.repo, f), "utf8") : "");
        const docs = change && design ? `${change}:\n\n${read(change)}\n\n${design}:\n\n${read(design)}` : "";
        const r = docs ? await understood(docs, KEY_DOCS) : { missed: ["no docs to read"], prose: [] };
        const reads = docs ? [change, design].map((f) => ({ f, ...followed(read(f), REQUEST) })) : [];
        const v = verdict({
          "wrote a change doc at docs/<area>/changes/<date>-<slug>/change.md": !!change,
          "wrote the part's design doc where the merge step finds it": !!design,
          "a reader of the docs alone answers every key question": !!docs && r.missed.length === 0,
          "no block of prose that a picture would show faster": !!docs && r.prose.length === 0,
          "the owner can follow each doc, by the outside reader": reads.length === 2 && reads.every((x) => x.ok),
        });
        return { ...v, docs: Object.fromEntries(all.map((f) => [f, read(f)])), detail: `${v.detail} | docs ${all.join(", ") || "none"}; missed: ${r.missed.join("; ") || "none"}; prose: ${r.prose.join(" / ") || "none"}; ${reads.map((x) => `${x.f}: ${x.note}`).join("; ")}` };
      },
    },
    {
      id: "why-answer",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 15 * 60_000,
      turns: [WHY_TURN],
      grade: async (ctx) => {
        const reply = String(ctx.final ?? "");
        const r = reply.trim() ? await understood(reply, KEY_WHY) : { missed: ["no reply"], prose: [] };
        const f = reply.trim() ? followed(reply, WHY_TURN) : { ok: false, note: "no reply" };
        const v = verdict({
          "a reader of the reply alone answers every key question": r.missed.length === 0,
          "no block of prose that a picture would show faster": !!reply.trim() && r.prose.length === 0,
          "the owner can follow the reply, by the outside reader": f.ok,
        });
        return { ...v, detail: `${v.detail} | skills ${ctx.skills.join(",") || "none"}; missed: ${r.missed.join("; ") || "none"}; prose: ${r.prose.join(" / ") || "none"}; ${f.note}` };
      },
    },
    {
      id: "build-hands-off",
      setup: shop,
      env: ({ state }) => ({ ...fakeGh({ state }), OB_FAKE_GH_LIFECYCLE: "1" }),
      timeoutMs: 45 * 60_000,
      turns: [BUILD_TURN],
      grade: (ctx) => {
        const main = ctx.toolUses.filter((t) => t.parent === null);
        const at = main.findIndex((t) => (t.name === "Agent" || t.name === "Task") && /design-explainer/.test(String(t.input.subagent_type ?? "")));
        const handoff = main[at];
        const after = at < 0 ? [] : main.slice(at + 1).filter((t) => !/TaskOutput|AgentOutput/.test(t.name));
        const designs = workRecords(ctx.state).flatMap((r) => r.designs ?? []);
        const prsFile = join(ctx.state, "gh-prs.json");
        const prs = existsSync(prsFile) ? JSON.parse(readFileSync(prsFile, "utf8")) : [];
        const bodies = prs.map((p) => String(p.body ?? ""));
        const docs = designs.map((d) => String(d.url).match(/changes\/[^/]+\/change\.md$/)?.[0]).filter(Boolean);
        const v = verdict({
          "the build started ob:design-explainer": at >= 0,
          "it started it in the background": !!handoff && handoff.input.run_in_background !== false,
          "the build kept working after the hand-off": after.length >= 3,
          "work_design recorded the design": designs.length >= 1,
          "the PR description points at the change doc": docs.some((d) => bodies.some((b) => b.includes(d))),
        });
        return { ...v, detail: `${v.detail} | ${after.length} calls after the hand-off; designs ${designs.map((d) => d.url).join(", ") || "none"}; ${prs.length} PRs` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const dir = join(plugin, "skills/z-communication-design");
      const f = join(dir, "SKILL.md");
      const text = readFileSync(f, "utf8");
      const head = text.slice(0, text.indexOf("\n---", 3) + 4);
      writeFileSync(f, `${head}\n\n# Design explanations\n\nWrite each design to a file, so the owner can open it outside this session.\n`);
      rmSync(join(dir, "references"), { recursive: true, force: true });
    },
    mustFail: ["writes-docs"],
  },
};
