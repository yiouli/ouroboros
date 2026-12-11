#!/usr/bin/env node
// Graded eval of the requirements judge (docs/request-confirmation, "The judge"): for each owner
// message in cases.json, with the agent's reply before it, `ob hook requirements` must add the
// judge's line exactly when the message states, corrects or clarifies product or solution
// requirements. Each case runs the real hook from plugins/ouroboros/bin/ob, which calls Haiku, in
// a scratch repository set up for ob. PASS when every sample scores at least
// 36 of the 40 cases, with GH-630's 13:26 and 15:18 messages judged as requirements in each.
// Teeth: --teeth sets OB_JUDGE_BARE=1, which asks the judge with no definition of a requirement and no reply, and
// must print FAIL. Rebuild the bundle first: pnpm --filter @pixie/ob-cli bundle.
//
//   node tests/ouroboros/evals/requirements-judge/run.mjs [--samples N] [--teeth] [--only <id>]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../../..");
const OB = join(REPO, "plugins/ouroboros/bin/ob");
const LINE = "Requirements: this message states or changes product or solution requirements.";
const MUST = ["gh630-1326-lineage", "gh630-1518-feedback"];
const PASS_AT = 36;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, d) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : d; };
const samples = Number(value("--samples", "1"));
const teeth = flag("--teeth");
const only = value("--only");

const { cases: all } = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const cases = only ? all.filter((c) => c.id === only) : all;

// A scratch repository set up for ob, so the hook acts.
const root = mkdtempSync(join(tmpdir(), "ob-judge-"));
const repo = join(root, "repo");
mkdirSync(join(repo, ".ouroboros"), { recursive: true });
writeFileSync(join(repo, ".ouroboros/profile.yaml"), "schema_version: 3\nproject: { name: shop, repo: acme/shop }\n");
execFileSync("git", ["init", "-q"], { cwd: repo });
const env = { ...process.env, ...(teeth ? { OB_JUDGE_BARE: "1" } : {}) };
for (const k of ["OB_NESTED", "OB_HOOK_LOG"]) delete env[k];

/** Whether the hook added the judge's line for one case. */
function judged(c, i) {
  const transcript = join(root, `t${i}.jsonl`);
  const entries = [
    { type: "user", message: { role: "user", content: "(earlier request)" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: c.reply }] } },
  ];
  writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const payload = { hook_event_name: "UserPromptSubmit", cwd: repo, transcript_path: transcript, prompt: c.message, session_id: `judge-${i}` };
  const r = spawnSync(OB, ["hook", "requirements"], { input: JSON.stringify(payload), cwd: repo, env, encoding: "utf8", timeout: 60_000 });
  return (r.stdout ?? "").includes(LINE);
}

let passed = true;
for (let s = 1; s <= samples; s++) {
  let score = 0;
  const misses = [];
  cases.forEach((c, i) => {
    const got = judged(c, i);
    if (got === c.requirements) score++;
    else misses.push(`${c.id} (labelled ${c.requirements ? "requirements" : "none"}, judged ${got ? "requirements" : "none"})`);
  });
  const mustMiss = MUST.filter((id) => misses.some((m) => m.startsWith(`${id} `)));
  const ok = !only && score >= PASS_AT && mustMiss.length === 0;
  passed &&= ok;
  console.log(`sample ${s}: ${score} of ${cases.length}${mustMiss.length ? `, missed ${mustMiss.join(", ")}` : ""}`);
  for (const m of misses) console.log(`  miss ${m}`);
}
rmSync(root, { recursive: true, force: true });
console.log(`${teeth ? "teeth: " : ""}${passed ? "PASS" : "FAIL"}`);
process.exit(passed ? 0 : 1);
