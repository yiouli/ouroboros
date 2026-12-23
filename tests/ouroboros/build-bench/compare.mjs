#!/usr/bin/env node
// Compares the modes' graded runs side by side. Each argument names a mode and its run folders, as grade.mjs left
// them (<run>/<case id>/result.json and grade.json); for a case in more than one of a mode's folders, the last one
// named wins, so a rerun can stand in for an earlier run. Lines changed leave out the files a mode's toolkit writes for
// its own planning (own_files in modes.json). Writes the table to --out and prints it.
//   node compare.mjs <mode>=<run folder>[,<run folder>]... [--out compare.md]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreOf } from "./lib/score.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const outAt = argv.indexOf("--out"), out = outAt >= 0 ? argv.splice(outAt, 2)[1] : null;
if (!argv.length || argv.some((a) => !a.includes("="))) { console.error("usage: node compare.mjs <mode>=<run folder>[,<run folder>]... [--out compare.md]"); process.exit(64); }
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const MODES = JSON.parse(readFileSync(join(HERE, "modes.json"), "utf8"));
const read = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);

const modes = argv.map((a) => {
  const [name, folders] = a.split("=");
  const runs = new Map();
  for (const dir of folders.split(",")) for (const id of readdirSync(dir)) {
    const g = read(join(dir, id, "grade.json")), r = read(join(dir, id, "result.json"));
    if (g || r) runs.set(id, { g, r });
  }
  const own = MODES[name]?.own_files ?? [];
  for (const x of runs.values()) if (x.r?.changes) x.lines = x.r.changes.stat.filter((s) => !own.some((p) => s.file.startsWith(p))).reduce((a, s) => a + s.added + s.deleted, 0);
  return { name, runs };
});

const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const sum = (xs) => xs.reduce((a, x) => a + (x ?? 0), 0);
const n0 = (x) => (x == null ? "–" : Math.round(x).toString());
const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);

const summary = ["| Mode | Graded | Resolves: yes / partly / no | Asked-item coverage (mean) | Minutes (median / total) | Lines changed, less planning files (median) | Replies (total) | Not done |",
  "|---|---|---|---|---|---|---|---|",
  ...modes.map(({ name, runs }) => {
    const rs = [...runs.values()], graded = rs.filter((x) => x.g);
    const count = (v) => graded.filter((x) => x.g.resolves_issue === v).length;
    const notDone = rs.filter((x) => x.r && x.r.status !== "done").map((x) => `${x.r.id} ${x.r.status}`);
    return `| ${name} | ${graded.length} of ${cases.length} | ${count("yes")} / ${count("partly")} / ${count("no")} | ${pct(graded.length ? sum(graded.map((x) => scoreOf(x.g).score)) / graded.length : null)} | ${n0(median(rs.map((x) => x.r?.minutes)))} / ${n0(sum(rs.map((x) => x.r?.minutes)))} | ${n0(median(rs.map((x) => x.lines)))} | ${sum(rs.map((x) => x.r?.replies))} | ${notDone.join(", ") || "none"} |`;
  })];

const perCase = [`| Case | Band | ${modes.map((m) => m.name).join(" | ")} |`, `|---|---|${modes.map(() => "---").join("|")}|`,
  ...cases.map((c) => `| ${c.id} | ${c.band} | ${modes.map(({ runs }) => {
    const x = runs.get(c.id);
    if (!x) return "–";
    if (!x.g) return `${x.r?.status ?? "?"}, ungraded`;
    return `${x.g.resolves_issue}, ${pct(scoreOf(x.g).score)}, ${n0(x.r?.minutes)} min, ${x.lines ?? "?"} lines`;
  }).join(" | ")} |`)];

// Each case's peak use of its environment, from result.json's peak (runs from 2026-12-23 on record it).
const peaks = [`| Case | ${modes.map((m) => m.name).join(" | ")} |`, `|---|${modes.map(() => "---").join("|")}|`,
  ...cases.map((c) => `| ${c.id} | ${modes.map(({ runs }) => {
    const p = runs.get(c.id)?.r?.peak;
    return p ? `${p.load1} on ${p.cpus} vCPUs, ${p.mem_used_gb} of ${p.mem_total_gb} GB` : "–";
  }).join(" | ")} |`)];

const md = [...summary, "", "Each case: resolves the issue, asked-item coverage, minutes, lines changed.", "", ...perCase, "",
  "Each case's peak use: highest 1-minute load average, and memory in use.", "", ...peaks].join("\n") + "\n";
if (out) writeFileSync(out, md);
console.log(md);
