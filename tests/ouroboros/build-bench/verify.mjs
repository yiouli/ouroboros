#!/usr/bin/env node
// Runs cases' checks (verify/<id>/) on Pixie's hosted service, for the untouched base, the real change, and the changes
// in the run folders given, one environment per case (hosted/verify-driver.mjs does the work there).
// What a run folder's change got lands in <run folder>/<case id>/verify/, where grade.mjs reads it; base and real land in
// ~/.cache/ob-build-bench/verify/controls/<case id>/. Prints each case's result, and exits 1 when a method is not proven:
// the real change must pass every check, and the base must fail every core check.
//   node verify.mjs [<run folder>...] [--case <id>]... [--no-controls] [--on <environment id>] [--parallel N]
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeTips } from "./lib/merge-tips.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, "../../..");
const opt = { case: [], controls: true, on: "", parallel: 8 }, runs = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--case") opt.case.push(argv[++i]); else if (argv[i] === "--no-controls") opt.controls = false;
  else if (argv[i] === "--on") opt.on = argv[++i]; else if (argv[i] === "--parallel") opt.parallel = +argv[++i]; else runs.push(resolve(argv[i]));
}
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8")).filter((c) => (opt.case.length ? opt.case.includes(c.id) : existsSync(join(HERE, "verify", c.id, "items.json"))));
const MODES = JSON.parse(readFileSync(join(HERE, "modes.json"), "utf8"));
const CACHE = join(homedir(), ".cache/ob-build-bench/verify"), stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + `-${process.pid}`;
const send = join(CACHE, "send", stamp), outRoot = join(CACHE, "runs", stamp);
const items = (id) => JSON.parse(readFileSync(join(HERE, "verify", id, "items.json"), "utf8"));

/** Packs one case: the driver, the case's folder, and each change under its run folder's name. */
function pack(c) {
  const dir = join(send, c.id), bench = join(dir, "tests/ouroboros/build-bench"), changes = join(bench, "changes");
  mkdirSync(changes, { recursive: true });
  const copy = (f) => cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  for (const f of ["tests/ouroboros/hosted/case.mjs", ...["hosted/verify-driver.mjs", "cases.json", `tasks/${c.id}.md`, `verify/${c.id}`].map((f) => `tests/ouroboros/build-bench/${f}`)]) copy(f);
  const names = opt.controls ? ["base", "real"] : [], own_files = {};
  for (const run of runs) {
    const patch = join(run, c.id, "changes.patch");
    if (!existsSync(patch)) continue;
    const name = basename(run);
    if (readFileSync(patch).subarray(0, 6).toString() === "# tip ") {
      const merged = join(run, c.id, "merged.patch");
      if (!existsSync(merged)) writeFileSync(merged, mergeTips(join(run, c.id, "repo.bundle"), `https://github.com/${c.repo}.git`, c.base_sha, join(send, "merge", c.id, name)));
      cpSync(merged, join(changes, `${name}.patch`));
    } else cpSync(patch, join(changes, `${name}.patch`));
    own_files[name] = MODES[Object.keys(MODES).find((m) => name.startsWith(`${m}-`))]?.own_files ?? [];
    names.push(name);
  }
  writeFileSync(join(changes, "changes.json"), JSON.stringify({ names, real_sha: items(c.id).real_sha, own_files }));
  execFileSync("tar", ["-czf", `${dir}.tgz`, "-C", dir, "."]);
  rmSync(dir, { recursive: true });
  return names;
}
const names = new Map(cases.map((c) => [c.id, pack(c)]));

/** One hosted run of the cases that need one size of environment. */
const hosted = (group, size, prefix, parallel) => !group.length ? null : new Promise((res) => {
  const where = opt.on ? ["--on", opt.on] : ["--env-per-case", "--envs", prefix, "--parallel", String(parallel), "--cpus", String(size.cpus), "--memory-gb", String(size.memory_gb), "--disk-gb", "100"];
  spawn("node", [join(ROOT, "tests/ouroboros/hosted/run.mjs"), "build-bench", "--driver", "tests/ouroboros/build-bench/hosted/verify-driver.mjs", "--send", send,
    "--services", "ob", "--poll-sec", "20", "--out", outRoot, ...where, ...group.flatMap((c) => ["--case", c.id])], { stdio: "inherit" }).on("exit", res);
});
const big = cases.filter((c) => items(c.id).big), small = cases.filter((c) => !items(c.id).big);
const bigShare = !big.length ? 0 : !small.length ? opt.parallel : Math.max(1, Math.round(opt.parallel * big.length / cases.length));
await Promise.all([hosted(small, { cpus: 4, memory_gb: 16 }, `bv${process.pid}s`, opt.parallel - bigShare), hosted(big, { cpus: 8, memory_gb: 32 }, `bv${process.pid}l`, bigShare)]);
rmSync(send, { recursive: true });

let unproven = 0;
for (const c of cases) {
  const core = new Set(items(c.id).items.filter((it) => it.core).map((it) => it.id));
  for (const name of names.get(c.id)) {
    const from = join(outRoot, c.id, name), f = join(from, "checks.json");
    if (!existsSync(f)) { console.log(`${c.id} ${name}: NO RESULT`); unproven++; continue; }
    const r = JSON.parse(readFileSync(f, "utf8")), control = name === "base" || name === "real";
    const to = control ? join(CACHE, "controls", c.id, name) : join(runs.find((x) => basename(x) === name), c.id, "verify");
    rmSync(to, { recursive: true, force: true }); cpSync(from, to, { recursive: true });
    const failed = r.checks.filter((x) => x.result === "fail");
    const wrong = !control ? [] : r.status !== "ran" ? [r.error] : name === "real" ? failed.map((x) => `${x.id} fails: ${x.why.slice(0, 200)}`) : r.checks.filter((x) => core.has(x.id) && x.result === "pass").map((x) => `core ${x.id} passes`);
    if (wrong.length) unproven++;
    console.log(`${c.id} ${name}: ${r.status}, ${r.checks.length - failed.length} of ${r.checks.length} pass${control ? (wrong.length ? `  NOT PROVEN: ${wrong.join("; ")}` : "  as it should") : failed.length ? `, failed: ${failed.map((x) => x.id).join(", ")}` : ""}`);
  }
}
process.exit(unproven ? 1 : 0);
