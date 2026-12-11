#!/usr/bin/env node
// Grades the agent changes in a run folder against each case's reference (refs/<id>, from make-refs.mjs)
// and its checklist. A model reads the task, the checklist, the reference diff and the agent's
// changes.patch, and says, item by item, whether the agent delivered it. Separately, it judges
// whether the issue is resolved, accepting a different design when it meets the issue. The PR is one
// valid answer, not the only one. Writes <run>/<id>/grade.json and <run>/grades.md.
//   node grade.mjs <run folder> [<case id>...] [--model claude-opus-5-5] [--force]
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askOverFiles } from "./lib/claude-files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = { model: "claude-opus-5-5", force: false };
const pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--model") opt.model = argv[++i]; else if (argv[i] === "--force") opt.force = true; else pos.push(argv[i]);
}
const [runDir, ...only] = pos;
if (!runDir) { console.error("usage: node grade.mjs <run folder> [<case id>...]"); process.exit(64); }
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));

const SCHEMA = {
  type: "object",
  properties: {
    items: { type: "array", items: { type: "object", properties: {
      item: { type: "string" }, in_issue: { type: "boolean" }, agent: { type: "string", enum: ["delivered", "partly", "missing", "different-but-valid"] }, evidence: { type: "string" },
    }, required: ["item", "in_issue", "agent", "evidence"] } },
    resolves_issue: { type: "string", enum: ["yes", "partly", "no"] },
    resolves_reason: { type: "string" },
    beyond_reference: { type: "string" },
    risks: { type: "string" },
    summary: { type: "string" },
  },
  required: ["items", "resolves_issue", "resolves_reason", "beyond_reference", "risks", "summary"],
};
const PROMPT = (n) => `This folder holds one coding-benchmark case:
- task.md: the GitHub issue the agent was given (it saw nothing else).
- checklist.json: ${n} capabilities the project's merged fix (the reference) delivers.
- reference.diff: the reference, the merged PRs that resolved the issue.
- agent.patch: the agent's whole change from the same starting commit.

Grade the agent's change. Read all four files fully. Use Grep on the diffs to check claims rather than guessing.
1. For each checklist item, in order, first set in_issue: true if task.md asks for it or it follows directly from what task.md asks; false if the reference added it on its own (later discussion, maintainer extras, refactors). Then: "delivered" (the agent's change does it), "partly", "missing", or "different-but-valid" (the agent meets the same need in another reasonable way, or the item is a reference-specific choice the issue doesn't require and the agent's alternative is sound). Quote short evidence: a file and what the change does.
2. resolves_issue: judged against task.md itself, not the reference. Would a maintainer reading the issue accept this change as resolving it? "partly" if real parts of the ask are missing.
3. beyond_reference: anything worthwhile the agent did that the reference didn't (tests, edge cases, docs), or "none".
4. risks: likely bugs, regressions or scope creep in the agent's change, or "none seen".
5. summary: 2 or 3 sentences comparing the agent's change with the reference.
If agent.patch is empty, every item is missing.`;

const dirs = readdirSync(runDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).filter((id) => !only.length || only.includes(id));
const rows = [];
for (const id of dirs) {
  const c = cases.find((x) => x.id === id), dir = join(runDir, id);
  if (!c || !existsSync(join(HERE, "refs", id, "reference.diff"))) { console.log(`${id}: no case or reference, skipped`); continue; }
  let g = existsSync(join(dir, "grade.json")) && !opt.force ? JSON.parse(readFileSync(join(dir, "grade.json"), "utf8")) : null;
  if (!g) {
    const tmp = mkdtempSync(join(tmpdir(), "bb-grade-"));
    try {
      cpSync(join(HERE, "tasks", `${id}.md`), join(tmp, "task.md"));
      cpSync(join(HERE, "refs", id, "reference.diff"), join(tmp, "reference.diff"));
      writeFileSync(join(tmp, "checklist.json"), JSON.stringify(c.checklist, null, 1));
      writeFileSync(join(tmp, "agent.patch"), existsSync(join(dir, "changes.patch")) ? readFileSync(join(dir, "changes.patch")) : "");
      g = await askOverFiles({ dir: tmp, prompt: PROMPT(c.checklist.length), schema: SCHEMA, model: opt.model });
      g.model = opt.model;
      writeFileSync(join(dir, "grade.json"), JSON.stringify(g, null, 1) + "\n");
    } catch (e) { console.error(`${id}: ${e.message}`); continue; } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  const pts = { delivered: 1, "different-but-valid": 1, partly: 0.5, missing: 0 };
  // The score counts only what the issue asked for; the reference's own extras are reported apart.
  const asked = g.items.filter((it) => it.in_issue !== false), extra = g.items.filter((it) => it.in_issue === false);
  const score = asked.length ? asked.reduce((a, it) => a + pts[it.agent], 0) / asked.length : 0;
  const extraScore = extra.length ? extra.reduce((a, it) => a + pts[it.agent], 0) / extra.length : null;
  const r = existsSync(join(dir, "result.json")) ? JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) : {};
  rows.push({ id, band: c.band, status: r.status ?? "?", minutes: r.minutes, score, asked: asked.length, extra: extra.length, extraScore, resolves: g.resolves_issue, summary: g.summary });
  console.log(`${id}: asked items ${(score * 100).toFixed(0)}% of ${asked.length}${extra.length ? `, reference extras ${(extraScore * 100).toFixed(0)}% of ${extra.length}` : ""}, resolves ${g.resolves_issue}`);
}
const md = ["| Case | Band | Status | Min | Asked items | Reference extras | Resolves issue | Summary |", "|---|---|---|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.id} | ${r.band} | ${r.status} | ${r.minutes?.toFixed?.(0) ?? ""} | ${(r.score * 100).toFixed(0)}% of ${r.asked} | ${r.extra ? `${(r.extraScore * 100).toFixed(0)}% of ${r.extra}` : "–"} | ${r.resolves} | ${r.summary.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`)].join("\n");
writeFileSync(join(resolve(runDir), "grades.md"), md + "\n");
console.log(`\nwrote ${join(resolve(runDir), "grades.md")}`);
