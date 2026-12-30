#!/usr/bin/env node
// Saves each case's reference: the combined diff of its PRs, for grading an agent's change against.
// Each PR contributes its merge commit's diff against that commit's first parent, so commits other
// people landed on main in between are left out. A case's only PR contributes everything from the case's base, since some
// projects land a PR as several commits. A PR merged into another PR's branch (not the
// project's branch) is skipped, because that branch's own merge already carries it. Lockfiles,
// translation catalogs and snapshots are left out and listed in stats.json.
// Writes refs/<id>/reference.diff, refs/<id>/pr-<n>.diff and refs/<id>/stats.json. Needs a logged-in `gh`.
//   node make-refs.mjs [<case id>...]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const only = process.argv.slice(2);
const ghJson = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 256 << 20 }));
const ghDiff = (path) => execFileSync("gh", ["api", "-H", "Accept: application/vnd.github.diff", path], { encoding: "utf8", maxBuffer: 512 << 20 });
const NOISE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Cargo\.lock)$|\.po$|(^|\/)(locales?|translations)\/|__snapshots__\/|\.snap$/;

/** Splits a unified diff into per-file chunks: [{path, text, add, del}]. */
const files = (diff) => diff.split(/^(?=diff --git )/m).filter((t) => t.startsWith("diff --git")).map((text) => {
  const path = text.match(/^diff --git a\/(.+?) b\//)[1];
  let add = 0, del = 0;
  for (const l of text.split("\n")) { if (l.startsWith("+") && !l.startsWith("+++")) add++; else if (l.startsWith("-") && !l.startsWith("---")) del++; }
  return { path, text, add, del };
});

for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  const dir = join(HERE, "refs", c.id);
  mkdirSync(dir, { recursive: true });
  const prs = c.prs.map((n) => ghJson(`repos/${c.repo}/pulls/${n}`)).sort((a, b) => a.merged_at.localeCompare(b.merged_at));
  const heads = new Set(prs.filter((p) => p.head.repo?.full_name === p.base.repo.full_name).map((p) => p.head.ref));
  const stats = { prs: [], skipped: [], excluded: [], lines: 0, files: 0 };
  let combined = "";
  for (const p of prs) {
    if (heads.has(p.base.ref)) { stats.skipped.push({ number: p.number, why: `merged into ${p.base.ref}, carried by that branch's merge` }); continue; }
    const fs = files(ghDiff(`repos/${c.repo}/${prs.length === 1 ? `compare/${c.base_sha}...` : "commits/"}${p.merge_commit_sha}`));
    const kept = fs.filter((f) => !NOISE.test(f.path));
    stats.excluded.push(...fs.filter((f) => NOISE.test(f.path)).map((f) => `#${p.number} ${f.path}`));
    const text = kept.map((f) => f.text).join("");
    writeFileSync(join(dir, `pr-${p.number}.diff`), text);
    combined += `# PR #${p.number}: ${p.title} (merged ${p.merged_at.slice(0, 10)}, ${p.merge_commit_sha.slice(0, 10)})\n${text}`;
    const add = kept.reduce((a, f) => a + f.add, 0), del = kept.reduce((a, f) => a + f.del, 0);
    stats.prs.push({ number: p.number, title: p.title, merged: p.merged_at, files: kept.length, add, del });
  }
  const touched = new Set(stats.prs.length ? combined.match(/^diff --git a\/(.+?) b\//gm).map((m) => m.slice(13, -3)) : []);
  stats.files = touched.size;
  stats.lines = stats.prs.reduce((a, p) => a + p.add + p.del, 0);
  writeFileSync(join(dir, "reference.diff"), combined);
  writeFileSync(join(dir, "stats.json"), JSON.stringify(stats, null, 1) + "\n");
  console.log(`${c.id}: ${stats.prs.length} PRs diffed${stats.skipped.length ? `, ${stats.skipped.length} carried by another` : ""}; ${stats.lines} lines in ${stats.files} files; ${stats.excluded.length} noise files left out`);
}
