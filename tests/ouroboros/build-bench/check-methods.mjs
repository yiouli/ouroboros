#!/usr/bin/env node
// Checks every case's verification method on disk: the files are there, every reference PR is named in method.md, every
// item is well formed and cites a source. With --controls it also reads what verify.mjs last got on the base and the real
// change. Prints one row per case, and exits 1 when anything is missing.
//   node check-methods.mjs [--controls]
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url)), controls = process.argv.includes("--controls");
let bad = 0;
console.log(`| Case | PRs | Asked (core) | Expected | Run / read |${controls ? " Real change | Base |" : ""} Problems |\n|---|---|---|---|---|${controls ? "---|---|" : ""}---|`);
for (const c of JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"))) {
  const dir = join(HERE, "verify", c.id), problems = [];
  for (const f of ["method.md", "items.json", "setup.sh", "run.sh"]) if (!existsSync(join(dir, f))) problems.push(`no ${f}`);
  if (c.set === "vague" && !existsSync(join(dir, "answers.md"))) problems.push("no answers.md");
  if (existsSync(join(dir, "ADAPT.md")) !== existsSync(join(dir, "adapter"))) problems.push("ADAPT.md and adapter/ go together");
  const { items = [], real_sha } = existsSync(join(dir, "items.json")) ? JSON.parse(readFileSync(join(dir, "items.json"), "utf8")) : {};
  const method = existsSync(join(dir, "method.md")) ? readFileSync(join(dir, "method.md"), "utf8") : "";
  const unnamed = c.prs.filter((n) => !new RegExp(`\\b${n}\\b`).test(method));
  if (unnamed.length) problems.push(`method.md does not name ${unnamed.map((n) => `#${n}`).join(", ")}`);
  if (!/^[0-9a-f]{40}$/.test(real_sha ?? "")) problems.push("real_sha is not a full sha");
  if (!items.some((it) => it.core)) problems.push("no core item");
  if (new Set(items.map((it) => it.id)).size !== items.length) problems.push("an id is used twice");
  for (const it of items) {
    if (!["asked", "expected"].includes(it.level) || !["check", "review"].includes(it.kind) || !it.what || (it.core && it.level !== "asked")) problems.push(`${it.id} is malformed`);
    if (!it.source?.length || it.source.some((s) => !s.startsWith("https://"))) problems.push(`${it.id} cites no source`);
  }
  const n = (f) => items.filter(f).length, cells = [];
  if (controls) for (const name of ["real", "base"]) {
    const f = join(homedir(), ".cache/ob-build-bench/verify/controls", c.id, name, "checks.json");
    const r = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null, checks = items.filter((it) => it.kind === "check");
    const got = (it) => r?.checks.find((x) => x.id === it.id)?.result;
    if (r?.status !== "ran" || checks.some((it) => !got(it))) { problems.push(`${name} has no result for this method`); cells.push("–"); continue; }
    if (name === "real") { const fails = checks.filter((it) => got(it) === "fail"); if (fails.length) problems.push(`the real change fails ${fails.map((it) => it.id).join(", ")}`); cells.push(`${checks.length - fails.length} of ${checks.length} pass`); }
    else { const core = checks.filter((it) => it.core), fails = core.filter((it) => got(it) === "fail"); if (!core.length || fails.length < core.length) problems.push("the base passes a core check"); cells.push(`${fails.length} of ${core.length} core fail`); }
  }
  if (problems.length) bad++;
  console.log(`| ${[c.id, c.prs.length, `${n((it) => it.level === "asked")} (${n((it) => it.core)})`, n((it) => it.level === "expected"), `${n((it) => it.kind === "check")} / ${n((it) => it.kind === "review")}`, ...cells, problems.join("; ") || "none"].join(" | ")} |`);
}
process.exit(bad ? 1 : 0);
