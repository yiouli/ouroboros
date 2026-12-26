// Reads vitest's JSON report of the project's own tests and prints the existing-tests line.
import { readFileSync } from "node:fs";
// Left out: tests that pin what the real change alters too, namely log and error texts (with the transform's own code in
// them), the exact list of exports, and a provider object without callApi.
const SKIP = [
  "util transform throws error if file does not export a function",
  "util transform throws error for unsupported file format",
  "util transform handles file transform function errors gracefully",
  "util transform handles inline transform function errors gracefully",
  "with contextTransform should throw error if transform returns non-string and non-string-array",
  "with contextTransform should throw error if transform returns array with non-string elements",
  "with contextTransform should throw error if transform fails",
  "index.ts exports should not have unexpected exports",
  "providerToIdentifier works with ApiProvider",
];
let report;
try { report = JSON.parse(readFileSync(process.argv[2], "utf8")); } catch { console.log("CHECK existing-tests fail vitest wrote no report"); process.exit(1); }
const failed = [], short = (f) => f.replace(/^.*?\/test\//, "test/");
let passed = 0;
for (const f of report.testResults) {
  if (f.status === "failed" && !f.assertionResults.length) failed.push(`${short(f.name)}: ${f.message?.slice(0, 200)}`);
  for (const t of f.assertionResults) {
    if (t.status === "passed") passed++;
    if (t.status === "failed" && !SKIP.some((s) => t.fullName.includes(s))) failed.push(`${short(f.name)}: ${t.fullName}: ${(t.failureMessages[0] ?? "").slice(0, 200)}`);
  }
}
console.log(`${passed} tests passed`);
for (const f of failed) console.log(`FAILED ${f.replace(/\s+/g, " ")}`);
console.log(`CHECK existing-tests ${failed.length || passed < 1000 ? `fail ${failed.length} failed, ${passed} passed: ${failed.slice(0, 4).join(" / ").replace(/\s+/g, " ")}` : "pass"}`);
