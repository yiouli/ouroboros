#!/usr/bin/env node
// The hello eval targets load, every scenario's fixture builds, every `answers` entry is a regular
// expression, and each target's teeth change the copy of the hello skill they mutate. No session runs and
// no model is called.
//   node targets-load.mjs <hello skill dir> <evals dir>
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [skill, evals] = process.argv.slice(2);
let failed = 0;
const fail = (m) => { console.log(`FAIL  ${m}`); failed++; };
const read = (d) => Object.fromEntries(readdirSync(d, { recursive: true }).map(String).filter((f) => existsSync(join(d, f)) && !f.endsWith("/"))
  .flatMap((f) => { try { return [[f, readFileSync(join(d, f), "utf8")]]; } catch { return []; } }));

for (const t of readdirSync(evals).filter((d) => existsSync(join(evals, d, "target.mjs"))).sort()) {
  const was = failed;
  let target;
  try { target = (await import(pathToFileURL(join(evals, t, "target.mjs")).href)).default; } catch (e) { fail(`${t} does not load: ${e.message}`); continue; }
  const ids = new Set();
  for (const s of target.scenarios) {
    if (ids.has(s.id)) fail(`${t}/${s.id} is named twice`);
    ids.add(s.id);
    for (const a of s.answers ?? []) { try { new RegExp(a.match, "i"); } catch (e) { fail(`${t}/${s.id} answer ${a.match}: ${e.message}`); } }
    try {
      const repo = await s.setup();
      if (!existsSync(join(repo, ".git"))) fail(`${t}/${s.id}: its fixture is no git repo`);
      rmSync(dirname(repo), { recursive: true, force: true });
    } catch (e) { fail(`${t}/${s.id}: its fixture does not build: ${e.message}`); }
  }
  for (const m of target.teeth?.mustFail ?? []) if (!ids.has(m)) fail(`${t}: teeth name ${m}, which is no scenario`);
  if (target.teeth) {
    const plugin = mkdtempSync(join(tmpdir(), "ob-hello-teeth-"));
    cpSync(skill, join(plugin, "skills/hello"), { recursive: true });
    const before = read(plugin);
    try { target.teeth.mutate(plugin); } catch (e) { fail(`${t}: teeth.mutate threw: ${e.message}`); }
    const after = read(plugin);
    if (JSON.stringify(before) === JSON.stringify(after)) fail(`${t}: teeth.mutate changed nothing`);
    rmSync(plugin, { recursive: true, force: true });
  }
  if (failed === was) console.log(`ok    ${t}: ${target.scenarios.length} scenarios load and their fixtures build${target.teeth ? ", teeth bite" : ""}`);
}
if (failed) { console.log(`${failed} failed`); process.exit(1); }
