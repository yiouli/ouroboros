// Prints one CHECK line per test of a vitest JSON report; a test's name is its item id.
import { readFileSync } from "node:fs";
for (const f of JSON.parse(readFileSync(process.argv[2], "utf8")).testResults)
  for (const t of f.assertionResults)
    console.log(`CHECK ${t.title} ${t.status === "passed" ? "pass" : `fail ${(t.failureMessages[0] ?? t.status).split("\n").slice(0, 8).join(" ").slice(0, 700)}`}`);
