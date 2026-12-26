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
// --env-per-case gives each case an environment of its own, named <prefix><n> after --envs' first name, brought up
// when the case starts and taken down once its results are copied out; --parallel caps how many are up at once. At the
// hosted plan's limit of environments at once, cases wait for one, so several runners can share the plan.
// --cpus, --memory-gb and --disk-gb size the environments this run brings up, and only those: the runner brings them
// up from a copy of this worktree (~/.cache/ob-<eval>/sized/<time>-<pid>) whose compose.env.yaml claims that size,
// removed at the end.
// --driver starts another driver than the eval's hosted/driver.mjs, named from the repo root. --send names a folder on this
// machine holding <case id>.tgz for each case: it is unpacked in /work/send/<case id>/ before the case starts, and the
// driver runs from there, so a driver and its files need not be in the image. --on names one environment already up.
// --services ob starts only the services the eval uses, such as ob, and what they depend on.
//
//   node run.mjs <eval> [--case <id>]... [--envs a,b] [--services ob] [--parallel N] [--env-per-case] [--cpus N] [--memory-gb N]
//                [--disk-gb N] [--attach <case>@<env>]... [--poll-sec 60] [--out <dir>] [--no-clean]
//                [--driver <path>] [--send <dir>] [--on <environment id>]
//                [any other option, passed to every case's driver, such as --model claude-opus-5-6 or --mode ob]
//
// Needs pixie-env connected to the hosted service and signed in (pixie-env ls exits 0), and the project's
// CLAUDE_CODE_OAUTH_TOKEN secret.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resultsPath, saveResults } from "../lib/save-results.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const [bench, ...argv] = process.argv.slice(2);
const opt = { case: [], attach: [], envs: "", services: "", parallel: 0, "env-per-case": false, cpus: 0, "memory-gb": 0, "disk-gb": 0, "poll-sec": 60, out: null, "no-clean": false, driver: `tests/ouroboros/${bench}/hosted/driver.mjs`, send: "", on: "" }, pass = [];
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  const flag = i + 1 >= argv.length || argv[i + 1].startsWith("--");
  if (!(k in opt)) { pass.push(argv[i], ...(flag ? [] : [argv[++i]])); continue; }
  if (typeof opt[k] === "boolean") opt[k] = true;
  else if (Array.isArray(opt[k])) opt[k].push(argv[++i]); else opt[k] = typeof opt[k] === "number" ? Number(argv[++i]) : argv[++i];
}
const DRIVER = opt.driver, SETUP = `tests/ouroboros/${bench}/hosted/setup.sh`;
if (!bench || !existsSync(join(ROOT, DRIVER))) { console.error(`usage: run.mjs <eval> ...; the eval needs ${DRIVER}`); process.exit(64); }
// The driver's process, as pgrep and pkill match it, without matching their own command line.
const DRIVER_RE = DRIVER.split("/").slice(-2).join("/").replace(/r\.mjs$/, "[r].mjs");
const cases = JSON.parse(readFileSync(join(ROOT, `tests/ouroboros/${bench}/cases.json`), "utf8"));
const find = (id) => cases.find((c) => c.id === id) ?? (console.error(`no case ${id}`), process.exit(64));
// --attach <case>@<env>: a case an earlier runner started there, which this one polls, copies out and, with
// --env-per-case, takes down, as its own.
const attached = opt.attach.map((a) => { const [id, env] = a.split("@"); return { ...find(id), env }; });
const picked = (opt.case.length ? opt.case.map(find) : cases).filter((c) => !attached.some((a) => a.id === c.id));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = resolve(opt.out ?? join(homedir(), `.cache/ob-${bench}/runs`, stamp));
mkdirSync(outRoot, { recursive: true });
const say = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); writeFileSync(join(outRoot, "runner.log"), line + "\n", { flag: "a" }); };

/** The worktree environments come up from: this one, or a sized copy of it, uncommitted edits included. */
function sizedRoot() {
  if (opt.on || !opt.cpus && !opt["memory-gb"] && !opt["disk-gb"]) return ROOT;
  const dir = join(homedir(), `.cache/ob-${bench}/sized`, `${stamp}-${process.pid}`);
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", maxBuffer: 512 << 20 });
  git(ROOT, "worktree", "add", "-q", "--detach", dir, "HEAD");
  const diff = git(ROOT, "diff", "HEAD", "--binary");
  if (diff.trim()) execFileSync("git", ["-C", dir, "apply", "--whitespace=nowarn"], { input: diff });
  for (const f of git(ROOT, "ls-files", "-o", "--exclude-standard").split("\n").filter(Boolean)) cpSync(join(ROOT, f), join(dir, f));
  const spec = join(dir, "compose.env.yaml"), text = readFileSync(spec, "utf8");
  const re = /(runtime:\s*\{[^}]*resources:\s*)\{([^}]*)\}/;
  const m = text.match(re);
  if (!m) throw new Error("compose.env.yaml has no x-env.runtime.resources to size");
  const size = Object.fromEntries(m[2].split(",").map((kv) => kv.split(":").map((s) => s.trim())).filter(([k]) => k));
  for (const [k, o] of [["cpus", "cpus"], ["memory_gb", "memory-gb"], ["disk_gb", "disk-gb"]]) if (opt[o]) size[k] = String(opt[o]);
  writeFileSync(spec, text.replace(re, `$1{ ${Object.entries(size).map(([k, v]) => `${k}: ${v}`).join(", ")} }`));
  say(`environments come up from ${dir}, sized ${Object.entries(size).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return dir;
}
const ENV_ROOT = sizedRoot();

// The hosted service limits each member's request rate ("busy: too many requests"), which several runners at once
// can reach: such a call waits and is tried again, up to about 10 minutes.
const busy = (e) => /busy|too many requests/i.test(String(e.stderr));
const backoff = (i) => Math.min(60, 5 * 2 ** Math.min(i, 4)) * 1000 * (0.5 + Math.random());
const pe = (...a) => {
  for (let i = 0; ; i++) {
    try { return execFileSync("pixie-env", a, { cwd: ENV_ROOT, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) {
      if (!busy(e) || i >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoff(i));
    }
  }
};
const run = promisify(execFile);
const peAsync = async (...a) => {
  for (let i = 0; ; i++) {
    try { return (await run("pixie-env", a, { cwd: ENV_ROOT, encoding: "utf8", maxBuffer: 64 << 20 })).stdout; } catch (e) {
      if (!busy(e) || i >= 20) throw e;
      await new Promise((r) => setTimeout(r, backoff(i)));
    }
  }
};
/** A shell command in the ob service, run from /repo; pixie-env redacts its output, so only plain text and hex come back. */
const inOb = (env, script) => pe("exec", env, "ob", "--", "sh", "-c", `cd /repo && ${script}`, bench);

const claude = execFileSync("claude", ["--version"], { encoding: "utf8" }).match(/\d+\.\d+\.\d+/)[0];
/** Brings one environment up and readies it: a clean ob service, the eval's setup, this machine's Claude Code. Resolves with its id. */
async function prepare(n) {
  let id = opt.on;
  if (!id) {
    say(`bringing ${n ?? "the environment"} up (rebuilds the ob image from this worktree's code)`);
    await peAsync("up", ...(n ? ["--name", n] : []), ...(opt.services ? ["--services", opt.services] : []), "--wait", "1800")
      .catch((e) => { throw new Error(`pixie-env up ${n ?? ""} failed: ${(`${e.stdout ?? ""}${e.stderr ?? ""}` || e.message).slice(-500)}`); });
    id = n ? (await peAsync("ls")).split("\n").map((l) => l.trim().split(/\s+/)[0]).find((e) => e?.startsWith(`${n}-`)) : (await peAsync("status")).split("\n")[0].trim().split(/\s+/)[0];
  }
  if (!id || !/ob\s+running/.test(await peAsync("status", id))) throw new Error(`${id ?? n}: the ob service is not running`);
  const sh = (script) => peAsync("exec", id, "ob", "--", "sh", "-c", `cd /repo && ${script}`, bench);
  // A clean start: no driver or session left from an earlier launch. --no-clean adds cases beside running ones.
  if (!opt["no-clean"]) await sh(`pkill -f '${DRIVER_RE}' ; pkill -f 'claud[e] -p' ; for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f 'claud[e] -p' >/dev/null || break; sleep 1; done; pkill -9 -f 'claud[e] -p' ; true`);
  if (existsSync(join(ROOT, SETUP))) {
    // Detached and polled, since a setup can outlast one exec's time limit. A setup that already passed in this
    // container, or is running, is waited for rather than started again.
    const mark = `/work/${bench}-setup`;
    say(`${id}: running ${SETUP}`);
    await sh(`mkdir -p /work; if grep -qx 0 ${mark}.exit 2>/dev/null || pgrep -f '^sh ${SETUP}' >/dev/null; then :; else rm -f ${mark}.exit; (nohup sh -c 'sh ${SETUP} > ${mark}.log 2>&1; echo $? > ${mark}.exit' >/dev/null 2>&1 &); fi`);
    for (let waited = 0; ; waited += 15) {
      const exit = (await sh(`cat ${mark}.exit 2>/dev/null || true`)).trim();
      if (exit) { say(`${id}: setup exit ${exit}: ${(await sh(`tail -3 ${mark}.log`)).trim().replace(/\n/g, " | ")}`); if (exit !== "0") throw new Error(`setup failed; see ${mark}.log in the ob service`); break; }
      if (waited > 45 * 60) throw new Error("setup still running after 45 minutes");
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  // The image pins an older Claude Code than the newest models need: the sessions run the version this machine runs.
  say(`${id}: ${(await sh(`mkdir -p /work && (claude --version | grep -q '^${claude} ' || npm install -g -s @anthropic-ai/claude-code@${claude} >/dev/null 2>&1); claude --version; test -n "$CLAUDE_CODE_OAUTH_TOKEN" && echo token set; nproc; free -g | sed -n 2p`)).trim().replace(/\n/g, " | ")}`);
  return id;
}

const names = opt.envs ? opt.envs.split(",").map((n) => n.trim()).filter(Boolean) : [null];
if (opt["env-per-case"] && !names[0]) { console.error("--env-per-case names its environments after --envs: give one, such as --envs bbob"); process.exit(64); }
const ENVS = opt["env-per-case"] ? [] : await Promise.all(names.map(prepare));
const width = opt.parallel || picked.length + attached.length;
say(`${bench} on ${opt["env-per-case"] ? `an environment per case (${names[0]}1, ${names[0]}2, ...)` : ENVS.join(", ")}; ${picked.length} case(s)${attached.length ? ` and ${attached.length} attached` : ""}, ${width} at a time${pass.length ? `; drivers get ${pass.join(" ")}` : ""}`);

/** Copies <send>/<case id>.tgz into the service in chunks one message to the service holds, and unpacks it. */
function sendIn(c) {
  const to = `/work/send/${c.id}`, tgz = readFileSync(join(opt.send, `${c.id}.tgz`)), CHUNK = 36000;
  inOb(c.env, `rm -rf ${to} ${to}.tgz.part && mkdir -p ${to}`);
  for (let off = 0; off < tgz.length; off += CHUNK) inOb(c.env, `echo ${tgz.subarray(off, off + CHUNK).toString("base64")} | base64 -d >> ${to}.tgz.part`);
  inOb(c.env, `echo '${createHash("sha256").update(tgz).digest("hex")}  ${to}.tgz.part' | sha256sum -c - && tar -xzf ${to}.tgz.part -C ${to} && rm ${to}.tgz.part`);
}

const launch = (c) => {
  if (opt.send) sendIn(c);
  inOb(c.env, `${opt.send ? `cd /work/send/${c.id} && ` : ""}setsid nohup node ${DRIVER} --case ${c.id} ${pass.join(" ")} > /work/${c.id}.log 2>&1 < /dev/null &`);
  say(`${c.id}: started in ${c.env}`);
};
/** Takes down a case's own environment; one left up is named, never fatal. */
const downs = [];
const takeDown = (c) => {
  if (opt["env-per-case"] && c?.env) downs.push(peAsync("down", c.env).then(() => say(`${c.id}: ${c.env} taken down`), (e) => say(`${c.id}: ${c.env} not taken down: ${String(e.stderr || e.message).trim().slice(0, 200)}`)));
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

const queue = [...picked], running = new Map(attached.map((c) => [c.id, c])), starting = new Set(), summary = [];
let made = 0, holdUntil = 0, probing = false;
// The service puts an environment to sleep after 15 idle minutes, and an exec stuck behind the service's rate limit
// counts as none: each running case's environment is held for two hours ahead, renewed every 10 minutes.
const extended = new Map();
const keepUp = (env) => { if (Date.now() - (extended.get(env) ?? 0) < 10 * 60000) return; extended.set(env, Date.now()); try { pe("extend", env, "--hours", "2"); } catch (e) { say(`${env}: not extended: ${String(e.stderr || e.message).trim().slice(0, 200)}`); } };
if (!opt["env-per-case"]) picked.forEach((c, i) => { c.env = ENVS[i % ENVS.length]; });
const record = (r) => { summary.push(r); writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n"); };
/** Starts a case: in its own new environment, readied in the background, or in the one it was dealt. */
const begin = (c) => {
  if (!opt["env-per-case"]) { launch(c); running.set(c.id, c); return; }
  starting.add(c.id);
  const n = `${names[0]}${++made}`;
  prepare(n)
    .then((id) => { probing = false; c.env = id; launch(c); running.set(c.id, c); },
      async (e) => {
        // At the plan's limit of environments at once, or the cloud account's vCPU limit, the case waits, and this
        // runner starts none for a few minutes, then tries one at a time until one comes up: other runners' cases end
        // and free theirs. Any other refusal gets three tries.
        if (/environments at once|vCPU limit/.test(e.message)) { queue.unshift(c); holdUntil = Date.now() + 3 * 60000; probing = true; say(`${c.id}: waiting for an environment: ${String(e.message).slice(0, 200)}`); }
        else if ((c.tries = (c.tries ?? 0) + 1) < 3) { queue.push(c); say(`${c.id}: no environment yet, tried again later: ${String(e.message).slice(0, 300)}`); }
        else { record({ id: c.id, status: "env-failed", error: String(e.message) }); say(`${c.id}: no environment: ${String(e.message).slice(0, 300)}`); }
        // An environment that came up part way still costs: it goes down too.
        c.env = (await peAsync("ls").catch(() => "")).split("\n").map((l) => l.trim().split(/\s+/)[0]).find((x) => x?.startsWith(`${n}-`));
        takeDown(c);
      })
    .finally(() => starting.delete(c.id));
};
while (queue.length || running.size || starting.size) {
  while (queue.length && running.size + starting.size < width && Date.now() >= holdUntil && !(probing && starting.size)) begin(queue.shift());
  await new Promise((r) => setTimeout(r, opt["poll-sec"] * 1000));
  const statuses = [];
  for (const env of new Set([...running.values()].map((c) => c.env))) {
    const ids = [...running.values()].filter((c) => c.env === env).map((c) => c.id);
    keepUp(env);
    // A driver that died (out of memory, the container replaced) never writes "finished": it shows as lost.
    try {
      statuses.push(...inOb(env, ids.map((id) => `if grep -q '"finished"' /work/${id}/status.json 2>/dev/null || pgrep -f '${DRIVER_RE} --case ${id}( |$)' >/dev/null; then cat /work/${id}/status.json 2>/dev/null || echo '{"id":"${id}","phase":"starting","minutes":0}'; else echo '{"id":"${id}","phase":"lost","minutes":0}'; fi; echo`).join("; "))
        .split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)));
    } catch (e) { say(`poll of ${env} failed: ${String(e.message).slice(0, 200)}`); }
  }
  say([...statuses.map((s) => `${s.id} ${s.phase}${s.status ? `:${s.status}` : ""} ${s.minutes.toFixed(0)}m`), ...[...starting].map((id) => `${id} env`)].join(" | "));
  for (const s of statuses.filter((x) => x.phase === "lost")) { const c = running.get(s.id); running.delete(s.id); record({ id: s.id, status: "lost", error: "the driver stopped without finishing" }); say(`${s.id}: lost`); takeDown(c); }
  for (const s of statuses.filter((x) => x.phase === "finished")) {
    const c = running.get(s.id); running.delete(s.id);
    try {
      const r = fetchOut(c); record(r); say(`${c.id}: ${r.status}${r.minutes != null ? ` after ${r.minutes.toFixed(1)} min` : ` ${r.error ?? ""}`.slice(0, 300)}`); saveResults(join(outRoot, c.id), resultsPath(bench, join(outRoot, c.id)), { say: (m) => say(`${c.id}: ${m}`) });
      // Past the account's usage limit every new case would stop at once too: the queued ones wait for a later run.
      if (r.status === "usage-limit" && queue.length) { say(`usage limit reached: ${queue.length} queued case(s) not started`); for (const q of queue.splice(0)) record({ id: q.id, status: "not-started", error: "the account reached its Claude usage limit" }); }
    }
    catch (e) { record({ id: c.id, status: "fetch-failed", error: String(e.message) }); say(`${c.id}: results not copied: ${e.message}`); }
    takeDown(c);
  }
}
await Promise.all(downs);
if (ENV_ROOT !== ROOT) execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", ENV_ROOT]);
say(`all done; results in ${outRoot}`);
for (const r of summary) console.log(`  ${String(r.id).padEnd(28)} ${String(r.status).padEnd(12)} ${r.minutes != null ? `${r.minutes.toFixed(1)} min` : r.error ?? ""}`);
