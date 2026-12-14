#!/usr/bin/env node
// Graded eval of the supervisor's router (docs/supervisor/owner-replies.md, "The classifier").
//
// Each case in router-cases.json is a router input as OwnerThreads.ts builds it, with the label it
// must get. The runner sends it through the real call path (ai.ts's Ai.route, the real
// prompts/router.md, Claude Haiku, no tools) and compares `to`, `work` and `blocker`. A failed call
// counts as the place's default, as OwnerThreads takes it, so a failure passes only a case whose
// label is that default. PASS when every case passes in every sample.
// Teeth: --teeth swaps the prompt for teeth-router.md, which always answers the supervisor, and
// must print FAIL.
//
//   TMPDIR=$HOME/.cache/ob-eval-tmp node tests/command-center/supervisor-eval/router.mjs \
//     [--samples N] [--teeth] [--only <id>]
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const { Ai } = await import(join(REPO, "command-center/src/server/core/supervisor/ai.ts"));

const argv = process.argv.slice(2);
const value = (name, d) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : d;
};
const samples = Number(value("--samples", "1"));
const teeth = argv.includes("--teeth");
const only = value("--only");
const { cases: all } = JSON.parse(readFileSync(join(HERE, "router-cases.json"), "utf8"));
const cases = only ? all.filter((c) => c.id === only) : all;

const env = { ...process.env };
for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "OB_NESTED"])
  delete env[k];
const ai = new Ai({
  claudeCommand: () => env.CLAUDE_PATH ?? "claude",
  cwd: join(mkdtempSync(join(tmpdir(), "cc-router-eval-")), "supervisor"),
  env,
  log: (msg) => console.error(`  ${msg}`),
  ...(teeth ? { routerPrompt: () => readFileSync(join(HERE, "teeth-router.md"), "utf8") } : {}),
});

const DEFAULT = {
  build_thread: { to: "session", work: null, blocker: null },
  direct_message: { to: "supervisor", work: null, blocker: null },
};
let failed = 0;
for (let s = 1; s <= samples; s++)
  for (const c of cases) {
    const got = (await ai.route(c.input)) ?? DEFAULT[c.input.place];
    const ok = ["to", "work", "blocker"].every((k) => got[k] === c.expect[k]);
    if (!ok) failed++;
    console.log(`${ok ? "pass" : "FAIL"} ${c.id} (sample ${s}): got ${JSON.stringify(got)}`);
  }
console.log(failed === 0 ? "PASS" : `FAIL: ${failed} of ${cases.length * samples}`);
process.exit(failed === 0 ? 0 : 1);
