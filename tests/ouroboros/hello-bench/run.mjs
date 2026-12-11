#!/usr/bin/env node
// The hello-bench runner: plain Claude Code with this worktree's ob plugin runs /ob:hello on real open-source repos,
// in this worktree's environment on Pixie's hosted envd service (the compose service `ob`, compose.env.yaml).
//
// It brings the environment up (`pixie-env up`, which also syncs this worktree's current code into it), or each of the
// named environments --envs lists (`pixie-env up --name`), deals the cases out between them in turn, starts one
// in-container driver per case (hosted/driver.mjs), all at once unless --parallel says otherwise, polls their status,
// and copies each case's results out as it finishes. There is no judge: a case is done when /ob:hello's close is its
// last message. Results land in ~/.cache/ob-hello-bench/runs/<time>/<case id>/.
//
//   node run.mjs [--case <id>]... [--envs hb-1,hb-2] [--parallel N] [--model claude-opus-5-5] [--effort medium] [--max-replies 5]
//                [--timeout-min 180] [--quiet-sec 30] [--poll-sec 60] [--out <dir>]
//
// Needs pixie-env connected to the hosted service and signed in (pixie-env ls exits 0), and the project's
// CLAUDE_CODE_OAUTH_TOKEN secret (a `claude setup-token` token): printf %s "$TOKEN" | pixie-env secret set CLAUDE_CODE_OAUTH_TOKEN
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const opt = { case: [], envs: "", "no-clean": false, parallel: 0, model: "claude-opus-5-5", effort: "medium", "max-replies": 5, "timeout-min": 180, "quiet-sec": 30, "poll-sec": 60, out: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  if (!(k in opt)) { console.error(`unknown option ${argv[i]}`); process.exit(64); }
  if (typeof opt[k] === "boolean") opt[k] = true;
  else if (Array.isArray(opt[k])) opt[k].push(argv[++i]); else opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i];
}
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const picked = opt.case.length ? opt.case.map((id) => cases.find((c) => c.id === id) ?? (console.error(`no case ${id}`), process.exit(64))) : cases;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = resolve(opt.out ?? join(homedir(), ".cache/ob-hello-bench/runs", stamp));
mkdirSync(outRoot, { recursive: true });
const say = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); writeFileSync(join(outRoot, "runner.log"), line + "\n", { flag: "a" }); };

const pe = (...a) => execFileSync("pixie-env", a, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
/** A shell command in the ob service; its output is redacted by pixie-env, so only plain text and hex come back. */
const inOb = (env, script) => pe("exec", env, "ob", "--", "sh", "-c", script, "hello-bench-poll");

// Each environment: brought up (or synced, when it is already up), then found by name in `pixie-env ls`.
const names = opt.envs ? opt.envs.split(",").map((n) => n.trim()).filter(Boolean) : [null];
const ENVS = await Promise.all(names.map((n) => new Promise((ok, fail) => {
  say(`bringing ${n ?? "the environment"} up (syncs this worktree's code)`);
  const r = spawnSync("pixie-env", ["up", ...(n ? ["--name", n] : []), "--wait", "1800"], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) return fail(new Error(`pixie-env up ${n ?? ""} failed: ${(r.stdout + r.stderr).slice(-500)}`));
  const id = n ? pe("ls").split("\n").map((l) => l.trim().split(/\s+/)[0]).find((e) => e?.startsWith(`${n}-`)) : pe("status").split("\n")[0].trim().split(/\s+/)[0];
  if (!id) return fail(new Error(`no environment named ${n}`));
  const st = pe("status", id);
  if (!/ob\s+running/.test(st)) return fail(new Error(`${id}: the ob service is not running`));
  inOb(id, "mkdir -p /work && claude --version && test -n \"$CLAUDE_CODE_OAUTH_TOKEN\" && echo token set");
  say(`${id} ready`);
  ok(id);
})));
picked.forEach((c, i) => { c.env = ENVS[i % ENVS.length]; });
// The service's /repo is the image's copy, which doesn't carry this bench: the driver and what it imports go to /bench,
// at the same relative paths, with /bench/plugins pointing at the plugin under test in /repo.
const FILES = ["tests/ouroboros/hello-bench/hosted/driver.mjs", "tests/ouroboros/hello-bench/sandbox/answer.mjs", "tests/ouroboros/hello-bench/cases.json",
  "tests/ouroboros/build-bench/lib/session.mjs", "tests/ouroboros/build-bench/lib/sandbox.mjs", "package.json"];
for (const env of ENVS) {
  // The ob image is node's slim one: no CA certificates, so git and curl can't reach GitHub over HTTPS without them.
  // procps: the driver reads ps to see what a session left running.
  inOb(env, "command -v update-ca-certificates >/dev/null && command -v curl >/dev/null && command -v ps >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl procps >/dev/null)");
  // The image pins an older Claude Code than the model needs: the sessions run the version this machine runs.
  const want = execFileSync("claude", ["--version"], { encoding: "utf8" }).match(/\d+\.\d+\.\d+/)[0];
  inOb(env, `claude --version | grep -q '^${want} ' || npm install -g -s @anthropic-ai/claude-code@${want} >/dev/null 2>&1; claude --version`);
  // A clean start: no driver or session left from an earlier launch. --no-clean adds cases beside running ones.
  if (opt["no-clean"]) inOb(env, "mkdir -p /bench /work && ln -sfn /repo/plugins /bench/plugins");
  else inOb(env, "pkill -f 'hosted/drive[r].mjs' ; pkill -f 'claud[e] -p' ; for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f 'claud[e] -p' >/dev/null || break; sleep 1; done; pkill -9 -f 'claud[e] -p' ; rm -rf /bench /work 2>/dev/null || (sleep 2; rm -rf /bench /work) ; mkdir -p /bench /work && ln -sfn /repo/plugins /bench/plugins");
  for (const f of FILES) {
    const hex = readFileSync(join(ROOT, f)).toString("hex");
    inOb(env, `mkdir -p /bench/$(dirname ${f}) && node -e 'require("fs").writeFileSync(process.argv[1], Buffer.from(process.argv[2], "hex"))' /bench/${f} ${hex}`);
  }
  say(`${env}: bench files uploaded`);
}
say(`environments ${ENVS.join(", ")}; ${picked.length} case(s), ${opt.parallel || picked.length} at a time`);

const launch = (c) => {
  const args = ["--case", c.id, "--model", opt.model, "--effort", opt.effort, "--max-replies", opt["max-replies"], "--timeout-min", opt["timeout-min"], "--quiet-sec", opt["quiet-sec"]].join(" ");
  inOb(c.env, `cd /bench && setsid nohup node tests/ouroboros/hello-bench/hosted/driver.mjs ${args} > /work/${c.id}.log 2>&1 < /dev/null &`);
  say(`${c.id}: started in ${c.env}`);
};

/** Copies /work/<id>/out.tgz out of the service in hex chunks under the exec output cap, checked by its sha256. */
function fetchOut(c) {
  const dir = join(outRoot, c.id);
  mkdirSync(dir, { recursive: true });
  const f = `/work/${c.id}/out.tgz`;
  const [size, sum] = inOb(c.env, `stat -c %s ${f} && sha256sum ${f} | cut -d' ' -f1`).trim().split("\n");
  const CHUNK = 30000, parts = [];
  for (let off = 0; off < +size; off += CHUNK) {
    const hex = inOb(c.env, `tail -c +${off + 1} ${f} | head -c ${CHUNK} | od -An -tx1 -v | tr -d ' \\n'`).trim();
    parts.push(Buffer.from(hex, "hex"));
  }
  const buf = Buffer.concat(parts);
  if (createHash("sha256").update(buf).digest("hex") !== sum) throw new Error(`${c.id}: out.tgz did not copy intact`);
  writeFileSync(join(dir, "out.tgz"), buf);
  execFileSync("tar", ["-xzf", join(dir, "out.tgz"), "-C", dir, "--strip-components", "1"]);
  return JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
}

const queue = [...picked], running = new Map(), summary = [];
const width = opt.parallel || picked.length;
while (queue.length || running.size) {
  while (queue.length && running.size < width) { const c = queue.shift(); launch(c); c.startedAt = Date.now(); running.set(c.id, c); }
  // A driver that died (out of memory, the VM restarted) never writes "finished": give up on it past its limit.
  for (const c of [...running.values()].filter((c) => Date.now() - c.startedAt > (opt["timeout-min"] + 20) * 60000)) {
    running.delete(c.id); summary.push({ id: c.id, repo: c.repo, status: "lost", error: `no finished status after ${opt["timeout-min"] + 20} min` });
    say(`${c.id}: lost`); writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
  }
  await new Promise((r) => setTimeout(r, opt["poll-sec"] * 1000));
  const statuses = [];
  for (const env of ENVS) {
    const ids = [...running.values()].filter((c) => c.env === env).map((c) => c.id);
    if (!ids.length) continue;
    try {
      statuses.push(...inOb(env, `for f in ${ids.map((id) => `/work/${id}/status.json`).join(" ")}; do cat "$f" 2>/dev/null; echo; done`)
        .split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)));
    } catch (e) { say(`poll of ${env} failed: ${String(e.message).slice(0, 200)}`); }
  }
  say(statuses.map((s) => `${s.id} ${s.phase}${s.status ? `:${s.status}` : ""} ${s.minutes.toFixed(0)}m`).join(" | "));
  for (const s of statuses.filter((x) => x.phase === "finished")) {
    const c = running.get(s.id); running.delete(s.id);
    try { const r = fetchOut(c); summary.push(r); say(`${c.id}: ${r.status}${r.minutes != null ? ` after ${r.minutes.toFixed(1)} min, ${r.questions} questions, profile ${r.profile ? "written" : "missing"}` : ` ${r.error ?? ""}`.slice(0, 300)}`); }
    catch (e) { summary.push({ id: c.id, status: "fetch-failed", error: String(e.message) }); say(`${c.id}: results not copied: ${e.message}`); }
    writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
  }
}
say(`all done; results in ${outRoot}`);
for (const r of summary) console.log(`  ${String(r.id).padEnd(26)} ${String(r.status).padEnd(12)} ${r.minutes != null ? `${r.minutes.toFixed(1)} min, ${r.questions} questions, profile ${r.profile ? "yes" : "no"}` : r.error ?? ""}`);
