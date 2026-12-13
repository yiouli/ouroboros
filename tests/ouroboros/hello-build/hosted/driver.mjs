#!/usr/bin/env node
// One hello-build case, run inside the hosted environment's `ob` service (compose.env.yaml): /ob:hello, then
// /ob:build, on a pinned full-stack application, the way an engineer starts with ob. hosted/run.mjs starts it
// detached and polls /work/<id>/status.json. It:
//   1. resets the case's private copy to the pinned tree, so /ob:build's branch and pull request land there and
//      never upstream, and clones it into /work/<id>;
//   2. runs /ob:hello in a headless Claude Code session with this worktree's plugin; every question takes the
//      case's answer, else its recommended option, and a sitting that stops before it is done is told to finish;
//   3. runs /ob:build with the case's request, telling a build that stops to ask to go on with its recommendation;
//   4. packs the checks, the sessions' transcripts, ob's state and what /ob:hello wrote into /work/<id>/out.tgz.
// A case passes when /ob:hello writes the profile with a run and a check skill, and /ob:build opens a pull request
// on the copy whose Proof section carries a picture. gh is the real one in /opt/gh/bin (hosted/setup.sh), ahead of
// the image's fake, signed in with the GH_SCRATCH_TOKEN secret, and git pushes to GitHub through it.
//   node driver.mjs --case <id>
//   node driver.mjs --check-cases    checks the cases load, with no session
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { summarize } from "../../lib/drive.mjs";
import { checker, session } from "../../e2e/session.mjs";
import { copyState, hostedCase } from "../../hosted/case.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOUR = 60 * 60_000;
const GO_ON = "Carry on with your recommendation. If the build is delivered, say so in one line and stop.";
// A session that ends its turn with a check still running in the background exits once its input closes, so each
// session gets turns that let it finish what it started.
const FINISH_HELLO = "If something you started is still running, wait for it, then finish the setup with your recommendation. If the setup is done, say so in one line and stop.";
const cases = JSON.parse(readFileSync(join(HERE, "../cases.json"), "utf8"));

/** What is wrong with one case, without running a session. */
function caseProblems(c) {
  const bad = [];
  if (!/^[\w.-]+$/.test(String(c.id))) bad.push("id is not a plain name");
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.repo))) bad.push("repo is not owner/name");
  if (!/^[0-9a-f]{40}$/.test(String(c.sha))) bad.push("sha is not a full commit");
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.copy))) bad.push("copy is not owner/name");
  if (c.copy === c.repo) bad.push("copy is the application's own repository");
  if (!String(c.request ?? "").trim()) bad.push("no request");
  if (!Array.isArray(c.answers)) bad.push("no answers list");
  return bad;
}

if (process.argv.includes("--check-cases")) {
  let n = 0;
  for (const c of cases) {
    const bad = caseProblems(c);
    console.log(bad.length ? `FAIL  hello-build ${c.id}: ${bad.join("; ")}` : `ok    hello-build ${c.id} loads`);
    if (bad.length) n++;
  }
  process.exit(n ? 1 : 0);
}

const id = process.argv[process.argv.indexOf("--case") + 1];
const c = cases.find((x) => x.id === id);
if (!c) { console.error(`no case ${id}`); process.exit(64); }

process.env.PATH = `/opt/gh/bin:${process.env.PATH}`;
process.env.GH_TOKEN = process.env.GH_SCRATCH_TOKEN ?? "";
Object.assign(process.env, Object.fromEntries([["credential.https://github.com.helper", "!/opt/gh/bin/gh auth git-credential"],
  ["user.name", "Eval Engineer"], ["user.email", "eval-engineer@example.invalid"]]
  .flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])), { GIT_CONFIG_COUNT: "3" });

const { work, out, status, log, finish } = hostedCase(c.id, ["seed", "ob-state", "relay"]);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The private copy, made if missing, holding only the pinned tree on main, with no other branch or open pull request; then a clone of it. */
function freshCopy() {
  try { run("gh", ["repo", "view", c.copy, "--json", "name"]); } catch { run("gh", ["repo", "create", c.copy, "--private"]); }
  for (const pr of JSON.parse(run("gh", ["pr", "list", "-R", c.copy, "--state", "open", "--json", "number"]))) run("gh", ["pr", "close", String(pr.number), "-R", c.copy]);
  const seed = join(work, "seed");
  run("git", ["init", "-q", "-b", "main", seed]);
  run("git", ["fetch", "-q", "--depth", "1", `https://github.com/${c.repo}.git`, c.sha], seed);
  const commit = run("git", ["commit-tree", `${c.sha}^{tree}`, "-m", `${c.repo} at ${c.sha}`], seed).trim();
  const url = `https://github.com/${c.copy}.git`;
  run("git", ["push", "-q", "--force", url, `${commit}:refs/heads/main`], seed);
  for (const line of run("git", ["ls-remote", "--heads", url], seed).trim().split("\n").filter(Boolean)) {
    const ref = line.split("\t")[1];
    if (ref !== "refs/heads/main") run("git", ["push", "-q", url, `:${ref}`], seed);
  }
  const repo = join(work, c.copy.split("/")[1]);
  run("git", ["clone", "-q", url, repo]);
  return repo;
}

const started = Date.now();
const { check, ok, checks } = checker();
const state = join(work, "ob-state"), relay = join(work, "relay");
// The command center stays out of the run.
const env = { PIXIE_RELAY_STATE_DIR: relay, PIXIE_COMMAND_CENTER_INSTALL: join(relay, "none"), PIXIE_SWE_DIR: join(relay, "none") };
let result = {}, repo;
try {
  status({ phase: "copy" });
  repo = freshCopy();
  log(`/ob:hello in ${repo}`);
  status({ phase: "hello" });
  const hello = await session({ repo, state, env, turns: ["/ob:hello", FINISH_HELLO, FINISH_HELLO], answers: c.answers, timeoutMs: 3 * HOUR });
  check("/ob:hello's session ends", !hello.error, hello.error);
  check("/ob:hello writes .ouroboros/profile.yaml", existsSync(join(repo, ".ouroboros/profile.yaml")));
  const skills = existsSync(join(repo, ".claude/skills")) ? readdirSync(join(repo, ".claude/skills")) : [];
  check("/ob:hello writes a run skill", skills.some((s) => s.startsWith("run-")), skills.join(", "));
  check("/ob:hello writes a check skill", skills.some((s) => s.startsWith("check-")), skills.join(", "));
  writeFileSync(join(out, "hello-last-message.md"), (summarize(hello.events).texts.at(-1) ?? "(no text)") + "\n");
  if (ok()) {
    log(`/ob:build in ${repo}`);
    status({ phase: "build" });
    const since = new Date();
    const build = await session({ repo, state, env, turns: [`/ob:build ${c.request}`, GO_ON, GO_ON, GO_ON], answers: c.answers, timeoutMs: 8 * HOUR });
    check("/ob:build's session ends", !build.error, build.error);
    // Pull requests from earlier runs stay on the copy, closed, so only the ones this build opened count.
    const prs = JSON.parse(run("gh", ["pr", "list", "-R", c.copy, "--state", "all", "--json", "url,body,createdAt"])).filter((p) => new Date(p.createdAt) >= since);
    check("/ob:build opens a pull request on the copy", prs.length > 0);
    const proof = prs.find((p) => /^#+\s*Proof\b/im.test(p.body) && /!\[|\.(png|gif|jpe?g|webp)\b/i.test(p.body.split(/^#+\s*Proof\b/im)[1] ?? ""));
    check("its Proof section carries a picture", Boolean(proof), prs.map((p) => p.url).join(", "));
    writeFileSync(join(out, "build-last-message.md"), (summarize(build.events).texts.at(-1) ?? "(no text)") + "\n");
    result.pull_requests = prs.map((p) => p.url);
  }
} catch (e) {
  result.error = String(e.stack ?? e);
  log(`error: ${e.stack ?? e}`);
}
// What the run left: ob's state (with each session's transcript), and the profile and skills /ob:hello wrote.
copyState(state, join(out, "ob-state"));
for (const [from, to] of [[".ouroboros", "ouroboros"], [".claude/skills", "skills"]]) if (repo && existsSync(join(repo, from))) cpSync(join(repo, from), join(out, to), { recursive: true });
result = { id: c.id, copy: c.copy, host: hostname(), status: result.error ? "error" : ok() ? "passed" : "failed", minutes: (Date.now() - started) / 60000, checks, ...result };
log(`${result.status} after ${result.minutes.toFixed(1)} min: ${checks.filter((x) => !x.ok).map((x) => x.name).join("; ") || "every check passed"}`);
finish(result);
