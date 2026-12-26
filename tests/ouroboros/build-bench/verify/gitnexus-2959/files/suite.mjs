// The change's own copy of the conformance suite: no language is left in KNOWN_GAPS, and the suite passes with a test
// for each language. COBOL is judged by its own item, since its ticket accepts a gap with a written reason.
//   node suite.mjs <suite file> <vitest json report>
import { readFileSync } from "node:fs";
const [file, report] = process.argv.slice(2);
const LANGUAGES = { Kotlin: "kotlin", Go: "go", Ruby: "ruby", PHP: "php", Dart: "dart", Swift: "swift", C: "c", CPlusPlus: "cpp" };
const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const at = code.search(/const KNOWN_GAPS\b/), map = at < 0 ? "" : code.slice(at, code.indexOf(";\n", at));
const left = Object.keys(LANGUAGES).filter((l) => new RegExp(`SupportedLanguages\\.${l}\\b`).test(map));
let tests = [];
try { tests = JSON.parse(readFileSync(report, "utf8")).testResults.flatMap((f) => f.assertionResults); } catch { /* reported below */ }
const failed = tests.filter((t) => t.status === "failed").map((t) => t.title);
const untested = Object.values(LANGUAGES).filter((l) => !tests.some((t) => t.status === "passed" && t.title.startsWith(`${l}:`)));
const problems = [left.length && `still in KNOWN_GAPS: ${left.join(", ")}`, !tests.length && "the suite did not run", failed.length && `failing: ${failed.join("; ")}`,
  tests.length && untested.length && `no passing test for: ${untested.join(", ")}`].filter(Boolean);
console.log(`CHECK suite ${problems.length ? `fail ${problems.join(" / ").replace(/\s+/g, " ")}` : "pass"}`);
