// The failed tests of a vitest run, one a line, and a line "<n> tests in <n> files".   node own.mjs <vitest json report>
import { readFileSync, rmSync } from "node:fs";
try {
  const files = JSON.parse(readFileSync(process.argv[2], "utf8")).testResults, name = (f) => f.name.split("/gitnexus/test/")[1];
  for (const f of files) {
    if (f.status === "failed" && !f.assertionResults.some((t) => t.status === "failed")) console.log(`${name(f)} does not run: ${(f.message ?? "").split("\n")[0]}`);
    for (const t of f.assertionResults) if (t.status === "failed") console.log(`${name(f)} > ${t.fullName}`);
  }
  console.log(`${files.reduce((n, f) => n + f.assertionResults.length, 0)} tests in ${files.length} files`);
  rmSync(process.argv[2]);
} catch (e) { console.log(`the tests did not run: ${e.message}`); }
