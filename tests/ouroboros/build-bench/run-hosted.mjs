#!/usr/bin/env node
// The build-bench runner on Pixie's hosted envd service: the same cases, task and judge as run.mjs, but each case
// runs in this worktree's hosted environment (the compose service `ob`, compose.env.yaml) instead of a local Docker
// box, all cases at once unless --parallel says otherwise.
//
// It brings the environment up under --name (which syncs this worktree's code into it), runs hosted/setup.sh once
// (toolchain, mitmproxy, its CA), starts one hosted/driver.mjs per case with its own proxy port, polls their
// status, and copies each case's results out as it finishes, into ~/.cache/ob-build-bench/runs/<time>/<case id>/.
//
//   node run-hosted.mjs [--case <id>]... [--name bb] [--parallel N] [--model claude-opus-5-5] [--effort medium]
//                       [--max-replies N] [--timeout-min N] (default: by PR-count band) [--poll-sec 60] [--out <dir>]
//
// Needs pixie-env connected to the hosted service and signed in, and the project's CLAUDE_CODE_OAUTH_TOKEN secret.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { limitsFor } from "./lib/limits.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const opt = { case: [], name: "bb", parallel: 0, model: "claude-opus-5-5", effort: "medium", "max-replies": null, "timeout-min": null, "poll-sec": 60, out: null, ob: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  if (!(k in opt)) { console.error(`unknown option ${argv[i]}`); process.exit(64); }
  if (typeof opt[k] === "boolean") opt[k] = true;
  else if (Array.isArray(opt[k])) opt[k].push(argv[++i]); else opt[k] = typeof opt[k] === "number" || k === "max-replies" || k === "timeout-min" ? Number(argv[++i]) : argv[++i];
}
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const picked = opt.case.length ? opt.case.map((id) => cases.find((c) => c.id === id) ?? (console.error(`no case ${id}`), process.exit(64))) : cases;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outRoot = resolve(opt.out ?? join(homedir(), ".cache/ob-build-bench/runs", `hosted-${opt.ob ? "ob-" : ""}${stamp}-${opt.name}`));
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
/** A shell command in the ob service; pixie-env redacts its output, so only plain text and hex come back. */
const inOb = (env, script) => pe("exec", env, "ob", "--", "sh", "-c", script, "build-bench");

say(`bringing the environment up as ${opt.name} (syncs this worktree's code)`);
execFileSync("pixie-env", ["up", "--name", opt.name, "--wait", "1800"], { cwd: ROOT, stdio: "inherit" });
const ENV = pe("ls").split("\n").map((l) => l.trim().split(/\s+/)[0]).find((n) => n && n.startsWith(`${opt.name}-`));
if (!ENV || !/ob\s+running/.test(pe("status", ENV))) throw new Error(`the environment ${ENV}'s ob service is not running`);
say(`environment ${ENV}; ${picked.length} case(s), ${opt.parallel || picked.length} at a time`);
say(inOb(ENV, "claude --version; test -n \"$CLAUDE_CODE_OAUTH_TOKEN\" && echo token set; nproc; free -g | sed -n 2p").trim().replace(/\n/g, " | "));
// The environment's /repo is built from the pushed code, so the bench itself is copied in from this worktree.
const bundle = execFileSync("tar", ["czf", "-", "-C", join(ROOT, "tests/ouroboros"), "--exclude=__pycache__", "--exclude=build-bench/refs", "--exclude=build-bench/tasks.v1", "--exclude=build-bench/cases.v1.json", "--exclude=build-bench/audit*.json", "build-bench"]).toString("base64");
const CH = 32000; // the relay refuses messages over about 64 KiB
inOb(ENV, "rm -f /work/bench.b64; mkdir -p /work");
for (let o = 0; o < bundle.length; o += CH) inOb(ENV, `printf %s '${bundle.slice(o, o + CH)}' >> /work/bench.b64`);
say(inOb(ENV, "rm -rf /repo/tests/ouroboros/build-bench && base64 -d /work/bench.b64 | tar xz -C /repo/tests/ouroboros && ls /repo/tests/ouroboros/build-bench | tr '\\n' ' '").trim());
// Each case builds and tests a real project; the project's default size (2 vCPUs) can't hold several at once.
const cpus = Number(inOb(ENV, "nproc").trim());
if (cpus < 8) throw new Error(`the environment has ${cpus} vCPUs; run \`pixie-env project size pixie-swe large\`, then bring it up again`);
say("setting up the toolchain and mitmproxy");
// Detached and polled: on a slim image the setup can outlast one exec's time limit.
// A runner restarted on the same environment waits for the setup already done or running there.
inOb(ENV, "mkdir -p /work; if grep -qx 0 /work/setup.exit 2>/dev/null || pgrep -f '^sh /repo/tests/ouroboros/build-bench/hosted/setup.sh' >/dev/null; then :; else rm -f /work/setup.exit; (nohup sh -c 'sh /repo/tests/ouroboros/build-bench/hosted/setup.sh > /work/setup.log 2>&1; echo $? > /work/setup.exit' >/dev/null 2>&1 &); fi");
for (let waited = 0; ; waited += 15) {
  const exit = inOb(ENV, "cat /work/setup.exit 2>/dev/null || true").trim();
  if (exit) { say(`setup exit ${exit}: ${inOb(ENV, "tail -3 /work/setup.log").trim().replace(/\n/g, " | ")}`); if (exit !== "0") throw new Error("setup failed; see /work/setup.log in the ob service"); break; }
  if (waited > 45 * 60) throw new Error("setup still running after 45 minutes");
  await new Promise((r) => setTimeout(r, 15_000));
}

const launch = (c, i) => {
  const lim = limitsFor(c, opt);
  const args = ["--case", c.id, "--port", 18000 + i, "--model", opt.model, "--effort", opt.effort, "--max-replies", lim.maxReplies, "--timeout-min", lim.timeoutMin, ...(opt.ob ? ["--ob"] : [])].join(" ");
  inOb(ENV, `cd /repo && setsid nohup node tests/ouroboros/build-bench/hosted/driver.mjs ${args} > /work/${c.id}.log 2>&1 < /dev/null &`);
  say(`${c.id}: started (band ${c.band}: ${lim.timeoutMin} min, ${lim.maxReplies} replies)`);
};

/** Copies /work/<id>/out.tgz out of the service in hex chunks under the exec output cap, checked by its sha256. */
function fetchOut(c) {
  const dir = join(outRoot, c.id);
  mkdirSync(dir, { recursive: true });
  const f = `/work/${c.id}/out.tgz`;
  const [size, sum] = inOb(ENV, `stat -c %s ${f} && sha256sum ${f} | cut -d' ' -f1`).trim().split("\n");
  const CHUNK = 30000, parts = [];
  for (let off = 0; off < +size; off += CHUNK) {
    const hex = inOb(ENV, `tail -c +${off + 1} ${f} | head -c ${CHUNK} | od -An -tx1 -v | tr -d ' \\n'`).trim();
    parts.push(Buffer.from(hex, "hex"));
  }
  const buf = Buffer.concat(parts);
  if (createHash("sha256").update(buf).digest("hex") !== sum) throw new Error(`${c.id}: out.tgz did not copy intact`);
  writeFileSync(join(dir, "out.tgz"), buf);
  execFileSync("tar", ["-xzf", join(dir, "out.tgz"), "-C", dir, "--strip-components", "1"]);
  return JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
}

const queue = picked.map((c, i) => [c, i]), running = new Map(), summary = [];
const width = opt.parallel || picked.length;
while (queue.length || running.size) {
  while (queue.length && running.size < width) { const [c, i] = queue.shift(); launch(c, i); running.set(c.id, c); }
  await new Promise((r) => setTimeout(r, opt["poll-sec"] * 1000));
  let statuses = [];
  try {
    statuses = inOb(ENV, `for f in ${[...running.keys()].map((id) => `/work/${id}/status.json`).join(" ")}; do cat "$f" 2>/dev/null; echo; done`)
      .split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  } catch (e) { say(`poll failed: ${String(e.message).slice(0, 200)}`); continue; }
  say(statuses.map((s) => `${s.id} ${s.phase}${s.status ? `:${s.status}` : ""} ${s.minutes.toFixed(0)}m`).join(" | "));
  for (const s of statuses.filter((x) => x.phase === "finished")) {
    const c = running.get(s.id); running.delete(s.id);
    try { const r = fetchOut(c); summary.push(r); say(`${c.id}: ${r.status}${r.changes ? ` after ${r.minutes.toFixed(1)} min, ${r.replies} replies, ${r.changes.lines} lines in ${r.changes.files} files` : ` ${r.error ?? ""}`.slice(0, 300)}`); }
    catch (e) { summary.push({ id: c.id, status: "fetch-failed", error: String(e.message) }); say(`${c.id}: results not copied: ${e.message}`); }
    writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 1) + "\n");
  }
}
say(`all done; results in ${outRoot}`);
for (const r of summary) console.log(`  ${String(r.id).padEnd(28)} ${String(r.status).padEnd(12)} ${r.changes ? `${r.changes.lines} lines / ${r.changes.files} files` : r.error ?? ""}`);
