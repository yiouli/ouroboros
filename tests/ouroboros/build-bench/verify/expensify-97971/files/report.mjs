// Prints CHECK lines from jest's JSON reports.
//   report.mjs <report> <ids...>          one line per id; a test's name is its item id
//   report.mjs --all <id> <problem or empty> <reports...>    one line: no problem, and every test of every report passed
import { existsSync, readFileSync } from "node:fs";
const read = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { testResults: [{ status: "failed", message: "the test run crashed or ran out of time", assertionResults: [] }] });
const plain = (s) => s.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("at ")).slice(0, 14).join(" ").slice(0, 900);
const args = process.argv.slice(2);
if (args[0] === "--all") {
  const [, id, problem, ...files] = args;
  const results = files.flatMap((f) => read(f).testResults);
  const bad = results.flatMap((r) => {
    const failed = r.assertionResults.filter((t) => t.status === "failed").map((t) => `${t.fullName}: ${plain(t.failureMessages[0] ?? "").slice(0, 200)}`);
    return failed.length || r.status === "passed" ? failed : [`${r.name?.split("/tests/").pop() ?? ""} did not run: ${plain(r.message)}`];
  });
  const passed = results.flatMap((r) => r.assertionResults).filter((t) => t.status === "passed").length;
  if (problem) bad.unshift(problem);
  console.log(bad.length || !passed ? `CHECK ${id} fail ${passed} tests passed; ${bad.slice(0, 6).join(" ; ").slice(0, 1400)}` : `CHECK ${id} pass ${passed} tests`);
} else {
  const [file, ...ids] = args;
  const { testResults } = read(file);
  const tests = new Map(testResults.flatMap((f) => f.assertionResults).map((t) => [t.title, t]));
  for (const id of ids) {
    const t = tests.get(id);
    if (t?.status === "passed") console.log(`CHECK ${id} pass`);
    else console.log(`CHECK ${id} fail ${plain(t?.failureMessages[0] || testResults[0]?.message || "the test run crashed")}`);
  }
}
