// The failures of one benchmark that do not depend on the machine's speed: a changed answer, count or index size, or a
// language it does not cover.   node bench.mjs <benchmark> <log>
import { readFileSync } from "node:fs";
const [name, file] = process.argv.slice(2), log = readFileSync(file, "utf8");
const at = log.search(/\] FAIL/);
const failures = at < 0 ? [`it did not finish: ${log.trim().slice(-300)}`] : log.slice(at).split(/\n\s+- /).slice(1);
const real = at < 0 ? failures : failures.filter((f) => !/ > budget /.test(f) || /retained-heap/.test(f));
if (real.length) console.log(`${name}: ${real.length} failures, such as ${real.slice(0, 4).map((f) => f.slice(0, 150)).join(" / ")}`.replace(/\s+/g, " "));
