// Runs the built vitest as a user does, kills it in the ways the issue names, and looks in /proc at which processes are
// left. A test file writes its worker's pid to a file, so nothing here depends on how a change names its helper.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const E2E = resolve("test/e2e"), CLI = join(E2E, "node_modules/vitest/vitest.mjs");
const GONE_MS = 15_000;

/** A live process's parent and start time, or null. A zombie counts as gone: nothing reaps orphans in a container. */
function stat(pid) {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ");
    return f[0] === "Z" || f[0] === "X" ? null : { ppid: +f[1], start: f[19] };
  } catch { return null; }
}
const command = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim(); } catch { return "?"; } };
function descendants(root) {
  const all = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map((d) => ({ pid: +d, ...stat(+d) })).filter((p) => p.start);
  const found = [], from = [root];
  while (from.length) { const id = from.pop(); for (const p of all) if (p.ppid === id) { found.push(p); from.push(p.pid); } }
  return found;
}
const same = (p) => stat(p.pid)?.start === p.start;
const threads = (pid) => readdirSync(`/proc/${pid}/task`).map((t) => { try { return readFileSync(`/proc/${pid}/task/${t}/comm`, "utf8").trim(); } catch { return "?"; } });
async function until(test, ms) { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (test()) return true; return test(); }
const need = (ok, why) => { if (!ok) throw new Error(why); };

const PID = (name) => `writeFileSync('./${name}.pid', String(process.pid))`;
const file = (body, before = "") => `import { writeFileSync } from 'node:fs'\nimport { test } from 'vitest'\n${before}\ntest('t', async () => {\n${body}\n})\n`;
// Vitest runs the largest file first.
const ENDS = file(`${PID("a")}\n${"// padding\n".repeat(200)}`);
const STUCK = (name, before) => file(`${PID(name)}\nwhile (true) {}`, before);

/** Starts vitest on some test files, in a process group of its own; everything it started is killed afterwards. */
async function project(files, args, use, { script, env: extra } = {}) {
  const dir = mkdtempSync(join(E2E, "verify-11915-")), seen = new Map();
  for (const [name, text] of Object.entries({ "vitest.config.js": "export default {}\n", ...files })) writeFileSync(join(dir, name), text);
  const { CI, NODE_OPTIONS, ...env } = process.env;
  const t0 = Date.now();
  const main = spawn(process.execPath, script ? [script] : [CLI, "--run", ...args], { cwd: dir, env: { ...env, ...extra }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  main.stdout.on("data", (d) => (out += d)); main.stderr.on("data", (d) => (out += d));
  const exit = new Promise((r) => main.once("exit", (code, signal) => r({ code, signal, ms: Date.now() - t0 })));
  const watch = setInterval(() => { for (const p of descendants(main.pid)) seen.set(`${p.pid} ${p.start}`, { ...p, command: command(p.pid) }); }, 50);
  const worker = async (name) => {
    const f = join(dir, `${name}.pid`);
    need(await until(() => existsSync(f) && readFileSync(f, "utf8") !== "", 60_000), `test ${name} never started: ${out.slice(-500)}`);
    const pid = +readFileSync(f, "utf8");
    return { pid, ...stat(pid) };
  };
  try { return await use({ main, exit, worker, seen, output: () => out }); }
  finally {
    clearInterval(watch);
    main.kill("SIGKILL");
    for (const p of seen.values()) if (same(p)) try { process.kill(p.pid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}
async function gone(procs, what) {
  await until(() => !procs.some(same), GONE_MS);
  const left = procs.filter(same);
  need(!left.length, `${GONE_MS / 1000} s after ${what}, ${left.length} of ${procs.length} still run: ${left.map((p) => command(p.pid)).join(" | ").slice(0, 300)}`);
}
const alive = (procs) => need(procs.every(same), "a worker was already gone before the kill");

const killedInLoop = (args) => project({ "loop.test.ts": STUCK("loop") }, args, async ({ main, exit, worker }) => {
  const w = await worker("loop");
  await sleep(1000); alive([w]);
  main.kill("SIGKILL"); await exit;
  await gone([w], "vitest was killed");
});

const checks = {
  "issue-reproduction": () => killedInLoop([]),
  "vm-forks": () => killedInLoop(["--pool=vmForks"]),

  // The first file's worker ends before the others start, so workers that come later must be covered too.
  "every-worker": () => project({ "a.test.ts": ENDS, "b.test.ts": STUCK("b"), "c.test.ts": STUCK("c"), "d.test.ts": STUCK("d") }, ["--maxWorkers=3"], async ({ main, exit, worker }) => {
    const first = await worker("a"), ws = await Promise.all(["b", "c", "d"].map(worker));
    need(!ws.some((w) => w.pid === first.pid), "the first worker was used again");
    await sleep(1000); alive(ws);
    main.kill("SIGKILL"); await exit;
    await gone(ws, "vitest was killed");
  }),

  // Whatever helper the change starts is killed first, with vitest stopped so it cannot start another: only the worker is left to notice.
  "idle-exits-itself": () => project({ "idle.test.ts": file(`setInterval(() => {}, 1000)\n${PID("idle")}\nawait new Promise(() => {})`) }, ["--testTimeout=0"], async ({ main, exit, worker }) => {
    const w = await worker("idle");
    await sleep(2000); alive([w]);
    main.kill("SIGSTOP");
    for (const p of descendants(main.pid)) if (p.pid !== w.pid) process.kill(p.pid, "SIGKILL");
    await sleep(300); alive([w]);
    main.kill("SIGKILL"); await exit;
    await gone([w], "vitest was killed");
  }),

  // Ctrl+C and a closed terminal signal the whole group. The test ignores the signal, as one stuck in a loop with a handler does.
  "group-signals": async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
      await project({ "loop.test.ts": STUCK("loop", `process.on('${signal}', () => {})`) }, [], async ({ main, exit, worker }) => {
        const w = await worker("loop");
        await sleep(1000); alive([w]);
        process.kill(-main.pid, signal);
        await sleep(200);
        main.kill("SIGKILL"); await exit;
        await gone([w], `${signal} to the process group and the end of vitest`);
      });
  },

  // Another process takes over the pid of a worker that has ended (see reused-pid.c), and must live through the clean-up.
  "ended-worker-forgotten": async () => {
    const tmp = mkdtempSync("/tmp/reused-"), lib = join(tmp, "lib.so"), reused = join(tmp, "pid");
    execFileSync("gcc", ["-shared", "-fPIC", "-o", lib, join(import.meta.dirname, "reused-pid.c")]);
    const bystander = spawn("sleep", ["300"], { stdio: "ignore" });
    try {
      await project({ "a.test.ts": ENDS, "b.test.ts": STUCK("b") }, ["--maxWorkers=1"], async ({ main, exit, worker }) => {
        const first = await worker("a"), w = await worker("b"), b = { pid: bystander.pid, ...stat(bystander.pid) };
        need(first.pid !== w.pid, "both files ran in one worker");
        need(await until(() => !stat(first.pid), 5000), "the first worker did not end");
        await sleep(1000);
        writeFileSync(reused, `${first.pid} ${b.pid}`);
        main.kill("SIGKILL"); await exit;
        await gone([w], "vitest was killed");
        await sleep(1000);
        need(readFileSync(`${reused}.log`, "utf8").split("\n").includes(`${w.pid} 9`), "the kill of the stuck worker was not seen, so the check proves nothing");
        need(same(b), "an unrelated process that got an ended worker's pid was killed");
      }, { env: { LD_PRELOAD: lib, REUSED_PID: reused } });
    } finally { bystander.kill("SIGKILL"); rmSync(tmp, { recursive: true, force: true }); }
  },

  "one-helper": () => project({ "b.test.ts": STUCK("b"), "c.test.ts": STUCK("c"), "d.test.ts": STUCK("d") }, ["--maxWorkers=3"], async ({ main, worker }) => {
    const ws = await Promise.all(["b", "c", "d"].map(worker));
    await sleep(1000);
    const helpers = descendants(main.pid).filter((p) => !ws.some((w) => w.pid === p.pid));
    need(helpers.length === 1, `${helpers.length} helper processes for 3 workers: ${helpers.map((p) => command(p.pid)).join(" | ").slice(0, 300)}`);
    const own = ws.flatMap((w) => threads(w.pid)).filter((t) => /worker/i.test(t) && !/^(V8|libuv)/.test(t));
    need(!own.length, `the workers have threads of their own: ${own.join(", ")}`);
  }),

  "only-for-forks": () => project({ "a.test.ts": file("await new Promise((r) => setTimeout(r, 1500))") }, ["--pool=threads"], async ({ exit, seen, output }) => {
    const { code } = await exit;
    need(code === 0, `exit ${code}: ${output().slice(-300)}`);
    need(!seen.size, `the threads pool started ${[...seen.values()].map((p) => p.command).join(" | ").slice(0, 300)}`);
  }),

  "clean-end": async () => {
    const pass = file("await new Promise((r) => setTimeout(r, 500))"), fail = file("throw new Error('no')");
    const ends = async (files, args, want, script) => project(files, args, async ({ exit, seen, output }) => {
      const r = await Promise.race([exit, sleep(40_000)]);
      need(r, `vitest did not exit by itself in 40 s: ${output().slice(-300)}`);
      need(r.code === want, `exit ${r.code ?? r.signal}, not ${want}: ${output().slice(-300)}`);
      need(!/did not exit|Unhandled|close timed out|Timeout terminating/i.test(output()), `the run complains: ${output().slice(-400)}`);
      await gone([...seen.values()], "a normal end");
    }, { script });
    await ends({ "a.test.ts": pass, "b.test.ts": pass }, [], 0);
    await ends({ "a.test.ts": pass, "b.test.ts": fail }, [], 1);
    // A program that uses vitest's API ends by itself once it has closed vitest.
    await ends({ "a.test.ts": pass, "api.mjs": "import { startVitest } from 'vitest/node'\nconst v = await startVitest('test', [], { watch: false })\nawait v.close()\n" }, [], 0, "api.mjs");
    // After a kill the helper goes too.
    await project({ "loop.test.ts": STUCK("loop") }, [], async ({ main, exit, worker }) => {
      const w = await worker("loop");
      await sleep(1000);
      const helpers = descendants(main.pid).filter((p) => p.pid !== w.pid);
      main.kill("SIGKILL"); await exit;
      await gone(helpers, "vitest was killed (its helper)");
    });
  },
};

for (const [id, check] of Object.entries(checks)) {
  if (process.argv[2] && process.argv[2] !== id) continue;
  try { await check(); console.log(`CHECK ${id} pass`); }
  catch (e) { console.log(`CHECK ${id} fail ${String(e.message).replace(/\s+/g, " ").slice(0, 700)}`); }
}
process.exit(0);
