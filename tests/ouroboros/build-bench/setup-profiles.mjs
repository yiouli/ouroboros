#!/usr/bin/env node
// Sets a case's repository up with ob, as its engineer would before the first /ob:build, and saves the result for every
// later --mode ob run. Each case runs in a hosted environment of its own, behind the same filter as a run, where a
// session is typed /ob:hello and nothing about the case's issue. The setup is then proven with no model, on a clean
// checkout of the base (lib/profile.mjs). It writes, for each case that got that far, profiles/<case id>/setup.patch and
// setup.json, and profiles/report.md over every case.
//   node setup-profiles.mjs [--case <id>]... [--set vague] [--parallel 6] [any option of hosted/run.mjs or the driver]
//   node setup-profiles.mjs --prove [--case <id>]...  proves saved setups again, with no session
//   node setup-profiles.mjs --gap [--case <id>]...    fills what gaps.json says a saved setup lacks, with /ob:hello gap
//   node setup-profiles.mjs --save <run folder>      saves an earlier run's setups
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pickCases } from "../lib/pick-cases.mjs";
import { judged, profileDir } from "./lib/profile.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const read = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
const ids = [], rest = []; let parallel = 6, from = null, gap = false, set;
for (let a = process.argv.slice(2); a.length;) {
  const k = a.shift();
  if (k === "--case") ids.push(a.shift()); else if (k === "--set") set = a.shift(); else if (k === "--parallel") parallel = Number(a.shift()); else if (k === "--save") from = a.shift(); else if (k === "--prove") rest.push("--prove", "yes"); else if (k === "--gap") { gap = true; rest.push("--gap", "yes"); } else rest.push(k);
}
const named = pickCases(cases, { ids, set }).map((c) => c.id);

/** Saves one case's result from a run folder. A run that made no setup leaves the saved one as it is, and only a missing one is recorded. */
function save(dir, id) {
  const r = read(join(dir, id, "result.json")) ?? (read(join(dir, "summary.json")) ?? []).find((x) => x.id === id);
  if (!r) return;
  const to = profileDir(id), patch = join(dir, id, "setup.patch"), made = !!r.setup?.files;
  if (!made && existsSync(join(to, "setup.patch"))) { console.log(`${id}: this run made no setup (${r.setup?.why ?? r.error ?? r.status}); the saved one stays`); return; }
  mkdirSync(to, { recursive: true });
  // The menus of the session that made the setup are in the saved result, not in a later run's.
  const old = read(join(to, "setup.json"));
  if (made && (r.status === "proved" || r.gap)) {
    for (const [name, u] of Object.entries(r.setup.units)) if (old.units[name]?.nothing_to_run && !u.steps.length) r.setup.units[name] = old.units[name];
    r.setup = judged(r.setup, "");
  } else if (made) r.setup = judged(r.setup, readFileSync(join(dir, id, "stream.jsonl"), "utf8"));
  if (made) copyFileSync(patch, join(to, "setup.patch"));
  // A setup proven again, or added to, keeps how it was made.
  const said = join(dir, id, "last-message.md");
  const how = (x) => ({ made: (made ? statSync(join(dir, id, "stream.jsonl")).mtime : new Date()).toISOString().slice(0, 10), plugin: x.plugin, model: x.model, effort: x.effort, session: x.status, minutes: x.minutes, closing_message: existsSync(said) ? readFileSync(said, "utf8") : undefined });
  const { made: day, plugin, model, effort, session, minutes, closing_message } = r.status === "proved" || r.gap ? old : how(r);
  const gaps = [...(old?.gaps ?? []), ...(r.gap ? [{ asked: r.gap, ...how(r) }] : [])];
  writeFileSync(join(to, "setup.json"), JSON.stringify({ id, repo: r.repo, base_sha: r.base_sha, made: day, plugin, model, effort, session, minutes, closing_message, ...(gaps.length && (r.gap || r.status === "proved") ? { gaps } : {}), proven: !!r.setup?.proven, ...(r.setup ?? { why: String(r.error ?? r.status).slice(0, 500), units: {} }) }, null, 1) + "\n");
}

/** Every case of the first set, and any other that has been set up. */
function report() {
  const shown = cases.filter((c) => !c.set || existsSync(join(profileDir(c.id), "setup.json")));
  const cell = (s) => String(s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 400);
  const rows = shown.map(({ id }) => {
    const s = read(join(profileDir(id), "setup.json"));
    if (!s) return `| ${id} | not run | | |`;
    const units = Object.entries(s.units ?? {});
    const failed = units.filter(([, u]) => !u.proven && !u.nothing_to_run).map(([n, u]) => { const last = u.steps.at(-1); return `${n}: ${u.why}${last && last.code !== 0 ? `. \`${cell(last.output.trim().split("\n").at(-1))}\`` : ""}`; });
    if (s.session === "timeout" && !s.proven) failed.unshift(`the session was stopped at its limit of ${Math.round(s.minutes)} minutes, before it had recorded every unit`);
    return `| ${id} | ${s.proven ? "proven" : "not proven"} | ${units.map(([n, u]) => `${n} ${u.proven ? "✓" : u.nothing_to_run ? "(nothing to run)" : "✗"}`).join(", ")} | ${cell(s.why ?? failed.join("; "))} |`;
  });
  const proven = shown.filter(({ id }) => read(join(profileDir(id), "setup.json"))?.proven).length;
  writeFileSync(join(HERE, "profiles/report.md"), `# The cases' ob setups\n\n${proven} of ${shown.length} proven. Written by \`setup-profiles.mjs\` from each case's \`setup.json\`, which holds the commands and what they printed.\nProven means that, on a clean checkout of the base with only the saved files added, each unit launched with its profile's own command and its run driver exited 0.\nA unit has nothing to run when /ob:hello itself offered no launch for it, as for a library; its checks are set up, and it doesn't count.\n\n| Case | Setup | Units | What failed |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n`);
}

if (from) for (const id of readdirSync(from).filter((d) => cases.some((c) => c.id === d))) save(from, id);
else {
  // The big JavaScript repositories get the bigger box they get in a run.
  const big = ["expensify-82193", "expensify-97971", "ha-frontend-54788", "streamlit-5827", "assistant-ui-9217", "payload-18333"];
  const has = gap ? JSON.parse(readFileSync(join(HERE, "gaps.json"), "utf8")) : null;
  const picked = named.filter((id) => !has || has[id]);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const groups = [["bbprofs", picked.filter((id) => !big.includes(id)), ["--cpus", "4", "--memory-gb", "16"]], ["bbprofb", picked.filter((id) => big.includes(id)), ["--cpus", "8", "--memory-gb", "32"]]].filter(([, l]) => l.length);
  // The environments are named after this run: another run's of the same name would be cleaned out from under it.
  await Promise.all(groups.map(([name, list, size]) => new Promise((done) => {
    const out = join(homedir(), ".cache/ob-build-bench/runs", `${stamp}-${name}`);
    const width = Math.max(1, Math.round((parallel * list.length) / picked.length));
    spawn(process.execPath, [join(HERE, "../hosted/run.mjs"), "build-bench", "--env-per-case", "--services", "ob", ...size, "--disk-gb", "100", "--envs", `${name}-${stamp.slice(11).replaceAll("-", "")}-`, "--parallel", String(width),
      "--out", out, ...list.flatMap((id) => ["--case", id]), "--mode", "ob-setup", ...rest], { stdio: "inherit" }).on("close", () => { for (const id of list) save(out, id); done(); });
  })));
}
report();
for (const id of named) {
  const s = read(join(profileDir(id), "setup.json"));
  console.log(`${id.padEnd(28)} ${s ? (s.proven ? "proven" : "not proven") : "not run"}${s && existsSync(join(profileDir(id), "setup.patch")) ? `  ${profileDir(id)}` : ""}`);
}
