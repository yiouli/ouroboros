// The project's own tests, as they were at the base. Most of them replace whole modules with stand-ins, which break on any
// new function the change calls, so a test that fails is run again in the change's version of its file: the change may
// adapt a test, under the same name, but not drop it. A failure that only says a stand-in lacks a new export never counts.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";

const FILES = {
  cli: ["src/nonInteractiveCli", "src/nonInteractiveCliAgentSession", "src/utils/cleanup", "src/utils/errors"],
  core: ["src/core/geminiChat", "src/core/client", "src/services/chatRecordingService", "src/services/shellExecutionService", "src/utils/sessionUtils", "src/agent/legacy-agent-session"],
};
const PINS_THE_BUG = "should gracefully shutdown when SIGHUP is received"; // with exit code 0
const STAND_IN_LACKS = /No "\w+"( export is defined on the|…)/;

/** Runs one package's test files as they are at a commit; resolves with each test's result by file and name. */
function run(pkg, files, commit) {
  const cwd = resolve("packages", pkg), out = `/tmp/own-${pkg}.json`, results = new Map();
  const there = files.filter((f) => spawnSync("git", ["cat-file", "-e", `${commit}:packages/${pkg}/${f}`]).status === 0);
  if (!there.length) return results;
  execFileSync("git", ["checkout", "-q", commit, "--", ...there.map((f) => `packages/${pkg}/${f}`)]);
  rmSync(out, { force: true });
  spawnSync("npx", ["vitest", "run", "--retry=2", "--coverage.enabled=false", "--reporter=json", `--outputFile.json=${out}`, ...there], { cwd, stdio: "ignore" });
  for (const f of JSON.parse(readFileSync(out, "utf8")).testResults) {
    const file = relative(cwd, f.name);
    if (f.status === "failed" && !f.assertionResults.some((t) => t.status === "failed")) results.set(`${file}: loads`, { file, ok: false, why: f.message });
    for (const t of f.assertionResults) results.set(`${file}: ${t.fullName}`, { file, ok: t.status !== "failed", why: t.failureMessages?.[0] ?? "" });
  }
  return results;
}

const broken = [];
let count = 0;
for (const [pkg, names] of Object.entries(FILES)) {
  const base = run(pkg, names.map((n) => `${n}.test.ts`), process.env.BASE);
  count += base.size;
  const failed = [...base].filter(([name, r]) => !r.ok && !name.includes(PINS_THE_BUG) && !STAND_IN_LACKS.test(r.why));
  const own = failed.length ? run(pkg, [...new Set(failed.map(([, r]) => r.file))], "HEAD") : new Map();
  for (const [name, r] of failed) {
    const adapted = own.get(name)?.ok || (name.endsWith(": loads") && [...own].some(([, o]) => o.file === r.file) && [...own].every(([, o]) => o.file !== r.file || o.ok));
    if (adapted) console.log(`NOTE the change adapted a test: ${name} (at the base: ${r.why.split("\n")[0].slice(0, 160)})`);
    else { broken.push(name); console.log(`${name}\n${r.why.slice(0, 1200)}`); }
  }
}
console.log(count < 500 ? `CHECK existing-tests fail only ${count} tests ran` : broken.length ? `CHECK existing-tests fail ${broken.slice(0, 5).join(" / ")}` : "CHECK existing-tests pass");
