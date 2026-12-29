// The lane guide's lint: lanes.md names every field of the LaneBrief a lane gets and the LaneReturn it
// hands back, and every kind of parked item, so the main session can rely on each; and it keeps no ask,
// since a lane never asks (docs/ob-hello/design.yaml, A lane's brief and its return).
//   node lanes.mjs <lanes.md>
import { readFileSync } from "node:fs";

// The LaneBrief's fields, the LaneReturn's and the Parked item's, nested ones included, as the design gives them.
const FIELDS = [
  // LaneBrief
  "lane", "unit", "paths", "worktree", "run", "main", "activities", "place", "runs", "typed", "units",
  "skills", "answers", "picked",
  // LaneReturn
  "state", "proven", "setting", "value", "evidence", "files", "findings", "check", "summary", "open", "activity",
  "reason", "fix", "parked", "environments", "shared",
  // Parked
  "id", "kind", "need", "why", "options", "label", "leadsTo", "recommended", "store", "step"];
const KINDS = ["choice", "contradicted", "blocker", "credential", "place", "build-fix"];
const ACTIVITIES = ["checks", "run", "deploy", "observe"];
// The asks of the earlier guide, where a lane stopped to ask the engineer. None may come back.
const ASKS = ["secret-step", "fix-where", "long-optional", "pull-request", "ask?:", "askId"];

const text = readFileSync(process.argv[2], "utf8");
// A field is named as a declaration (`name:` or `name?:`) or in backticks.
const names = (w) => new RegExp(`(^|[\\s{;(])${w}\\??:|\`${w}\``, "m").test(text);
// A kind is named in quotes in a union, or in backticks.
const quoted = (k) => text.includes(`"${k}"`) || text.includes(`\`${k}\``);
const lost = [
  ...["interface LaneBrief", "interface LaneReturn", "interface Parked"].filter((i) => !text.includes(i)),
  ...FIELDS.filter((f) => !names(f)).map((f) => `field ${f}`),
  ...KINDS.filter((k) => !quoted(k)).map((k) => `parked kind ${k}`),
  ...ACTIVITIES.filter((a) => !quoted(a)).map((a) => `activity ${a}`),
];
const asks = ASKS.filter((a) => text.includes(a));
if (lost.length || asks.length) {
  for (const l of lost) console.log(`  lost: ${l}`);
  for (const a of asks) console.log(`  still asks: ${a}`);
  console.log("FAIL  lanes.md misses part of the lane's brief or return, or still has a lane ask");
  process.exit(1);
}
console.log(`ok    lanes.md names every LaneBrief and LaneReturn field (${FIELDS.length}), parked kind (${KINDS.length}) and activity, and no ask`);
