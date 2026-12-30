// Prints one CHECK line per item from a vitest JSON report: a test's name starts with its item id, and an item with
// several tests passes when all of them do.
import { readFileSync } from "node:fs";
const why = new Map();
for (const f of JSON.parse(readFileSync(process.argv[2], "utf8")).testResults)
  for (const t of f.assertionResults) {
    const [id, name] = t.title.split(/: (.*)/s);
    if (!why.has(id)) why.set(id, []);
    if (t.status !== "passed") why.get(id).push(`${name}: ${(t.failureMessages[0] ?? t.status).split("\n").filter((l) => !/^\s+at /.test(l)).slice(0, 6).join(" ").slice(0, 400)}`);
  }
for (const [id, failed] of why) console.log(`CHECK ${id} ${failed.length ? `fail ${failed.join(" | ")}` : "pass"}`);
