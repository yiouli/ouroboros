// The question templates' lint: questions.md holds every template round one asks, each question has
// at most two sentences, names no system internal to ob and offers two to four clear options, and
// every template's fixed words pass `ob prose check` (docs/ob-hello/design.yaml, The question templates).
//   node questions.mjs <questions.md> [<ob>]   with no <ob>, the prose check is left out
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { internalNames, sentenceCount, vagueLabels } from "./evals/question-grader.mjs";

// Every template the design's table names, in round one's order. A line template has text and no options.
export const TEMPLATES = ["opening-fresh", "opening-update", "scope", "credential", "credential-found", "project-wide", "documents", "updates", "units",
  "activities", "heavy-work", "pixie-sign-in", "sign-in", "homework", "save"];

/**
 * The templates in a questions.md: each fenced block whose info string is `template <id>`, holding
 * `header:`, `multiSelect:`, `question:` or `text:` lines and one `- <label>: <description>` line an option.
 */
export function parseTemplates(md) {
  const out = [];
  for (const m of String(md).matchAll(/^```template ([\w-]+)\n([\s\S]*?)^```/gm)) {
    const t = { id: m[1], options: [] };
    for (const line of m[2].split("\n")) {
      const opt = /^- (.+?): (.+)$/.exec(line);
      if (opt) { t.options.push({ label: opt[1].trim(), description: opt[2].trim() }); continue; }
      const kv = /^(header|multiSelect|question|text): ?(.*)$/.exec(line);
      if (kv) t[kv[1]] = kv[2].trim();
    }
    out.push(t);
  }
  return out;
}

/** The problems with a set of templates, as lines; none means the templates pass. */
export function lint(templates) {
  const bad = [];
  const ids = templates.map((t) => t.id);
  for (const id of TEMPLATES) if (!ids.includes(id)) bad.push(`missing template ${id}`);
  for (const t of templates) {
    const words = t.question ?? t.text ?? "";
    if (!words) { bad.push(`${t.id}: no question or text`); continue; }
    const names = internalNames({ header: t.header, question: words, options: t.options });
    if (names.length) bad.push(`${t.id}: names ${names.join(", ")}`);
    if (!t.question) continue;
    const n = sentenceCount(t.question);
    if (n > 2) bad.push(`${t.id}: question has ${n} sentences`);
    if (t.options.length < 2 || t.options.length > 4) bad.push(`${t.id}: ${t.options.length} options, not two to four`);
    const vague = vagueLabels(t);
    if (vague.length) bad.push(`${t.id}: vague option ${vague.join(", ")}`);
    if (!t.options.every((o) => o.description)) bad.push(`${t.id}: an option without its description`);
  }
  return bad;
}

/** The rule check's hits on each template's fixed words: the question or text, and every option's description. */
export function proseHits(templates, ob) {
  const dir = mkdtempSync(join(tmpdir(), "ob-hello-questions-"));
  const hits = [];
  try {
    for (const t of templates) {
      const f = join(dir, `${t.id}.md`);
      writeFileSync(f, [t.question ?? t.text, ...t.options.map((o) => o.description)].filter(Boolean).join("\n\n") + "\n");
      try { execFileSync(ob, ["prose", "check", f], { stdio: "pipe" }); }
      catch (e) { hits.push(`${t.id}: ${String(e.stdout ?? e.message).trim().split("\n").slice(0, 3).join("; ")}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return hits;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, ob] = process.argv.slice(2);
  let md = "";
  try { md = readFileSync(file, "utf8"); } catch { console.log(`FAIL  no question templates at ${file}`); process.exit(1); }
  const templates = parseTemplates(md);
  const bad = [...lint(templates), ...(ob ? proseHits(templates, ob) : [])];
  if (bad.length) { for (const b of bad) console.log(`  ${b}`); console.log("FAIL  questions.md's templates break the question rules"); process.exit(1); }
  console.log(`ok    questions.md's ${templates.length} templates keep the question rules${ob ? " and pass the rule check" : ""}`);
}
