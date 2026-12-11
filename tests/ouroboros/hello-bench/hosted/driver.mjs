#!/usr/bin/env node
// One hello-bench case, run inside the hosted environment's `ob` service (compose.env.yaml), where /repo is this
// worktree and Claude Code signs in with the CLAUDE_CODE_OAUTH_TOKEN secret. run.mjs starts it detached, one per
// case, and polls /work/<id>/status.json. It:
//   1. checks the case's repo out at its pinned commit as a fresh clone would look, in /work/<id>/repo;
//   2. runs plain headless Claude Code with the plugin from /repo/plugins/ouroboros, its own config folder and ob
//      state folder, and types /ob:hello; menus get their recommended option (sandbox/answer.mjs);
//   3. waits until the session has stopped working and no /ob:hello lane runs; the close (the last message names
//      .ouroboros/profile.yaml) ends it as done, anything else gets "your recommendation", up to --max-replies;
//   4. packs the results into /work/<id>/out.tgz and writes the final status.
//   node driver.mjs --case <id> [--model M] [--effort E] [--max-replies 5] [--timeout-min 180] [--quiet-sec 30]
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSession } from "../../build-bench/lib/session.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH = join(HERE, "..");
const PLUGIN = join(BENCH, "../../../plugins/ouroboros");
const opt = { case: null, model: "claude-opus-5-5", effort: "medium", "max-replies": 5, "timeout-min": 180, "quiet-sec": 30, "stray-grace-min": 10, depth: 200 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) { const k = argv[i].replace(/^--/, ""); opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i]; }
const c = JSON.parse(readFileSync(join(BENCH, "cases.json"), "utf8")).find((x) => x.id === opt.case);
if (!c) { console.error(`no case ${opt.case}`); process.exit(64); }

const work = `/work/${c.id}`, repo = join(work, "repo"), state = join(work, "ob-state"), out = join(work, "out");
const started = Date.now();
const status = (o) => writeFileSync(join(work, "status.json"), JSON.stringify({ id: c.id, at: new Date().toISOString(), minutes: (Date.now() - started) / 60000, ...o }) + "\n");
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${c.id}: ${m}`; console.log(line); writeFileSync(join(out, "runner.log"), line + "\n", { flag: "a" }); };
const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20 });

rmSync(work, { recursive: true, force: true });
for (const d of [repo, state, out, join(work, "claude")]) mkdirSync(d, { recursive: true });
status({ phase: "checkout" });

const { lanesRunning } = await import(join(PLUGIN, "bin/ob-engine"));
let result;
try {
  // A fresh clone's shape: origin on GitHub, the default branch and origin/<default> and origin/HEAD at the commit.
  git("init", "-q", "-b", c.default_branch, repo);
  git("-C", repo, "remote", "add", "origin", `https://github.com/${c.repo}.git`);
  git("-C", repo, "fetch", "-q", `--depth=${opt.depth}`, "origin", c.sha);
  git("-C", repo, "checkout", "-q", "-B", c.default_branch, c.sha);
  git("-C", repo, "update-ref", `refs/remotes/origin/${c.default_branch}`, c.sha);
  git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${c.default_branch}`);
  git("-C", repo, "branch", "-q", "--set-upstream-to", `origin/${c.default_branch}`);
  git("-C", repo, "config", "user.name", "Eval Engineer");
  git("-C", repo, "config", "user.email", "eval-engineer@example.invalid");
  if (git("-C", repo, "rev-parse", "HEAD").trim() !== c.sha) throw new Error("checkout is not at the pinned commit");
  log(`checked out ${c.repo} at ${c.sha.slice(0, 10)} (${c.default_branch})`);

  // The answer hook and connectors off, as settings only this session reads.
  const settings = join(work, "settings.json");
  writeFileSync(settings, JSON.stringify({ disableClaudeAiConnectors: true,
    hooks: { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: `node ${join(BENCH, "sandbox/answer.mjs")}` }] }] } }));

  // What the agent left running: processes under this session's claude, less ob's own tool servers.
  const mine = () => {
    const ps = (spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [pid, ppid, ...a] = l.split(/\s+/); return { pid: +pid, ppid: +ppid, args: a.join(" ") }; });
    const kids = new Map(); for (const p of ps) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
    const root = ps.find((p) => p.args.includes(`--settings ${settings}`) && /claude/.test(p.args));
    if (!root) return [];
    const all = []; const walk = (pid) => { for (const k of kids.get(pid) ?? []) { all.push(k); walk(k.pid); } }; walk(root.pid);
    return all.filter((p) => !/plugins\/ouroboros\/bin\/(ob|ob-engine|pixie-env)\b|<defunct>$|^ps -eo/.test(p.args));
  };

  status({ phase: "session" });
  const s = await runSession({
    agent: `hello-bench-${c.id}`, spawnHere: repo, task: "/ob:hello", model: opt.model, effort: opt.effort, authEnv: {},
    streamPath: join(out, "stream.jsonl"),
    claudeArgs: ["--plugin-dir", PLUGIN, "--permission-prompt-tool", "stdio"], settingsPath: settings,
    env: { OB_STATE_HOME: state, CLAUDE_CONFIG_DIR: join(work, "claude"), HELLO_BENCH_ANSWERS: join(out, "answers.jsonl"), IS_SANDBOX: "1" },
    holding: () => lanesRunning(state), strays: mine,
    decide: async (last) => /\.ouroboros\/profile\.yaml/.test(last ?? "")
      ? { verdict: "done", reason: "the last message is /ob:hello's close" }
      : { verdict: "asking", reason: "stopped before the close" },
    limits: { maxReplies: opt["max-replies"], timeoutMin: opt["timeout-min"], strayGraceMin: opt["stray-grace-min"], quietSec: opt["quiet-sec"] }, log,
  });

  // What the sitting left: the change from the commit, the .ouroboros folder, the close, the transcripts.
  const envs = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo", ".pnpm-store"];
  git("-C", repo, "add", "-A", "--", ".", ...envs.map((d) => `:(exclude,glob)**/${d}/**`));
  writeFileSync(join(out, "changes.patch"), git("-C", repo, "diff", "--binary", "--cached", c.sha));
  const stat = git("-C", repo, "diff", "--cached", "--numstat", c.sha).trim().split("\n").filter(Boolean)
    .map((l) => l.split("\t")).map(([a, d, f]) => ({ file: f, added: a === "-" ? 0 : +a, deleted: d === "-" ? 0 : +d }));
  writeFileSync(join(out, "last-message.md"), s.lastMessage || "(no text)\n");
  if (existsSync(join(repo, ".ouroboros"))) cpSync(join(repo, ".ouroboros"), join(out, "ouroboros"), { recursive: true });
  if (existsSync(join(work, "claude/projects"))) cpSync(join(work, "claude/projects"), join(out, "transcripts"), { recursive: true });
  cpSync(state, join(out, "ob-state"), { recursive: true });
  const answers = existsSync(join(out, "answers.jsonl")) ? readFileSync(join(out, "answers.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  result = { id: c.id, repo: c.repo, sha: c.sha, model: opt.model, effort: opt.effort, plugin: git("-C", "/repo", "rev-parse", "HEAD").trim(), ...s,
    questions: answers.reduce((n, a) => n + Object.keys(a.answers).length, 0),
    recommended_taken: answers.reduce((n, a) => n + Object.values(a.answers).filter((v) => v !== "your recommendation").length, 0),
    profile: existsSync(join(repo, ".ouroboros/profile.yaml")),
    changes: { files: stat.length, lines: stat.reduce((t, x) => t + x.added + x.deleted, 0), stat } };
  log(`${s.status} after ${s.minutes.toFixed(1)} min, ${result.questions} question(s), ${s.replies} replies; profile ${result.profile ? "written" : "missing"}`);
} catch (e) {
  result = { id: c.id, repo: c.repo, status: "error", error: String(e.stack ?? e) };
  log(`error: ${e.stack ?? e}`);
}
writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 1) + "\n");
spawnSync("tar", ["-czf", join(work, "out.tgz"), "-C", work, "out"]);
status({ phase: "finished", status: result.status });
