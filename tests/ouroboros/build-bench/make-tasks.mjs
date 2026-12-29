#!/usr/bin/env node
// Writes tasks/<case id>.md for each case in cases.json: the linked issue's title, body and the
// comments posted before the fixing PR was opened. The PR's own text and diff are never copied, so
// the task says what was asked, not how it was fixed. A vague case leaves the comments out too. Runs on the host with a logged-in `gh`;
// the runner reads the committed task files and needs no GitHub access of its own.
//   node make-tasks.mjs [<case id>...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const only = process.argv.slice(2);

// One object, or every page of a list joined into one array (this gh has no --slurp).
const gh = (path) => {
  const out = execFileSync("gh", ["api", "--paginate", path], { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
  return [JSON.parse(out.startsWith("[") ? out.replace(/\]\s*\[/g, ",") : `[${out}]`)].flat();
};

mkdirSync(join(HERE, "tasks"), { recursive: true });
for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  const [issue] = gh(`repos/${c.repo}/issues/${c.issue}`);
  const [pr] = gh(`repos/${c.repo}/pulls/${c.pr}`);
  const comments = c.set === "vague" ? [] : gh(`repos/${c.repo}/issues/${c.issue}/comments?per_page=100`)
    .filter((m) => m.created_at < pr.created_at && !/\[bot\]$/.test(m.user?.login ?? ""));
  // Issue bodies get edited after the fix lands (some then describe the PR), so the body is the
  // version that stood when the PR was opened: the newest edit at or before then, else the original.
  const [owner, name] = c.repo.split("/");
  const q = `{repository(owner:"${owner}",name:"${name}"){issue(number:${c.issue}){userContentEdits(first:100){nodes{editedAt diff}}}}}`;
  const edits = JSON.parse(execFileSync("gh", ["api", "graphql", "-f", `query=${q}`], { encoding: "utf8" }))
    .data.repository.issue.userContentEdits.nodes.filter((e) => e.diff != null);
  const cutoff = pr.created_at > issue.created_at ? pr.created_at : issue.created_at;
  const before = edits.filter((e) => e.editedAt <= cutoff).sort((a, b) => b.editedAt.localeCompare(a.editedAt));
  // A case can opt into the issue's current body (task_body: "current") when the maintainer later narrowed or clarified
  // the issue and the reference PR implements that version.
  const body = c.task_body === "current" ? issue.body : edits.length ? (before[0] ?? edits.sort((a, b) => a.editedAt.localeCompare(b.editedAt))[0]).diff : issue.body;
  // strip_refs: the current body is a checklist the maintainer kept as PRs landed. Untick it and drop the
  // PR and issue references on checklist lines, so the task gives the full scope without pointing at the fix.
  const text = c.strip_refs ? (body ?? "").split("\n").map((l) => !/^\s*- \[[ xX]\]/.test(l) ? l : l.replace(/\[[xX]\]/, "[ ]")
    .replace(/\s*\((?:[^()]*#\d+[^()]*)\)/g, "").replace(/:\s*(?:[\w.-]+\/[\w.-]+)?#\d+(?:\s*,\s*(?:[\w.-]+\/[\w.-]+)?#\d+)*\s*$/, "")
    .replace(/,?\s*(?:split out to\s*)?(?:[\w.-]+\/[\w.-]+)?#\d+/g, "")).join("\n").replace(/^Ticked items are.*\n?/m, "") : body;
  let md = `# ${issue.title}\n\n${(text ?? "").trim()}\n`;
  if (comments.length) {
    md += `\n## Comments\n`;
    for (const m of comments) md += `\n### ${m.user.login} (${m.created_at.slice(0, 10)})\n\n${m.body.trim()}\n`;
  }
  writeFileSync(join(HERE, "tasks", `${c.id}.md`), md);
  console.log(`${c.id}: ${md.length} chars, ${comments.length} comments before PR #${c.pr}`);
}
