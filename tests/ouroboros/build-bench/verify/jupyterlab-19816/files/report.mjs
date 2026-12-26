// Prints one CHECK line for each item from jest's JSON reports. The first word of a test's name is its item id, and an
// item passes when all its tests do.
import { readFileSync } from "node:fs";
const items = new Map();
for (const file of process.argv.slice(2)) {
  let report;
  try { report = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
  for (const suite of report.testResults) for (const t of suite.assertionResults) {
    const id = t.title.split(" ")[0], why = (t.failureMessages[0] ?? t.status).replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => l.trim() && !/^\s+at /.test(l)).slice(0, 16).join(" ");
    if (!items.has(id)) items.set(id, []);
    if (t.status !== "passed") items.get(id).push(`${t.title}: ${why.slice(0, 400)}`);
  }
}
for (const [id, failed] of items) console.log(`CHECK ${id} ${failed.length ? `fail ${failed.join(" / ").slice(0, 1400)}` : "pass"}`);
