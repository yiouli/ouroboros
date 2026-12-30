#!/usr/bin/env node
// The build-bench runner: plain Claude Code on real closed GitHub issues.
//
// For each case it checks the repo out at the commit just before the fixing PR merged, hands the
// agent only the issue's text (tasks/<id>.md), and runs plain headless Claude Code in a Docker box
// whose one way out is a proxy that refuses the case's repository on GitHub and its mirrors, so the
// live fix cannot be read. Every question the agent asks gets "your recommendation". When the
// session has stopped working, a Sonnet judge calls it done, blocked, or asking (reply and go on).
// After done or blocked the runner saves the change (git diff from the base, untracked files too),
// the last message, the stream, the transcript and the proxy's logs.
//
//   node run.mjs [--case <id>]... [--out <dir>] [--model claude-opus-5-6] [--effort medium]
//                [--judge-model claude-sonnet-5-5] [--max-replies N] [--timeout-min N] (default: by the case's PR-count band, lib/limits.mjs)
//                [--stray-grace-min 10] [--quiet-sec 20] [--memory 12g] [--cpus 6] [--depth 200]
//                [--rebuild-image] [--keep]
//
// Needs Docker, a logged-in Claude Code on the host (for the judge), and a token for the agent:
// CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY, in the environment or
// in ~/.config/ob-build-bench/token. Cases run one at a time.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureImages, checkout, start, copyOut } from "./lib/sandbox.mjs";
import { runSession } from "./lib/session.mjs";
import { makeJudge } from "./lib/judge.mjs";
import { pickCases } from "../lib/pick-cases.mjs";
import { limitsFor } from "./lib/limits.mjs";
import { captureChanges } from "./lib/capture.mjs";
import { baseTime, packagesAt } from "./lib/packages.mjs";
import { resultsPath, saveResults } from "../lib/save-results.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(homedir(), ".cache/ob-build-bench");

const opt = { case: [], out: null, model: "claude-opus-5-6", effort: "medium", "judge-model": "claude-sonnet-5-5",
  "max-replies": null, "timeout-min": null, "stray-grace-min": 10, "quiet-sec": 20, memory: "12g", cpus: 6, depth: 200,
  "rebuild-image": false, keep: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  if (!(k in opt)) { console.error(`unknown option ${argv[i]}`); process.exit(64); }
  if (typeof opt[k] === "boolean") opt[k] = true;
  else if (Array.isArray(opt[k])) opt[k].push(argv[++i]);
  else opt[k] = typeof opt[k] === "number" || k === "max-replies" || k === "timeout-min" ? Number(argv[++i]) : argv[++i];
}

function authEnv() {
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) if (process.env[k]) return { [k]: process.env[k] };
  const f = join(homedir(), ".config/ob-build-bench/token");
  if (existsSync(f)) {
    const t = readFileSync(f, "utf8").trim();
    return t.startsWith("sk-ant-api") ? { ANTHROPIC_API_KEY: t } : { CLAUDE_CODE_OAUTH_TOKEN: t };
  }
  console.error("No token for the agent. Run `claude setup-token` and put the token in ~/.config/ob-build-bench/token (or set CLAUDE_CODE_OAUTH_TOKEN).");
  process.exit(2);
}

const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 512 << 20 });

/** The agent's whole change from the base: commits, staged, unstaged and untracked (ignored files left out). */

const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const picked = pickCases(cases, { ids: opt.case });
if (picked.some((c) => c.set)) { console.error("a vague case has a requester who answers its questions, which only a hosted run has: use ../hosted/run.mjs"); process.exit(64); }
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = resolve(opt.out ?? join(CACHE, "runs", stamp));
mkdirSync(outRoot, { recursive: true });
const auth = authEnv();
ensureImages(HERE, opt["rebuild-image"]);
const judge = makeJudge({ model: opt["judge-model"] });
const summary = [];

for (const c of picked) {
  const runDir = join(outRoot, c.id);
  mkdirSync(runDir, { recursive: true });
  const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${c.id}: ${m}`; console.log(line); writeFileSync(join(runDir, "runner.log"), line + "\n", { flag: "a" }); };
  const task = readFileSync(join(HERE, "tasks", `${c.id}.md`), "utf8");
  writeFileSync(join(runDir, "task.md"), task);
  let box = null, result;
  try {
    log(`checkout ${c.repo} at ${c.base_sha.slice(0, 10)}`);
    checkout(c, CACHE, join(runDir, "repo"), opt.depth);
    const packages = await packagesAt(c, baseTime(join(runDir, "repo")));
    const pkgNote = [...Object.entries(packages.npm).map(([n, r]) => `npm ${n} <= ${r.latest}`), ...Object.entries(packages.pypi).map(([n, r]) => `pypi ${n} <= ${r.latest}`)];
    log(`own packages held at the base (${packages.cutoff}): ${pkgNote.length ? pkgNote.slice(0, 6).join(", ") + (pkgNote.length > 6 ? `, and ${pkgNote.length - 6} more` : "") : "none published"}`);
    box = start({ packages, c, tag: `${c.id}-${stamp}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 50), runDir, cacheDir: CACHE, benchDir: HERE, memory: opt.memory, cpus: opt.cpus });
    const lim = limitsFor(c, opt);
    log(`session: ${opt.model}, effort ${opt.effort}; band ${c.band}: ${lim.timeoutMin} min, ${lim.maxReplies} replies`);
    const s = await runSession({
      agent: box.agent, task, model: opt.model, effort: opt.effort, authEnv: auth, streamPath: join(runDir, "stream.jsonl"), decide: (last) => judge(task, last),
      limits: { maxReplies: lim.maxReplies, timeoutMin: lim.timeoutMin, strayGraceMin: opt["stray-grace-min"], quietSec: opt["quiet-sec"] }, log,
    });
    copyOut(box.agent, "/home/agent/.claude/projects", join(runDir, "transcripts"));
    const changes = captureChanges(join(runDir, "repo"), c.base_sha, runDir);
    if (s.status !== "done") writeFileSync(join(runDir, "last-message.md"), s.lastMessage || "(no text)\n");
    const blocked = existsSync(join(runDir, "proxy/blocked.jsonl")) ? readFileSync(join(runDir, "proxy/blocked.jsonl"), "utf8").trim().split("\n").length : 0;
    result = { id: c.id, repo: c.repo, issue: c.issue, base_sha: c.base_sha, model: opt.model, effort: opt.effort, ...s, changes, blocked_requests: blocked,
      own_packages: { cutoff: packages.cutoff, held_at: pkgNote },
      judge_cost_usd: s.verdicts.reduce((a, v) => a + (v.cost ?? 0), 0) };
    log(`${s.status} after ${s.minutes.toFixed(1)} min, ${s.replies} repl${s.replies === 1 ? "y" : "ies"}; change ${changes.lines} lines in ${changes.files} files; ${blocked} blocked request(s)`);
  } catch (e) {
    log(`error: ${e.stack ?? e}`);
    result = { id: c.id, repo: c.repo, status: "error", error: String(e.message ?? e) };
  } finally {
    if (box && !opt.keep) box.stop();
  }
  writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 1) + "\n");
  // Only the results stay on this machine: the checkout goes once changes.patch holds the agent's change.
  if (!opt.keep) try { rmSync(join(runDir, "repo"), { recursive: true, force: true }); } catch (e) { log(`checkout not removed: ${e.message}`); }
  saveResults(runDir, resultsPath("build-bench", runDir), { say: log });
  summary.push(result);
  writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
}

console.log(`\nresults in ${outRoot}`);
for (const r of summary) console.log(`  ${r.id.padEnd(28)} ${String(r.status).padEnd(12)} ${r.changes ? `${r.changes.lines} lines / ${r.changes.files} files` : r.error ?? ""}`);
