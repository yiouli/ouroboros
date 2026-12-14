#!/usr/bin/env node
// The one runner for the evals that run on Pixie's hosted envd service: hello-bench, build-bench and hello-build.
// Nothing an eval runs is on this machine: each case runs in the compose service `ob` (compose.env.yaml) of this
// worktree's environment, or of each environment --envs names, and this machine only starts the cases and copies
// their results out.
//
// It brings each environment up (`pixie-env up`, which rebuilds the ob image from this worktree's code, the evals
// included), runs the eval's hosted/setup.sh there once when it has one, and brings Claude Code to the version this
// machine runs. It then deals the cases out between the environments, starts tests/ouroboros/<eval>/hosted/driver.mjs
// once per case, all at once unless --parallel says otherwise, polls each case's /work/<id>/status.json, and copies
// /work/<id>/out.tgz out as each case finishes (hosted/case.mjs). Results land in ~/.cache/ob-<eval>/runs/<time>/<case id>/, and
// each case is saved to the private results repo as it lands (lib/save-results.mjs).
//
//   node run.mjs <eval> [--case <id>]... [--envs a,b] [--parallel N] [--poll-sec 60] [--out <dir>] [--no-clean]
//                [any other option, passed to every case's driver, such as --model claude-opus-5-5 or --ob]
//
// Needs pixie-env connected to the hosted service and signed in (pixie-env ls exits 0), and the project's
// CLAUDE_CODE_OAUTH_TOKEN secret.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resultsPath, saveResults } from "../lib/save-results.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const [bench, ...argv] = process.argv.slice(2);
const DRIVER = `tests/ouroboros/${bench}/hosted/driver.mjs`, SETUP = `tests/ouroboros/${bench}/hosted/setup.sh`;
if (!bench || !existsSync(join(ROOT, DRIVER))) { console.error(`usage: run.mjs <eval> ...; the eval needs ${DRIVER}`); process.exit(64); }
const opt = { case: [], envs: "", parallel: 0, "poll-sec": 60, out: null, "no-clean": false }, pass = [];
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  const flag = i + 1 >= argv.length || argv[i + 1].startsWith("--");
  if (!(k in opt)) { pass.push(argv[i], ...(flag ? [] : [argv[++i]])); continue; }
  if (typeof opt[k] === "boolean") opt[k] = true;
  else if (Array.isArray(opt[k])) opt[k].push(argv[++i]); else opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i];
}
const cases = JSON.parse(readFileSync(join(ROOT, `tests/ouroboros/${bench}/cases.json`), "utf8"));
const picked = opt.case.length ? opt.case.map((id) => cases.find((c) => c.id === id) ?? (console.error(`no case ${id}`), process.exit(64))) : cases;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = resolve(opt.out ?? join(homedir(), `.cache/ob-${bench}/runs`, stamp));
mkdirSync(outRoot, { recursive: true });
const say = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); writeFileSync(join(outRoot, "runner.log"), line + "\n", { flag: "a" }); };

// The hosted service limits each member's request rate ("busy: too many requests"), which several runners at once
// can reach: such a call waits and is tried again, up to about 10 minutes.
const pe = (...a) => {
  for (let i = 0; ; i++) {
    try { return execFileSync("pixie-env", a, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) {
      if (!/busy|too many requests/i.test(String(e.stderr)) || i >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(60, 5 * 2 ** Math.min(i, 4)) * 1000 * (0.5 + Math.random()));
    }
  }
};
/** A shell command in the ob service, run from /repo; pixie-env redacts its output, so only plain text and hex come back. */
const inOb = (env, script) => pe("exec", env, "ob", "--", "sh", "-c", `cd /repo && ${script}`, bench);

const names = opt.envs ? opt.envs.split(",").map((n) => n.trim()).filter(Boolean) : [null];
const ENVS = names.map((n) => {
  say(`bringing ${n ?? "the environment"} up (rebuilds the ob image from this worktree's code)`);
  const r = spawnSync("pixie-env", ["up", ...(n ? ["--name", n] : []), "--wait", "1800"], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`pixie-env up ${n ?? ""} failed: ${(r.stdout + r.stderr).slice(-500)}`);
  const id = n ? pe("ls").split("\n").map((l) => l.trim().split(/\s+/)[0]).find((e) => e?.startsWith(`${n}-`)) : pe("status").split("\n")[0].trim().split(/\s+/)[0];
  if (!id || !/ob\s+running/.test(pe("status", id))) throw new Error(`${id ?? n}: the ob service is not running`);
  return id;
});
const claude = execFileSync("claude", ["--version"], { encoding: "utf8" }).match(/\d+\.\d+\.\d+/)[0];
for (const env of ENVS) {
  // A clean start: no driver or session left from an earlier launch. --no-clean adds cases beside running ones.
  if (!opt["no-clean"]) inOb(env, "pkill -f 'hosted/drive[r].mjs' ; pkill -f 'claud[e] -p' ; for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f 'claud[e] -p' >/dev/null || break; sleep 1; done; pkill -9 -f 'claud[e] -p' ; true");
  if (existsSync(join(ROOT, SETUP))) {
    // Detached and polled, since a setup can outlast one exec's time limit. A setup that already passed in this
    // container, or is running, is waited for rather than started again.
    const mark = `/work/${bench}-setup`;
    say(`${env}: running ${SETUP}`);
    inOb(env, `mkdir -p /work; if grep -qx 0 ${mark}.exit 2>/dev/null || pgrep -f '^sh ${SETUP}' >/dev/null; then :; else rm -f ${mark}.exit; (nohup sh -c 'sh ${SETUP} > ${mark}.log 2>&1; echo $? > ${mark}.exit' >/dev/null 2>&1 &); fi`);
    for (let waited = 0; ; waited += 15) {
      const exit = inOb(env, `cat ${mark}.exit 2>/dev/null || true`).trim();
      if (exit) { say(`${env}: setup exit ${exit}: ${inOb(env, `tail -3 ${mark}.log`).trim().replace(/\n/g, " | ")}`); if (exit !== "0") throw new Error(`setup failed; see ${mark}.log in the ob service`); break; }
      if (waited > 45 * 60) throw new Error("setup still running after 45 minutes");
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  // The image pins an older Claude Code than the newest models need: the sessions run the version this machine runs.
  say(`${env}: ${inOb(env, `mkdir -p /work && (claude --version | grep -q '^${claude} ' || npm install -g -s @anthropic-ai/claude-code@${claude} >/dev/null 2>&1); claude --version; test -n "$CLAUDE_CODE_OAUTH_TOKEN" && echo token set; nproc; free -g | sed -n 2p`).trim().replace(/\n/g, " | ")}`);
}
picked.forEach((c, i) => { c.env = ENVS[i % ENVS.length]; });
say(`${bench} on ${ENVS.join(", ")}; ${picked.length} case(s), ${opt.parallel || picked.length} at a time${pass.length ? `; drivers get ${pass.join(" ")}` : ""}`);

const launch = (c) => {
  inOb(c.env, `setsid nohup node ${DRIVER} --case ${c.id} ${pass.join(" ")} > /work/${c.id}.log 2>&1 < /dev/null &`);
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
const record = (r) => { summary.push(r); writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n"); };
while (queue.length || running.size) {
  while (queue.length && running.size < width) { const c = queue.shift(); launch(c); running.set(c.id, c); }
  await new Promise((r) => setTimeout(r, opt["poll-sec"] * 1000));
  const statuses = [];
  for (const env of ENVS) {
    const ids = [...running.values()].filter((c) => c.env === env).map((c) => c.id);
    if (!ids.length) continue;
    // A driver that died (out of memory, the container replaced) never writes "finished": it shows as lost.
    try {
      statuses.push(...inOb(env, ids.map((id) => `if grep -q '"finished"' /work/${id}/status.json 2>/dev/null || pgrep -f 'hosted/drive[r].mjs --case ${id}( |$)' >/dev/null; then cat /work/${id}/status.json 2>/dev/null || echo '{"id":"${id}","phase":"starting","minutes":0}'; else echo '{"id":"${id}","phase":"lost","minutes":0}'; fi; echo`).join("; "))
        .split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)));
    } catch (e) { say(`poll of ${env} failed: ${String(e.message).slice(0, 200)}`); }
  }
  say(statuses.map((s) => `${s.id} ${s.phase}${s.status ? `:${s.status}` : ""} ${s.minutes.toFixed(0)}m`).join(" | "));
  for (const s of statuses.filter((x) => x.phase === "lost")) { running.delete(s.id); record({ id: s.id, status: "lost", error: "the driver stopped without finishing" }); say(`${s.id}: lost`); }
  for (const s of statuses.filter((x) => x.phase === "finished")) {
    const c = running.get(s.id); running.delete(s.id);
    try { const r = fetchOut(c); record(r); say(`${c.id}: ${r.status}${r.minutes != null ? ` after ${r.minutes.toFixed(1)} min` : ` ${r.error ?? ""}`.slice(0, 300)}`); saveResults(join(outRoot, c.id), resultsPath(bench, join(outRoot, c.id)), { say: (m) => say(`${c.id}: ${m}`) }); }
    catch (e) { record({ id: c.id, status: "fetch-failed", error: String(e.message) }); say(`${c.id}: results not copied: ${e.message}`); }
  }
}
say(`all done; results in ${outRoot}`);
for (const r of summary) console.log(`  ${String(r.id).padEnd(28)} ${String(r.status).padEnd(12)} ${r.minutes != null ? `${r.minutes.toFixed(1)} min` : r.error ?? ""}`);
