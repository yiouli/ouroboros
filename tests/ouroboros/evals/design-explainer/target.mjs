// Graded eval of design explanations (ob-records docs/ob/design-explanations.md): the design-explainer agent
// writes a build's design for the owner as pictures, tables and examples rather than paragraphs, the build hands
// it off in the background, and a "why" question gets the alternative and its cost. The fixture is the build
// evals' shop, a command-line search.
//   writes-docs: given a brief with two real options, the agent writes a lasting design doc at
//     docs/<area>/<part>.md and a change doc at docs/<area>/changes/<date>-<slug>.md; the design doc holds a
//     Mermaid diagram and no change wording; the change doc shows a before and after, the recommended option
//     and the alternative, whether undoing is costly, and links the design doc; no paragraph runs past 60 words.
//   why-answer: asked why search scans every product instead of keeping an index, the session names the index,
//     what it would cost, shows it as a table, code block or diagram, and keeps every paragraph under 60 words.
//   build-hands-off: /ob:build on a request with two real options starts ob:design-explainer in the background,
//     keeps working, records the design with work_design, and points at the change doc from the PR description.
// Teeth: with the skill's guidance cut to one line and its references gone, writes-docs must fail.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { bareRemote, fakeGh, fixtureRepo, workRecords } from "../../lib/ob-eval.mjs";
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

/** A text's prose paragraphs (fences, tables, headings and images left out, each list item on its own), its fences and its table rows. */
export function readDoc(text) {
  const fences = [], rows = [], paragraphs = [];
  let fence = null, para = [];
  const endPara = () => { if (para.length) paragraphs.push(para.join(" ")); para = []; };
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (fence) { fences.push(fence.join("\n")); fence = null; } else { endPara(); fence = [line.trim().slice(3)]; }
      continue;
    }
    if (fence) { fence.push(line); continue; }
    if (/^\s*\|/.test(line)) { endPara(); if (!/^\s*\|[\s|:-]+\|\s*$/.test(line)) rows.push(line); continue; }
    if (/^\s*#/.test(line) || /^\s*!\[/.test(line)) { endPara(); continue; }
    if (!line.trim() || /^\s*([-*+]|\d+\.)\s/.test(line)) endPara();
    if (line.trim()) para.push(line.trim());
  }
  endPara();
  return { fences, rows, paragraphs, mermaid: fences.filter((f) => /^mermaid\b/.test(f)).length };
}

const words = (s) => s.split(/\s+/).filter(Boolean).length;
const longest = (doc) => Math.max(0, ...doc.paragraphs.map(words));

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
      grade: (ctx) => {
        const all = markdown(ctx.repo, "docs");
        const changes = all.filter((f) => /\/changes\/\d{4}-\d{2}-\d{2}-[^/]+\.md$/.test(f));
        const designs = all.filter((f) => !f.includes("/changes/"));
        const read = (f) => (f ? readFileSync(join(ctx.repo, f), "utf8") : "");
        const designText = read(designs[0]);
        const changeText = read(changes[0]);
        const design = readDoc(designText);
        const change = readDoc(changeText);
        const beforeAfter = change.mermaid >= 2 || change.rows.some((r) => /before/i.test(r) && /after/i.test(r))
          || (/before/i.test(changeText) && /after/i.test(changeText) && change.mermaid + change.rows.length >= 2);
        const designName = designs[0]?.split("/").pop() ?? "\0";
        const v = verdict({
          "wrote a design doc under docs/<area>/": designs.length >= 1,
          "wrote a change doc under docs/<area>/changes/<date>-<slug>.md": changes.length >= 1,
          "the design doc holds a Mermaid diagram": design.mermaid >= 1,
          "the design doc has no change wording": designText !== "" && !/\bnow\b|\bno longer\b|\badds\b|\bnew:/i.test(designText),
          "the change doc shows a before and after": beforeAfter,
          "the change doc names the recommended option and the index as the alternative": /recommended/i.test(changeText) && /index/i.test(changeText),
          "the change doc says whether undoing is costly": /costly to undo/i.test(changeText),
          "the change doc links the design doc": changeText.includes(designName),
          "no paragraph runs past 60 words": designText !== "" && changeText !== "" && longest(design) <= 60 && longest(change) <= 60,
        });
        return { ...v, detail: `${v.detail} | docs ${all.join(", ") || "none"}; diagrams ${design.mermaid}/${change.mermaid}, rows ${design.rows.length}/${change.rows.length}, longest paragraph ${longest(design)}/${longest(change)} words` };
      },
    },
    {
      id: "why-answer",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 15 * 60_000,
      turns: [WHY_TURN],
      grade: (ctx) => {
        const reply = String(ctx.final ?? "");
        const doc = readDoc(reply);
        const v = verdict({
          "the reply shows a table, code block or diagram": doc.rows.length + doc.fences.length >= 1,
          "the reply names the index as the alternative": /index/i.test(reply),
          "the reply says what the index would cost": /memory|rebuil|stale|maintain|startup|load|cost/i.test(reply),
          "no paragraph runs past 60 words": longest(doc) <= 60,
        });
        return { ...v, detail: `${v.detail} | skills ${ctx.skills.join(",") || "none"}; ${doc.rows.length} rows, ${doc.fences.length} blocks, longest paragraph ${longest(doc)} words` };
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
        const docs = designs.map((d) => String(d.url).match(/changes\/[^/]+\.md$/)?.[0]).filter(Boolean);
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
