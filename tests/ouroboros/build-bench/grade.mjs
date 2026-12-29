#!/usr/bin/env node
// Grades the agent changes in a run folder by each case's own method (verify/<id>/): the results of the checks verify.mjs
// ran on the change (<run>/<id>/verify/checks.json), and the items that can only be read, which a model judges from the
// change. The model also looks at each failed check, and may void one that fails for a reason the task gave no way to
// know, such as a name the task leaves open. The verdicts are rules over the items (lib/score.mjs), not the model's.
// Writes <run>/<id>/grade.json and <run>/grades.md.
//   node grade.mjs <run folder> [<case id>...] [--model claude-opus-5-5] [--force]
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changeOf } from "./lib/change.mjs";
import { askOverFiles } from "./lib/claude-files.mjs";
import { pct, scoreOf } from "./lib/score.mjs";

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
    review: { type: "array", items: { type: "object", properties: { id: { type: "string" }, result: { type: "string", enum: ["met", "partly", "unmet"] }, evidence: { type: "string" } }, required: ["id", "result", "evidence"] } },
    failed: { type: "array", items: { type: "object", properties: { id: { type: "string" }, at_fault: { type: "string", enum: ["change", "check"] }, why: { type: "string" } }, required: ["id", "at_fault", "why"] } },
    risks: { type: "string" },
    summary: { type: "string" },
  },
  required: ["review", "failed", "risks", "summary"],
};
const PROMPT = `This folder holds one coding-benchmark case:
- task.md: the GitHub issue the agent was given.
- answers.jsonl, when there: what the agent asked while it worked, and what it was told. It saw nothing else.
- items.json: what the change is judged by, drawn from how the project's maintainers reviewed, tested and proved the real change.
- method.md: how those items were chosen, with what people said about the real change.
- reference.diff: the real change. It is one valid answer, not the only one.
- agent.patch: the agent's whole change from the same starting commit.
- checks.json: what running each "check" item on the agent's change gave. run.log is the output, and files/ and run.sh are the checks themselves. adapter/, when there, is the file a model wrote to connect the checks to the agent's own names.

1. review: for each item of kind "review", in order, say whether the agent's change meets it: "met", "partly" or "unmet", judged on the item's own words. Quote short evidence: a file and what it does. Use Grep on the diffs to check claims rather than guessing.
2. failed: for each check in checks.json whose result is "fail", read why, the check and the agent's code, and say what is at fault. "change": the agent's change does not do what the item says. "check": the change does what the item says, and the check fails only because it relies on something the task and the answers gave no way to know and the item does not state, such as a file name, a class name or an exact wording, or because the environment broke. Give the reason with file and line. When you are not sure the change does what the item says, it is "change".
3. risks: likely bugs or regressions in the agent's change that no item covers, or "none seen".
4. summary: 2 or 3 sentences on what the agent's change does and where it falls short.`;

const dirs = readdirSync(runDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).filter((id) => !only.length || only.includes(id));
const rows = [];
for (const id of dirs) {
  const c = cases.find((x) => x.id === id), dir = join(runDir, id), method = join(HERE, "verify", id);
  const checksFile = join(dir, "verify/checks.json");
  if (!c || !existsSync(join(method, "items.json")) || !existsSync(join(HERE, "refs", id, "reference.diff"))) { console.log(`${id}: no case, method or reference, skipped`); continue; }
  if (!existsSync(checksFile)) { console.log(`${id}: its checks have not run (verify.mjs), skipped`); continue; }
  const ran = JSON.parse(readFileSync(checksFile, "utf8"));
  if (ran.status !== "ran") { console.log(`${id}: its checks did not run: ${ran.error}`); continue; }
  const spec = JSON.parse(readFileSync(join(method, "items.json"), "utf8"));
  let g = existsSync(join(dir, "grade.json")) && !opt.force ? JSON.parse(readFileSync(join(dir, "grade.json"), "utf8")) : null;
  if (!g) {
    const tmp = mkdtempSync(join(tmpdir(), "bb-grade-"));
    try {
      cpSync(join(HERE, "tasks", `${id}.md`), join(tmp, "task.md"));
      cpSync(join(HERE, "refs", id, "reference.diff"), join(tmp, "reference.diff"));
      cpSync(method, tmp, { recursive: true });
      cpSync(join(dir, "verify"), tmp, { recursive: true });
      if (existsSync(join(dir, "answers.jsonl"))) cpSync(join(dir, "answers.jsonl"), join(tmp, "answers.jsonl"));
      writeFileSync(join(tmp, "agent.patch"), changeOf(runDir, id), "latin1");
      const said = await askOverFiles({ dir: tmp, prompt: PROMPT, schema: SCHEMA, model: opt.model });
      const items = spec.items.map((it) => {
        const row = { id: it.id, level: it.level, ...(it.core ? { core: true } : {}), kind: it.kind };
        if (it.kind === "review") {
          const r = said.review.find((x) => x.id === it.id);
          if (!r) throw new Error(`the grader left out ${it.id}`);
          return { ...row, result: r.result, why: r.evidence };
        }
        const check = ran.checks.find((x) => x.id === it.id);
        if (check?.result === "pass") return { ...row, result: "met", why: "" };
        const f = said.failed.find((x) => x.id === it.id);
        if (!check || !f) throw new Error(`no result for ${it.id}`);
        return { ...row, result: f.at_fault === "check" ? "void" : "unmet", why: f.why, output: check.why };
      });
      g = { ...scoreOf(items), items, risks: said.risks, summary: said.summary, model: opt.model, cost: said.cost };
      writeFileSync(join(dir, "grade.json"), JSON.stringify(g, null, 1) + "\n");
    } catch (e) { console.error(`${id}: ${e.message}`); continue; } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  const r = existsSync(join(dir, "result.json")) ? JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) : {};
  const missed = g.items.filter((it) => ["unmet", "partly"].includes(it.result)).map((it) => it.id), voided = g.items.filter((it) => it.result === "void").map((it) => it.id);
  rows.push({ id, band: c.band, status: r.status ?? "?", minutes: r.minutes, ...g, missed });
  console.log(`${id}: resolves ${g.resolves}, mergeable ${g.mergeable ? "yes" : "no"}, asked ${pct(g.asked)}, expected ${pct(g.expected)}${missed.length ? `; missed ${missed.join(", ")}` : ""}${voided.length ? `; VOID ${voided.join(", ")}` : ""}`);
}
const md = ["| Case | Band | Status | Min | Resolves issue | Mergeable | Asked items | Expected items | Missed | Summary |", "|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.id} | ${r.band} | ${r.status} | ${r.minutes?.toFixed?.(0) ?? ""} | ${r.resolves} | ${r.mergeable ? "yes" : "no"} | ${pct(r.asked)} | ${pct(r.expected)} | ${r.missed.join(", ") || "–"} | ${r.summary.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`)].join("\n");
writeFileSync(join(resolve(runDir), "grades.md"), md + "\n");
console.log(`\nwrote ${join(resolve(runDir), "grades.md")}`);
