#!/usr/bin/env node
// One build-bench case, run inside the hosted environment's `ob` service (compose.env.yaml), where /repo is this
// worktree and Claude Code signs in with the CLAUDE_CODE_OAUTH_TOKEN secret. run-hosted.mjs starts it detached, one
// per case, after hosted/setup.sh, and polls /work/<id>/status.json. It:
//   1. checks the repo out at the case's base in /work/<id>/repo (no remote, no reflog), as the local runner does;
//   2. starts this case's own mitmproxy on --port with sandbox/proxy's addons (the case's repo refused, its own
//      packages held at the base), and points the session at it through the proxy variables;
//   3. runs plain headless Claude Code with the issue text as its task, its own HOME, every question answered
//      "your recommendation"; when it stops, the Sonnet judge says done, blocked or asking (reply and go on);
//   4. packs the change (every branch and worktree, lib/capture.mjs), last message, stream, transcripts and proxy logs into /work/<id>/out.tgz.
// Unlike the local Docker box, nothing but the proxy variables keeps the session off the open network.
//   node driver.mjs --case <id> --port <n> [--model M] [--effort E] [--judge-model M] [--max-replies 20] ...
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSession } from "../lib/session.mjs";
import { makeJudge } from "../lib/judge.mjs";
import { baseTime, packagesAt } from "../lib/packages.mjs";
import { captureChanges } from "../lib/capture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH = join(HERE, "..");
const opt = { case: null, port: 18000, model: "claude-opus-5-5", effort: "medium", "judge-model": "claude-sonnet-5-5",
  "max-replies": 20, "timeout-min": 240, "stray-grace-min": 10, "quiet-sec": 20, depth: 200, ob: "" };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) { const k = argv[i].replace(/^--/, ""); if (k === "ob") { opt.ob = "1"; continue; } opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i]; }
// --ob: the session loads this worktree's ob plugin and is asked for /ob:build with the issue as its ticket.
const PLUGIN = join(BENCH, "../../../plugins/ouroboros");
const c = JSON.parse(readFileSync(join(BENCH, "cases.json"), "utf8")).find((x) => x.id === opt.case);
if (!c) { console.error(`no case ${opt.case}`); process.exit(64); }

const work = `/work/${c.id}`, repo = join(work, "repo"), out = join(work, "out"), home = join(work, "home");
const started = Date.now();
const status = (o) => writeFileSync(join(work, "status.json"), JSON.stringify({ id: c.id, at: new Date().toISOString(), minutes: (Date.now() - started) / 60000, ...o }) + "\n");
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${c.id}: ${m}`; console.log(line); writeFileSync(join(out, "runner.log"), line + "\n", { flag: "a" }); };
const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 << 20 });

rmSync(work, { recursive: true, force: true });
for (const d of [repo, out, home, join(out, "proxy"), join(work, "proxy-config")]) mkdirSync(d, { recursive: true });
status({ phase: "checkout" });
const issue = readFileSync(join(BENCH, "tasks", `${c.id}.md`), "utf8");
const task = opt.ob ? `/ob:build ${issue}` : issue;
writeFileSync(join(out, "task.md"), task);

let proxy = null, result;
try {
  git("init", "-q", "-b", "eval-base", repo);
  git("-C", repo, "fetch", "-q", `--depth=${opt.depth}`, `https://github.com/${c.repo}.git`, c.base_sha);
  git("-C", repo, "checkout", "-q", "-B", "eval-base", c.base_sha);
  git("-C", repo, "reflog", "expire", "--expire=now", "--all");
  if (git("-C", repo, "rev-parse", "HEAD").trim() !== c.base_sha) throw new Error("checkout is not at the base");
  git("-C", repo, "config", "user.name", "Eval Agent");
  git("-C", repo, "config", "user.email", "eval-agent@example.invalid");
  log(`checkout ${c.repo} at ${c.base_sha.slice(0, 10)}`);

  const packages = await packagesAt(c, baseTime(repo));
  const pkgNote = [...Object.entries(packages.npm).map(([n, r]) => `npm ${n} <= ${r.latest}`), ...Object.entries(packages.pypi).map(([n, r]) => `pypi ${n} <= ${r.latest}`)];
  log(`own packages held at the base (${packages.cutoff}): ${pkgNote.length ? pkgNote.slice(0, 6).join(", ") + (pkgNote.length > 6 ? `, and ${pkgNote.length - 6} more` : "") : "none published"}`);
  writeFileSync(join(work, "proxy-config/packages.json"), JSON.stringify(packages));

  // This case's proxy: the same addons as the local box's, configured by environment.
  proxy = spawn("/opt/mitm/mitmdump", ["-q", "--set", "confdir=/work/mitm", "-s", join(BENCH, "sandbox/proxy/repo_block.py"),
    "-s", join(BENCH, "sandbox/proxy/pkg_block.py"), "--listen-host", "127.0.0.1", "--listen-port", String(opt.port),
    "--set", "block_global=false", "--set", "connection_strategy=lazy", "--set", "stream_large_bodies=2m"],
  { env: { ...process.env, BLOCK_REPOS: c.repo, PKG_CONFIG: join(work, "proxy-config/packages.json"), PROXY_LOGS: join(out, "proxy") },
    stdio: ["ignore", "ignore", "pipe"] });
  let perr = ""; proxy.stderr.on("data", (d) => (perr += d));
  const listening = () => new Promise((res) => { const s = connect(opt.port, "127.0.0.1"); s.on("connect", () => { s.end(); res(true); }); s.on("error", () => res(false)); });
  let up = false;
  for (let i = 0; i < 120 && !(up = await listening()); i++) await new Promise((r) => setTimeout(r, 500));
  if (!up) throw new Error(`the proxy did not start: ${perr.slice(0, 500)}`);

  const settings = join(work, "settings.json");
  writeFileSync(settings, JSON.stringify({ disableClaudeAiConnectors: true,
    hooks: { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: `node ${join(BENCH, "sandbox/answer.mjs")}` }] }] } }));
  const proxyUrl = `http://127.0.0.1:${opt.port}`;
  const ca = "/etc/ssl/certs/ca-certificates.crt";
  const env = { HOME: home, IS_SANDBOX: "1", DISABLE_AUTOUPDATER: "1", NODE_USE_ENV_PROXY: "1",
    ...Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].map((k) => [k, proxyUrl])),
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    ...Object.fromEntries(["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT", "NODE_EXTRA_CA_CERTS"].map((k) => [k, ca])),
    UV_NATIVE_TLS: "1", ...(opt.ob ? { OB_STATE_HOME: join(work, "ob-state") } : {}) };
  const lanes = opt.ob ? (await import(join(PLUGIN, "bin/ob-engine"))).lanesRunning : null;

  // What the agent left running: every process under this session's claude.
  const mine = () => {
    const ps = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [pid, ppid, ...a] = l.split(/\s+/); return { pid: +pid, ppid: +ppid, args: a.join(" ") }; });
    const kids = new Map(); for (const p of ps) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
    const root = ps.find((p) => p.args.includes(`--settings ${settings}`) && /claude/.test(p.args));
    if (!root) return [];
    const all = []; const walk = (pid) => { for (const k of kids.get(pid) ?? []) { all.push(k); walk(k.pid); } }; walk(root.pid);
    return all.filter((p) => !/<defunct>$|^ps -eo/.test(p.args) && !(opt.ob && /plugins\/ouroboros\/bin\/(ob|ob-engine|pixie-env)\b/.test(p.args)));
  };

  const judge = makeJudge({ model: opt["judge-model"] });
  status({ phase: "session" });
  log(`session: ${opt.model}, effort ${opt.effort}`);
  const s = await runSession({
    agent: `build-bench-${c.id}`, spawnHere: repo, task, model: opt.model, effort: opt.effort, authEnv: {},
    streamPath: join(out, "stream.jsonl"), settingsPath: settings, env, strays: mine,
    ...(opt.ob ? { claudeArgs: ["--plugin-dir", PLUGIN], holding: () => lanes(join(work, "ob-state")) } : {}), decide: (last) => judge(task, last),
    limits: { maxReplies: opt["max-replies"], timeoutMin: opt["timeout-min"], strayGraceMin: opt["stray-grace-min"], quietSec: opt["quiet-sec"] }, log,
  });

  const changes = captureChanges(repo, c.base_sha, out);
  writeFileSync(join(out, "last-message.md"), s.lastMessage || "(no text)\n");
  if (opt.ob && existsSync(join(work, "ob-state"))) cpSync(join(work, "ob-state"), join(out, "ob-state"), { recursive: true });
  if (existsSync(join(repo, ".ouroboros"))) cpSync(join(repo, ".ouroboros"), join(out, "ouroboros"), { recursive: true });
  if (existsSync(join(home, ".claude/projects"))) cpSync(join(home, ".claude/projects"), join(out, "transcripts"), { recursive: true });
  const blockedF = join(out, "proxy/blocked.jsonl");
  const blocked = existsSync(blockedF) ? readFileSync(blockedF, "utf8").trim().split("\n").filter(Boolean).length : 0;
  result = { id: c.id, repo: c.repo, issue: c.issue, base_sha: c.base_sha, model: opt.model, effort: opt.effort, where: "hosted envd", ob: !!opt.ob, ...s,
    changes, blocked_requests: blocked, own_packages: { cutoff: packages.cutoff, held_at: pkgNote },
    judge_cost_usd: s.verdicts.reduce((a, v) => a + (v.cost ?? 0), 0) };
  log(`${s.status} after ${s.minutes.toFixed(1)} min, ${s.replies} replies; change ${changes.lines} lines in ${changes.files} files; ${blocked} blocked request(s)`);
} catch (e) {
  result = { id: c.id, repo: c.repo, status: "error", error: String(e.stack ?? e) };
  log(`error: ${e.stack ?? e}`);
} finally {
  proxy?.kill();
}
writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 1) + "\n");
spawnSync("tar", ["-czf", join(work, "out.tgz"), "-C", work, "out"]);
status({ phase: "finished", status: result.status });
process.exit(0);
