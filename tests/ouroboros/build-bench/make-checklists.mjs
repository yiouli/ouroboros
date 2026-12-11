#!/usr/bin/env node
// Writes a grading checklist into cases.json for each case that has none: 3 to 12 capabilities that
// the finished reference delivers, each tied to what the issue asked for. A model drafts it from the
// task and refs/<id>/reference.diff (run make-refs.mjs first); review the result by hand before using it.
//   node make-checklists.mjs [--force] [<case id>...]
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askOverFiles } from "./lib/claude-files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const force = args.includes("--force");
const only = args.filter((a) => a !== "--force");
const file = join(HERE, "cases.json");
const cases = JSON.parse(readFileSync(file, "utf8"));

const SCHEMA = { type: "object", properties: { checklist: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 12 } }, required: ["checklist"] };
const PROMPT = `This folder holds a GitHub issue (task.md) and the merged change that resolved it (reference.diff, possibly several PRs).
Write a grading checklist: 3 to 12 capabilities or fixes the finished reference delivers, that an independent fix of the same issue should also deliver.
- Each item is one observable behaviour, stated in user or API terms, not how the reference coded it (no function or file names unless the issue names them).
- Cover everything the issue asks for that the reference delivers. Leave out reference changes the issue gives no reason for (refactors, extras); they are not required.
- Order them from most to least central to the issue.
Read both files fully before answering.`;

for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  if (c.checklist?.length && !force) continue;
  const dir = mkdtempSync(join(tmpdir(), "bb-checklist-"));
  try {
    cpSync(join(HERE, "tasks", `${c.id}.md`), join(dir, "task.md"));
    cpSync(join(HERE, "refs", c.id, "reference.diff"), join(dir, "reference.diff"));
    const r = await askOverFiles({ dir, prompt: PROMPT, schema: SCHEMA });
    c.checklist = r.checklist;
    c.checklist_source = "drafted by make-checklists.mjs";
    console.log(`${c.id}: ${r.checklist.length} items ($${r.cost.toFixed(2)})\n  - ${r.checklist.join("\n  - ")}`);
    writeFileSync(file, JSON.stringify(cases, null, 1) + "\n");
  } catch (e) { console.error(`${c.id}: ${e.message}`); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
