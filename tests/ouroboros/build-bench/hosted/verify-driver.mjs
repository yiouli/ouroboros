#!/usr/bin/env node
// Runs one case's checks (verify/<id>/) on each change it was sent, inside the hosted environment's `ob` service.
// verify.mjs packs this file, the case's folder and the changes, and hosted/run.mjs starts it from where they were
// unpacked. For each change it resets the checkout to the base, applies the change, runs setup.sh, has a model write
// the adapter when the case has an ADAPT.md, runs run.sh, and reads its `CHECK <item id> pass|fail <why>` lines.
// The changes: `base` (nothing applied), `real` (the merge commit of the case's last PR) and any <name>.patch, or a
// <name>.tips folder for an agent whose branches conflict.
// Writes out/<change>/checks.json, setup.log, run.log and adapter/.
//   node verify-driver.mjs --case <id> [--adapter-model M]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostedCase } from "../../hosted/case.mjs";

const BENCH = join(dirname(fileURLToPath(import.meta.url)), "..");
const opt = { case: null, "adapter-model": "claude-opus-5-5" };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) opt[argv[i].replace(/^--/, "")] = argv[i + 1];
const c = JSON.parse(readFileSync(join(BENCH, "cases.json"), "utf8")).find((x) => x.id === opt.case);
const VERIFY = join(BENCH, "verify", c.id), CHANGES = join(BENCH, "changes");
const spec = JSON.parse(readFileSync(join(VERIFY, "items.json"), "utf8"));
const wanted = spec.items.filter((it) => it.kind === "check").map((it) => it.id);
const { real_sha, own_files } = JSON.parse(readFileSync(join(CHANGES, "changes.json"), "utf8"));

const { out, status, log, finish } = hostedCase(c.id);
// The checkout stays between runs in one environment, with what setup.sh installed.
const repo = `/work/verify-repo/${c.id}`;
const git = (...a) => {
  const r = spawnSync("git", ["-C", repo, "-c", "user.name=bench", "-c", "user.email=bench@invalid", ...a], { encoding: "utf8", maxBuffer: 512 << 20 });
  if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${(r.stderr || r.stdout).trim().slice(-600)}`);
  return r.stdout;
};
const fetch = (sha) => { for (let i = 1; ; i++) try { return git("fetch", "-q", "--depth=200", `https://github.com/${c.repo}.git`, sha); } catch (e) { if (i >= 3) throw e; spawnSync("sleep", ["60"]); } };
/** Runs a command with its output in a log file; resolves with its exit code, null when it ran out of time. */
const run = (cmd, args, logFile, minutes, env) => {
  const fd = openSync(logFile, "a");
  return spawnSync("timeout", ["-k", "30", `${minutes}m`, cmd, ...args], { cwd: repo, env: { ...process.env, ...env }, stdio: ["ignore", fd, fd] }).status;
};

/** A mode's own planning files (own_files in modes.json) are not part of its change. */
const applyArgs = (name) => ["--index", "--whitespace=nowarn", ...(own_files[name] ?? []).map((p) => `--exclude=${p}*`)];

/** Commits the change on the base, so anything written later shows as uncommitted. */
function apply(name) {
  git("reset", "-q", "--hard"); git("clean", "-fdq");
  git("checkout", "-qf", "--detach", name === "real" ? real_sha : c.base_sha);
  const patch = join(CHANGES, `${name}.patch`), tips = join(CHANGES, `${name}.tips`);
  if (existsSync(tips)) {
    // Conflicting branches: the largest one first, and on a conflict its lines stay.
    const shas = readdirSync(tips).sort((a, b) => statSync(join(tips, b)).size - statSync(join(tips, a)).size).map((f) => {
      git("checkout", "-qf", "--detach", c.base_sha);
      git("apply", ...applyArgs(name), join(tips, f));
      git("commit", "-qnm", f);
      return git("rev-parse", "HEAD").trim();
    });
    git("checkout", "-qf", "--detach", shas[0]);
    for (const s of shas.slice(1)) git("merge", "-q", "-X", "ours", "--no-edit", s);
  } else if (existsSync(patch) && statSync(patch).size) {
    git("apply", ...applyArgs(name), patch);
    git("commit", "-qnm", name);
  }
}

const ADAPT = (dir) => `This checkout holds one developer's change to the project, already committed. A set of tests will judge it. The tests
reach the parts whose names the task left open through a small adapter, which you write now.
- ${join(VERIFY, "ADAPT.md")} says what the adapter must offer and in which file.
- ${join(VERIFY, "adapter")} is the adapter for another developer's change to the same project, as an example.
- ${join(BENCH, "tasks", `${c.id}.md`)} is the task the developers were given.
Read the change (git show HEAD, and the code around it) and write the adapter for it into ${dir}, with the same file
names as the example. The adapter only connects the tests to this change's own names, arguments and places. It never
does the change's work for it, never hides an error, and never edits the project: when the change has nothing that does
what an entry asks for, make that entry throw an error that says so. Try the adapter by running code when you can.`;

function writeAdapter(name, dir, logFile) {
  if (["base", "real"].includes(name)) { cpSync(join(VERIFY, "adapter"), dir, { recursive: true }); return; }
  mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CODE_OAUTH_TOKEN"));
  const r = spawnSync("claude", ["-p", ADAPT(dir), "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--dangerously-skip-permissions",
    "--add-dir", dir, "--add-dir", BENCH, "--model", opt["adapter-model"], "--effort", "medium"], { cwd: repo, env, encoding: "utf8", timeout: 40 * 60000, maxBuffer: 64 << 20 });
  writeFileSync(logFile, `${r.stdout}${r.stderr}`);
  if (r.status !== 0 || !readdirSync(dir).length) throw new Error(`no adapter written: ${(r.stderr || r.stdout || String(r.error)).slice(-300)}`);
  git("reset", "-q", "--hard"); git("clean", "-fdq");
}

const results = [];
try {
  status({ phase: "checkout" });
  if (!existsSync(join(repo, ".git"))) { mkdirSync(repo, { recursive: true }); git("init", "-q"); fetch(c.base_sha); }
  const names = JSON.parse(readFileSync(join(CHANGES, "changes.json"), "utf8")).names;
  if (names.includes("real")) fetch(real_sha);
  for (const name of names) {
    status({ phase: name });
    const dir = join(out, name), t0 = Date.now(), adapter = join(dir, "adapter");
    mkdirSync(dir, { recursive: true });
    const env = { VERIFY, CHANGE: name, ADAPTER: adapter, BASE: c.base_sha, IS_SANDBOX: "1" };
    const res = { change: name, status: "ran", checks: [] };
    try {
      apply(name);
      if (existsSync(join(VERIFY, "setup.sh"))) {
        const s = run("bash", [join(VERIFY, "setup.sh")], join(dir, "setup.log"), spec.setup_minutes ?? 30, env);
        if (s !== 0) { res.status = "setup-failed"; res.error = `setup.sh exit ${s}: ${readFileSync(join(dir, "setup.log"), "utf8").slice(-600)}`; }
      }
      if (res.status === "ran") {
        if (existsSync(join(VERIFY, "ADAPT.md"))) writeAdapter(name, adapter, join(dir, "adapter.log"));
        const s = run("bash", [join(VERIFY, "run.sh")], join(dir, "run.log"), spec.run_minutes ?? 60, env);
        res.exit = s;
        const said = new Map([...readFileSync(join(dir, "run.log"), "utf8").matchAll(/^CHECK (\S+) (pass|fail)[ \t]*(.*)$/gm)].map((m) => [m[1], { result: m[2], why: m[3].slice(0, 1500) }]));
        res.checks = wanted.map((id) => ({ id, ...(said.get(id) ?? { result: "fail", why: `run.sh printed no result for it (exit ${s})` }) }));
        res.unknown = [...said.keys()].filter((id) => !wanted.includes(id));
      }
    } catch (e) { res.status = "error"; res.error = String(e.message); }
    res.minutes = (Date.now() - t0) / 60000;
    writeFileSync(join(dir, "checks.json"), JSON.stringify(res, null, 1) + "\n");
    results.push(res);
    log(`${name}: ${res.status}${res.error ? `: ${res.error.slice(0, 300)}` : ""}; ${res.checks.filter((x) => x.result === "pass").length} of ${wanted.length} pass, ${res.minutes.toFixed(1)} min`);
  }
  finish({ id: c.id, status: "done", results });
} catch (e) { log(`error: ${e.stack}`); finish({ id: c.id, status: "error", error: String(e.message), results }); }
process.exit(0);
