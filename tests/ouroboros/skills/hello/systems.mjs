// The systems table's lint: one table, every row fills every column, each row's access is a kind
// ob access knows, and the table holds a row for each system the design names.
//   node systems.mjs <systems.md>
import { readFileSync } from "node:fs";

const KINDS = new Set(["logs", "traces", "metrics", "flags", "deploy", "documents"]);
const COLUMNS = ["System", "Access", "Detected from", "Program and login check", "Plugin or tool server", "Fresh install", "Web page", "Read call", "Proof call", "Expected output", "Engineer's step", "Documentation", "Checked on"];
// [system, access] for each system the design's systems table lists; a row's system is the first word of its cell.
const WANTED = [
  ...["cloudwatch", "gcp-logging", "azure-monitor", "sentry", "newrelic", "axiom", "loki", "vercel", "flyio", "heroku", "kubernetes", "datadog", "honeycomb", "grafana-cloud"].map((s) => [s, "logs"]),
  ["claude-artifacts", "documents"], ["notion", "documents"], ["google-docs", "documents"],
  ["prometheus", "metrics"], ["datadog", "metrics"], ["grafana-cloud", "metrics"],
  ["launchdarkly", "flags"],
  ...["github-actions", "vercel", "netlify", "flyio", "heroku", "railway", "cloudflare", "aws-ecs", "cloud-run", "kubernetes"].map((s) => [s, "deploy"]),
];

const text = readFileSync(process.argv[2], "utf8");
// A cell boundary is a pipe that no backslash escapes.
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
const tables = [];
let cur = null;
for (const line of text.split("\n")) {
  if (!line.trim().startsWith("|")) { cur = null; continue; }
  if (!cur) { cur = { header: cells(line), rows: [] }; tables.push(cur); continue; }
  if (/^\|[\s|:-]+\|$/.test(line.trim())) continue;
  cur.rows.push(cells(line));
}
const fails = [];
if (tables.length !== 1) fails.push(`${tables.length} tables, expected one`);
const t = tables[0] ?? { header: [], rows: [] };
if (t.header.join(" | ") !== COLUMNS.join(" | ")) fails.push(`columns are ${t.header.join(" | ")}, expected ${COLUMNS.join(" | ")}`);
for (const r of t.rows) {
  const name = r[0] || "(no system)";
  if (r.length !== t.header.length) fails.push(`${name}: ${r.length} cells, expected ${t.header.length}`);
  r.forEach((c, i) => { if (!c) fails.push(`${name}: the ${t.header[i] ?? `column ${i + 1}`} cell is empty`); });
  for (const k of (r[1] ?? "").split(/,\s*/)) if (!KINDS.has(k)) fails.push(`${name}: access "${k}" is not a kind ob access knows`);
  if (r[12] && !/^\d{4}-\d{2}-\d{2}$/.test(r[12])) fails.push(`${name}: checked on "${r[12]}" is not a day`);
  if (r[11] && !/^https:\/\//.test(r[11])) fails.push(`${name}: documentation "${r[11]}" is not a link`);
}
for (const [s, k] of WANTED) if (!t.rows.some((r) => (r[0] ?? "").split(" ")[0] === s && (r[1] ?? "").split(/,\s*/).includes(k))) fails.push(`no ${s} row for ${k}`);
for (const f of fails) console.log(`FAIL  systems.md: ${f}`);
if (fails.length) process.exit(1);
console.log(`ok    systems.md: ${t.rows.length} rows, every one fills every column`);
