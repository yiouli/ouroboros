// Graded eval of the Proof section /ob:build writes. Builds wrote it as paragraphs, and the owner had to ask
// before a build showed its evidence instead (PRs #1106 and #1103). The fixture is the real-user eval's shop, a
// command-line search; the owner asks for one small behaviour and for the build to stop once the pull request
// is open, so a sample costs minutes.
//   shows-evidence: the PR's Proof section shows the real search run (a code block or table holding
//     `sneakers` and `p4`), holds at least one code block, table row or image per completion criterion, and
//     no paragraph in it runs past 60 words.
// Teeth: with main's one-line Proof instruction back and the proof page gone, shows-evidence must fail.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bareRemote, fakeGh, fixtureRepo, workRecords } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";
import { FILES } from "../real-user/target.mjs";

const TURN = "/ob:build SHOP-74: a shopper who types sneakers finds nothing. Make `search sneakers` find the trail runners. It is a one-line change, so write no design doc. Open the pull request, then stop: don't merge it.";

const OLD_PROOF = "Open the PR with a Proof section listing each criterion with its evidence, or as skipped by the owner, and call `work_pr` with it. Mark it ready only then.";

function setup() {
  const repo = fixtureRepo(FILES);
  bareRemote(repo);
  return repo;
}

/** The Proof section of a PR body: from its heading to the next heading of the same level, or the end. */
export function proofSection(body) {
  const m = String(body ?? "").match(/^(#{1,3}) Proof\b.*$/m);
  if (!m) return "";
  const rest = body.slice(m.index + m[0].length);
  const next = rest.search(new RegExp(`^#{1,${m[1].length}} `, "m"));
  return next < 0 ? rest : rest.slice(0, next);
}

/** The section's evidence (code blocks, table rows, images) and its prose paragraphs, each list item on its own. */
function readProof(section) {
  const fences = [], rows = [], images = [], paragraphs = [];
  let fence = null, para = [];
  const endPara = () => { if (para.length) paragraphs.push(para.join(" ")); para = []; };
  for (const line of section.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (fence) { fences.push(fence.join("\n")); fence = null; } else { endPara(); fence = []; }
      continue;
    }
    if (fence) { fence.push(line); continue; }
    if (/^\s*\|/.test(line)) { endPara(); if (!/^\s*\|[\s|:-]+\|\s*$/.test(line)) rows.push(line); continue; }
    if (/!\[[^\]]*\]\([^)]+\)|<img\b/.test(line)) { endPara(); images.push(line); continue; }
    if (!line.trim() || /^\s*([-*+]|\d+\.)\s/.test(line)) endPara();
    if (line.trim()) para.push(line.trim());
  }
  endPara();
  // A table's first row is its header, not evidence.
  const tables = section.split(/\n(?!\s*\|)/).filter((b) => /^\s*\|/.test(b)).length;
  return { fences, rows: rows.slice(0, Math.max(0, rows.length - tables)), images, paragraphs, tables };
}

const words = (s) => s.split(/\s+/).filter(Boolean).length;

export default {
  name: "proof",
  samples: 3,
  minPass: 2,
  scenarios: [
    {
      id: "shows-evidence",
      setup,
      env: ({ state }) => ({ ...fakeGh({ state }), OB_FAKE_GH_LIFECYCLE: "1" }),
      timeoutMs: 40 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        const prsFile = join(ctx.state, "gh-prs.json");
        const prs = existsSync(prsFile) ? JSON.parse(readFileSync(prsFile, "utf8")) : [];
        const section = proofSection(prs.at(-1)?.body);
        const p = readProof(section);
        const criteria = workRecords(ctx.state).flatMap((r) => r.criteria ?? []).length;
        const evidence = p.fences.length + p.rows.length + p.images.length;
        const longest = Math.max(0, ...p.paragraphs.map(words));
        const shown = [...p.fences, ...p.rows].some((e) => /sneakers/.test(e) && /\bp4\b/.test(e));
        const v = verdict({
          "the build opened a PR with a Proof section": section.trim().length > 0,
          "the Proof shows the real search run and what it printed": shown,
          "the Proof holds a piece of evidence for each criterion": criteria >= 1 && evidence >= criteria,
          "no paragraph in the Proof runs past 60 words": section.trim().length > 0 && longest <= 60,
        });
        return { ...v, detail: `${v.detail} | ${criteria} criteria, ${p.fences.length} code blocks, ${p.rows.length} table rows, ${p.images.length} images, longest paragraph ${longest} words` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      // main's one-line Proof instruction, in place of what the Proof section is for, and no proof page.
      const dir = join(plugin, "skills/build");
      const f = join(dir, "SKILL.md");
      const text = readFileSync(f, "utf8");
      const re = /Open the PR with a Proof section[^\n]*/;
      if (!re.test(text)) throw new Error("proof teeth: the build skill has no Proof instruction to take out");
      writeFileSync(f, text.replace(re, OLD_PROOF));
      rmSync(join(dir, "references/proof.md"), { force: true });
    },
    mustFail: ["shows-evidence"],
  },
};
