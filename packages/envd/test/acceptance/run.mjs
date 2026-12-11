#!/usr/bin/env node
// `pnpm --filter @pixie/envd test:acceptance -- --check <n>` runs test/acceptance/check-<n>.test.ts;
// a range such as `--check 19-20` or a list such as `--check 7,9` runs several (design §15 inputs).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2).filter((a) => a !== "--");
const at = args.indexOf("--check");
const spec = at >= 0 ? args[at + 1] : undefined;
if (!spec || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(spec)) {
  console.error("usage: test:acceptance -- --check <n | a-b | a,b,...>");
  process.exit(64);
}
// Checks taken out of design §16, with why: a range skips them, and naming one alone says so.
const RETIRED = { 10: "the executor no longer checks a member's ID token: it trusts the control plane's grants (option E, #572)" };
const checks = spec.split(",").flatMap((part) => {
  const [a, b = a] = part.split("-").map(Number);
  if (a === b && RETIRED[a]) {
    console.error(`check ${a} was retired: ${RETIRED[a]}`);
    process.exit(64);
  }
  return Array.from({ length: b - a + 1 }, (_, i) => a + i).filter((n) => !RETIRED[n]);
});
const dir = fileURLToPath(new URL(".", import.meta.url));
const files = checks.map((n) => `test/acceptance/check-${n}.test.ts`);
const missing = files.filter((f) => !existsSync(new URL(`../../${f}`, import.meta.url)));
if (missing.length) {
  console.error(`no such check: ${missing.join(", ")} (in ${dir})`);
  process.exit(64);
}
// Checks 7 to 13 run in the hosted mode and share one session (one staging deployment, one account stack, one
// environment), so they run together, in order, under their own config, and never with the others.
// Checks 22 and 23 (public routes on pixie.ai) run in the same hosted session, for its staging deployment and test user.
const HOSTED = (n) => (n >= 7 && n <= 13) || n === 22 || n === 23;
const hosted = checks.filter(HOSTED);
if (hosted.length && hosted.length !== checks.length) {
  console.error("checks 7 to 13 and 22 share one hosted session: run them apart from the others, e.g. --check 7-13,22");
  process.exit(64);
}
const config = hosted.length ? ["--config", "test/acceptance/vitest.hosted.config.ts"] : [];
// PIXIE_ACCEPTANCE_DRY_RUN=1 prints the files a --check would run (and the hosted config, when it applies), and runs none.
if (process.env.PIXIE_ACCEPTANCE_DRY_RUN === "1") {
  console.log([...(config.length ? [`# ${config.join(" ")}`] : []), ...files].join("\n"));
  process.exit(0);
}
// Anything after the check list goes to vitest as it is, such as --reporter=verbose for a run whose passes are evidence.
const extra = args.filter((a, i) => i !== at && i !== at + 1);
const r = spawnSync("pnpm", ["exec", "vitest", "run", ...config, "--no-file-parallelism", ...extra, ...files], { stdio: "inherit", cwd: fileURLToPath(new URL("../..", import.meta.url)) });
process.exit(r.status ?? 1);
