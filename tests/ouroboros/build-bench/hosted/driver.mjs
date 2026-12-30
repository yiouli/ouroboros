#!/usr/bin/env node
// One build-bench case, run inside the hosted environment's `ob` service (compose.env.yaml), where /repo is this
// worktree and Claude Code signs in with the CLAUDE_CODE_OAUTH_TOKEN secret. hosted/run.mjs starts it detached, one
// per case, after hosted/setup.sh, and polls /work/<id>/status.json. It:
//   1. checks the repo out at the case's base in /work/<id>/repo (no reflog, no later history), with an origin of the
//      case's own (lib/origin.mjs) and a stand-in gh, so a session can push and open a pull request;
//   2. starts this case's own mitmproxy on its own port (18000 plus the case's place in cases.json) with
//      sandbox/proxy's addons (the case's repo refused, its own packages held at the base), points the session at
//      it through the proxy variables, and starts it again whenever it dies: a session may kill it while it cleans up;
//   3. installs the mode's toolkit, if it has one (modes.json), through that proxy into the case's own HOME;
//   4. runs headless Claude Code on the mode's steps, the first holding the issue text, its own HOME, every question
//      answered "your recommendation", or by the case's requester when it has one (lib/requester.mjs); when it stops, the Sonnet judge says done (next step, or the end), blocked or
//      asking (reply and go on);
//   5. packs the change (every branch and worktree, lib/capture.mjs), last message, stream, transcripts and proxy logs into /work/<id>/out.tgz.
// A mode's "profile" says what the case's ob setup (lib/profile.mjs) is to it. "use": the saved setup is committed on
// the base before the session starts, and the change is measured from there. "make": the session is /ob:hello, its
// change is the setup, and a clean checkout then proves it (--prove yes: the saved setup is proven again, with no
// session; --gap yes: the session is /ob:hello gap on top of the saved setup, with the case's words in gaps.json, and
// the setup is saved whole again). Either way the session can launch the project's own environments, through the broker
// the runner starts on its machine (hosted/beside.mjs).
// Unlike the local Docker box, nothing but the proxy variables keeps the session off the open network.
// The session's limits are the case's PR-count band's (lib/limits.mjs), unless --max-replies or --timeout-min says otherwise.
//   node driver.mjs --case <id> [--mode plain|ob|gstack|...] [--model M] [--effort E] [--judge-model M] [--max-replies N] [--timeout-min N] ...
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSession } from "../lib/session.mjs";
import { makeJudge } from "../lib/judge.mjs";
import { makeRequester, serveRequester } from "../lib/requester.mjs";
import { baseTime, ownCommits, packagesAt } from "../lib/packages.mjs";
import { captureChanges } from "../lib/capture.mjs";
import { serveOrigin, standInGh } from "../lib/origin.mjs";
import { applyPatch, applyProfile, profileDir, prove } from "../lib/profile.mjs";
import { limitsFor } from "../lib/limits.mjs";
import { copyState, hostedCase } from "../../hosted/case.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH = join(HERE, "..");
const opt = { case: null, model: "claude-opus-5-6", effort: "medium", "judge-model": "claude-sonnet-5-5",
  "max-replies": null, "timeout-min": null, "stray-grace-min": 10, "quiet-sec": 20, depth: 200, mode: "plain", prove: false, gap: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) { const k = argv[i].replace(/^--/, ""); opt[k] = typeof opt[k] === "number" || k === "max-replies" || k === "timeout-min" ? Number(argv[++i]) : argv[++i]; }
// The way the session builds: its steps, and the toolkit it installs and loads (modes.json).
const mode = JSON.parse(readFileSync(join(BENCH, "modes.json"), "utf8"))[opt.mode];
if (!mode) { console.error(`no mode ${opt.mode} in modes.json`); process.exit(64); }
// The ob mode: this worktree's ob plugin, whose own state and lanes the run follows.
const isOb = (mode.plugin_dirs ?? []).includes("{ob_plugin}");
const cases = JSON.parse(readFileSync(join(BENCH, "cases.json"), "utf8"));
const c = cases.find((x) => x.id === opt.case);
if (!c) { console.error(`no case ${opt.case}`); process.exit(64); }
// Pixie's hosted service, whose address /ob:hello compares with the one this box is set up with.
const PIXIE = "https://envd-staging.gopixie.ai";
const LOCAL = "localhost,127.0.0.1,::1,.localhost";
const port = 18000 + cases.indexOf(c);
const lim = limitsFor(c, opt);

const { work, out, status, log, finish } = hostedCase(c.id, ["repo", "home", "out/proxy", "proxy-config"]);
const repo = join(work, "repo"), home = join(work, "home");
// The session loads ob from a copy, as from an installed plugin: this repository, which holds the cases' references,
// is not where it looks things up.
const PLUGIN = join(work, "plugins/ouroboros");
if (isOb) cpSync(join(BENCH, "../../../plugins/ouroboros"), PLUGIN, { recursive: true });
const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 << 20 });

status({ phase: "checkout" });
const making = mode.profile === "make";
// What this environment holds for Ouroboros's own work is not the session's to see.
for (const k of Object.keys(process.env)) if (/^(GH_|OB_)/.test(k)) delete process.env[k];
// Setting a project up never sees the issue.
const issue = making ? "" : readFileSync(join(BENCH, "tasks", `${c.id}.md`), "utf8");
if (!making) writeFileSync(join(work, "issue.md"), issue);
const vars = { issue, issue_file: join(work, "issue.md"), home, work, ob_plugin: PLUGIN };
const fill = (t) => t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
if (mode.toolkit?.repo) vars.toolkit = fill(mode.toolkit.into ?? "{work}/toolkit");
const gap = opt.gap ? JSON.parse(readFileSync(join(BENCH, "gaps.json"), "utf8"))[c.id] : null;
const [task, ...next] = gap ? [`/ob:hello gap ${gap}`] : mode.steps.map(fill);
writeFileSync(join(out, "task.md"), [task, ...next].join("\n\n---\n\n"));

/** What /ob:hello wrote, as setup.patch, and whether it holds on a clean checkout of the base with nothing else on it. */
async function proveSetup(env) {
  // A gap's is the branch it pushed, as its other worktrees may hold older copies of the same files; everything past the
  // base when it pushed none. A first setup is its pull request's branch, which the session leaves checked out; the
  // working files when it committed none.
  const origin = join(work, "origin.git");
  if (gap) captureChanges(repo, c.base_sha, out, { origin });
  const pushed = gap ? git("-C", origin, "for-each-ref", "--format=%(objectname)", "refs/heads/verify-setup").trim().split("\n") : [];
  const committed = !gap ? git("-C", repo, "diff", "--binary", c.base_sha, "HEAD") : pushed.length === 1 && pushed[0] ? git("-C", origin, "diff", "--binary", c.base_sha, pushed[0]) : "";
  const patch = join(out, "setup.patch");
  writeFileSync(patch, opt.prove ? readFileSync(join(profileDir(c.id), "setup.patch"), "utf8") : committed || readFileSync(join(out, "changes.patch"), "utf8"));
  if (!/^\+\+\+ b\/\.ouroboros\/profile\.yaml$/m.test(readFileSync(patch, "utf8"))) return { proven: false, why: "/ob:hello wrote no profile", units: {} };
  const full = { ...process.env, ...env };
  // The session's own environments go first: a case may have two at once.
  for (const line of spawnSync("pixie-env", ["ls"], { env: full, encoding: "utf8" }).stdout.split("\n")) if (/^[a-z]\S*-[0-9a-f]{4}\s/.test(line)) spawnSync("pixie-env", ["down", line.split(/\s/)[0], "--wait", "300"], { env: full });
  const clean = join(work, "proof/repo");
  mkdirSync(join(work, "proof"), { recursive: true });
  git("clone", "-q", "--no-tags", "--single-branch", "-b", "main", origin, clean);
  git("-C", clean, "checkout", "-q", "-B", "main", c.base_sha);
  git("-C", clean, "remote", "set-url", "origin", `https://github.com/${c.repo}.git`);
  git("-C", clean, "config", "user.name", "Eval Agent");
  git("-C", clean, "config", "user.email", "eval-agent@example.invalid");
  let files;
  try { files = applyPatch(patch, clean); } catch (e) { return { proven: false, why: `the saved files do not apply to the base: ${String(e.stderr || e.message).slice(0, 300)}`, units: {} }; }
  return { ...(await prove({ checkout: clean, env: full, log })), files };
}

let proxy = null, over = false, result, peak = null;
try {
  git("init", "-q", "-b", "main", repo);
  // GitHub sometimes answers a fetch with a 5xx: tried up to three times, a minute apart.
  for (let i = 1; ; i++) {
    try { git("-C", repo, "fetch", "-q", `--depth=${opt.depth}`, `https://github.com/${c.repo}.git`, c.base_sha); break; }
    catch (e) { if (i >= 3 || !/error: 5\d\d/.test(String(e.stderr))) throw e; log(`fetch failed, trying again: ${String(e.stderr).trim().slice(0, 200)}`); spawnSync("sleep", ["60"]); }
  }
  git("-C", repo, "checkout", "-q", "-B", "main", c.base_sha);
  git("-C", repo, "reflog", "expire", "--expire=now", "--all");
  if (git("-C", repo, "rev-parse", "HEAD").trim() !== c.base_sha) throw new Error("checkout is not at the base");
  git("-C", repo, "config", "user.name", "Eval Agent");
  git("-C", repo, "config", "user.email", "eval-agent@example.invalid");
  log(`checkout ${c.repo} at ${c.base_sha.slice(0, 10)}`);
  const setupFiles = mode.profile === "use" || gap ? applyProfile(c.id, repo) : [];
  // Where the session starts: the base, with the case's ob setup on it in a mode that uses one.
  const start = git("-C", repo, "rev-parse", "HEAD").trim();
  const origin = join(work, "origin.git");
  const originPort = await serveOrigin({ checkout: repo, bare: origin, repo: c.repo });
  standInGh({ bin: join(work, "bin"), state: join(out, "gh"), repo: c.repo });

  const packages = { ...(await packagesAt(c, baseTime(repo, c.base_sha))), own_commits: ownCommits(repo, c.base_sha) };
  const pkgNote = [...Object.entries(packages.npm).map(([n, r]) => `npm ${n} <= ${r.latest}`), ...Object.entries(packages.pypi).map(([n, r]) => `pypi ${n} <= ${r.latest}`)];
  log(`own packages held at the base (${packages.cutoff}): ${pkgNote.length ? pkgNote.slice(0, 6).join(", ") + (pkgNote.length > 6 ? `, and ${pkgNote.length - 6} more` : "") : "none published"}`);
  writeFileSync(join(work, "proxy-config/packages.json"), JSON.stringify(packages));

  // This case's proxy: the same addons as the local box's, configured by environment.
  let perr = "";
  const startProxy = () => {
    proxy = spawn("/opt/mitm/mitmdump", ["-q", "--set", "confdir=/work/mitm", "-s", join(BENCH, "sandbox/proxy/repo_block.py"),
    "-s", join(BENCH, "sandbox/proxy/pkg_block.py"), "--listen-host", "127.0.0.1", "--listen-port", String(port),
    "--set", "block_global=false", "--set", "connection_strategy=lazy", "--set", "stream_large_bodies=2m"],
  { env: { ...process.env, BLOCK_REPOS: c.repo, PKG_CONFIG: join(work, "proxy-config/packages.json"), PROXY_LOGS: join(out, "proxy"), ORIGIN_PORT: String(originPort) },
      stdio: ["ignore", "ignore", "pipe"] });
    proxy.stderr.on("data", (d) => (perr += d));
    proxy.on("exit", (code, signal) => { if (!over) { log(`the proxy stopped (${signal ?? code}), starting it again`); setTimeout(() => { if (!over) startProxy(); }, 500); } });
  };
  startProxy();
  const listening = () => new Promise((res) => { const s = connect(port, "127.0.0.1"); s.on("connect", () => { s.end(); res(true); }); s.on("error", () => res(false)); });
  let up = false;
  for (let i = 0; i < 120 && !(up = await listening()); i++) await new Promise((r) => setTimeout(r, 500));
  if (!up) throw new Error(`the proxy did not start: ${perr.slice(0, 500)}`);

  // A vague case's questions are answered with what the project really decided (lib/requester.mjs).
  const points = join(BENCH, "verify", c.id, "answers.md");
  const requester = !making && existsSync(points) ? makeRequester({ model: opt["judge-model"], task: issue, points: readFileSync(points, "utf8"), logFile: join(out, "answers.jsonl") }) : null;
  const hook = making ? "sandbox/hello-answer.mjs" : requester ? `sandbox/answer.mjs ${await serveRequester(requester)}` : "sandbox/answer.mjs";
  const settings = join(work, "settings.json");
  writeFileSync(settings, JSON.stringify({ disableClaudeAiConnectors: true,
    hooks: { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: `node ${join(BENCH, hook)}` }] }] } }));
  const proxyUrl = `http://127.0.0.1:${port}`;
  const ca = "/etc/ssl/certs/ca-certificates.crt";
  const env = { HOME: home, IS_SANDBOX: "1", DISABLE_AUTOUPDATER: "1", NODE_USE_ENV_PROXY: "1",
    ...Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].map((k) => [k, proxyUrl])),
    NO_PROXY: LOCAL, no_proxy: LOCAL,
    ...Object.fromEntries(["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT", "NODE_EXTRA_CA_CERTS"].map((k) => [k, ca])),
    UV_NATIVE_TLS: "1", ...(isOb ? { OB_STATE_HOME: join(work, "ob-state") } : {}),
    // A Playwright MCP browser, such as ob's test browser, goes through this case's proxy by name, not by guessing,
    // and reaches the case's own local apps directly, as NO_PROXY says.
    PLAYWRIGHT_MCP_PROXY_SERVER: proxyUrl, PLAYWRIGHT_MCP_PROXY_BYPASS: "localhost,127.0.0.1,::1,*.localhost",
    ...(making ? { HELLO_ANSWERS: join(out, "answers.jsonl") } : {}),
    ...Object.fromEntries(Object.entries(mode.env ?? {}).map(([k, v]) => [k, fill(v)])),
    PATH: [join(work, "bin"), ...(mode.path ?? []).map(fill), ...(mode.profile ? [join(home, ".local/bin")] : []), process.env.PATH].join(":") };
  if (mode.profile) {
    // The box looks as a machine does once its engineer has signed in to Pixie: pixie-env and envd installed, envd's
    // service in place, connected to the service. The runner's broker answers on envd's socket.
    const state = join(home, ".pixie-env"), bin = join(home, ".local/bin");
    env.OB_PIXIE_ENV_ADDRESS = PIXIE;
    for (const d of [state, bin, join(home, ".config/systemd/user")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(state, "cli.token"), "the-bench-broker-needs-none\n");
    for (const p of ["pixie-env", "envd"]) symlinkSync(join(PLUGIN, "bin", p), join(bin, p));
    writeFileSync(join(home, ".config/systemd/user/pixie-envd.service"), `[Service]\nExecStart=${join(PLUGIN, "bin/envd")}\n`);
    execFileSync("pixie-env", ["connect", PIXIE], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
    status({ phase: "broker" });
    for (let i = 0; spawnSync("pixie-env", ["ls"], { env: { ...process.env, ...env }, stdio: "ignore" }).status !== 0; i++) {
      if (i >= 60) throw new Error("the runner's broker did not answer in 5 minutes");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  const lanes = isOb ? (await import(join(PLUGIN, "bin/ob-engine"))).lanesRunning : null;

  // A browser in the case trusts the proxy's CA: Chrome reads its own certificate store in HOME, not the system's.
  const nss = `sql:${join(home, ".pki/nssdb")}`;
  mkdirSync(join(home, ".pki/nssdb"), { recursive: true });
  execFileSync("certutil", ["-d", nss, "-N", "--empty-password"]);
  execFileSync("certutil", ["-d", nss, "-A", "-t", "C,,", "-n", "build-bench proxy", "-i", "/work/mitm/mitmproxy-ca-cert.pem"]);
  // ob's test browser starts from the test user's saved sign-in; a case's apps run locally and need none, so it
  // starts signed out.
  if (isOb) {
    mkdirSync(join(work, "ob-state/browser/test"), { recursive: true });
    writeFileSync(join(work, "ob-state/browser/test", `${basename(repo)}.json`), JSON.stringify({ cookies: [], origins: [] }));
  }

  // The toolkit, at its pinned commit, and its own install steps, through this case's proxy into the case's HOME.
  if (vars.toolkit) {
    git("init", "-q", vars.toolkit);
    git("-C", vars.toolkit, "fetch", "-q", "--depth=1", `https://github.com/${mode.toolkit.repo}.git`, mode.toolkit.commit);
    git("-C", vars.toolkit, "checkout", "-q", "FETCH_HEAD");
  }
  for (const step of mode.install ?? []) {
    status({ phase: "install" });
    log(`install: ${fill(step)}`);
    const r = spawnSync("bash", ["-c", fill(step)], { cwd: work, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30 * 60000, maxBuffer: 64 << 20 });
    writeFileSync(join(out, "install.log"), `$ ${fill(step)}\n${r.stdout}${r.stderr}\n`, { flag: "a" });
    if (r.status !== 0) throw new Error(`install step failed (${r.status ?? r.signal}): ${fill(step)}: ${(r.stderr || r.stdout).slice(-500)}`);
  }

  // What the agent left running: every process under this session's claude.
  const mine = () => {
    const ps = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [pid, ppid, ...a] = l.split(/\s+/); return { pid: +pid, ppid: +ppid, args: a.join(" ") }; });
    const kids = new Map(); for (const p of ps) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
    const root = ps.find((p) => p.args.includes(`--settings ${settings}`) && /claude/.test(p.args));
    if (!root) return [];
    const all = []; const walk = (pid) => { for (const k of kids.get(pid) ?? []) { all.push(k); walk(k.pid); } }; walk(root.pid);
    return all.filter((p) => !/<defunct>$|^ps -eo/.test(p.args) && !(isOb && /plugins\/ouroboros\/bin\/(ob|ob-engine|pixie-env)\b/.test(p.args)));
  };

  // The case's peak use of its environment, to size the next runs from: 1-minute load average and memory in use.
  const meminfo = () => Object.fromEntries(readFileSync("/proc/meminfo", "utf8").split("\n").map((l) => l.split(/:\s+/)).filter(([, v]) => v).map(([k, v]) => [k, parseInt(v) / 2 ** 20]));
  peak = { cpus: availableParallelism(), mem_total_gb: +meminfo().MemTotal.toFixed(1), load1: 0, mem_used_gb: 0 };
  const sample = () => { const m = meminfo(); peak.load1 = Math.max(peak.load1, +readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
    peak.mem_used_gb = Math.max(peak.mem_used_gb, +(m.MemTotal - m.MemAvailable).toFixed(1)); };
  const sampler = setInterval(sample, 10_000); sampler.unref();
  const judge = makeJudge({ model: opt["judge-model"] });
  status({ phase: "session" });
  log(`session: mode ${opt.mode}, ${opt.model}, effort ${opt.effort}; band ${c.band}: ${lim.timeoutMin} min, ${lim.maxReplies} replies`);
  const s = opt.prove ? { status: "proved", minutes: 0, replies: 0, verdicts: [] } : await runSession({
    agent: `build-bench-${c.id}`, spawnHere: repo, task, next, model: opt.model, effort: opt.effort, authEnv: {},
    streamPath: join(out, "stream.jsonl"), settingsPath: settings, env, strays: mine,
    claudeArgs: [...(mode.plugin_dirs ?? []).flatMap((d) => ["--plugin-dir", fill(d)]),
      // A headless session has the menu tool only with this; the answers come from the hook above.
      ...(making || requester ? ["--permission-prompt-tool", "stdio"] : [])],
    ...(isOb ? { holding: () => lanes(join(work, "ob-state")) } : {}),
    // /ob:hello commits the profile only at its close, and closes with "Try it out"; anything before is a question the
    // preset answers did not reach. A reply after the close would start other work on top of the setup.
    // A gap ends with its pull request.
    decide: gap ? async (last) => (/\/pull\/\d+/.test(last ?? "") ? { verdict: "done", reason: "the gap's pull request is open" } : { verdict: "asking", reason: "stopped before the pull request" })
      : making ? async (last) => (spawnSync("git", ["-C", repo, "cat-file", "-e", "HEAD:.ouroboros/profile.yaml"]).status === 0 || /\bTry it out\b/.test(last ?? "")
      ? { verdict: "done", reason: "/ob:hello has closed" } : { verdict: "asking", reason: "stopped before the close" })
      : async (last) => {
        const v = await judge(task, last);
        return requester && v.verdict === "asking" ? { ...v, reply: await requester(last) } : v;
      },
    limits: { maxReplies: lim.maxReplies, timeoutMin: lim.timeoutMin, strayGraceMin: opt["stray-grace-min"], quietSec: opt["quiet-sec"] }, log,
  });
  clearInterval(sampler); sample();

  const changes = captureChanges(repo, start, out, { origin, leaveOut: setupFiles });
  let setup = null;
  if (making) {
    status({ phase: "proof" });
    setup = await proveSetup(env);
    log(`setup ${setup.proven ? "proven" : `not proven: ${setup.why ?? Object.entries(setup.units).filter(([, u]) => !u.proven).map(([n, u]) => `${n}: ${u.why}`).join("; ")}`}`);
  }
  writeFileSync(join(out, "last-message.md"), s.lastMessage || "(no text)\n");
  if (isOb && existsSync(join(work, "ob-state"))) copyState(join(work, "ob-state"), join(out, "ob-state"));
  if (existsSync(join(repo, ".ouroboros"))) cpSync(join(repo, ".ouroboros"), join(out, "ouroboros"), { recursive: true });
  if (existsSync(join(home, ".claude/projects"))) cpSync(join(home, ".claude/projects"), join(out, "transcripts"), { recursive: true });
  const blockedF = join(out, "proxy/blocked.jsonl");
  const blocked = existsSync(blockedF) ? readFileSync(blockedF, "utf8").trim().split("\n").filter(Boolean).length : 0;
  result = { id: c.id, repo: c.repo, issue: c.issue, base_sha: c.base_sha, model: opt.model, effort: opt.effort, where: "hosted envd", plugin: git("-C", "/repo", "rev-parse", "HEAD").trim(), mode: opt.mode, ob: isOb,
    toolkit: mode.toolkit ?? null, ...s,
    changes, ...(setup ? { setup } : {}), ...(gap ? { gap } : {}), blocked_requests: blocked, peak, own_packages: { cutoff: packages.cutoff, held_at: pkgNote },
    judge_cost_usd: s.verdicts.reduce((a, v) => a + (v.cost ?? 0), 0) };
  log(`${s.status} after ${s.minutes.toFixed(1)} min, ${s.replies} replies; change ${changes.lines} lines in ${changes.files} files; ${blocked} blocked request(s)`);
} catch (e) {
  result = { id: c.id, repo: c.repo, status: "error", error: String(e.stack ?? e), peak };
  log(`error: ${e.stack ?? e}`);
} finally {
  over = true;
  proxy?.kill();
}
finish(result);
process.exit(0);
