// Live: /ob:hello, then /ob:build, on a pinned full-stack application, the way an engineer starts with ob. Each
// case in hello-build/ names the application at its commit, the private copy the run works in, and the change
// /ob:build is asked for. The run resets the copy to the pinned tree, so /ob:build's branch and pull request land
// there and never upstream. Every question takes the case's answer, else its recommended option, and a build
// that stops to ask is told to go on with its recommendation. A case passes when /ob:hello writes the profile with
// a run and a check skill, and /ob:build opens a pull request on the copy whose Proof section carries a picture.
//   node hello-build.mjs --check-cases    checks the cases load, with no session
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { summarize } from "../lib/drive.mjs";
import { checker, session } from "./session.mjs";

const CASES = new URL("./hello-build/", import.meta.url).pathname;
const HOUR = 60 * 60_000;
const GO_ON = "Carry on with your recommendation. If the build is delivered, say so in one line and stop.";

/** What is wrong with one case, without running a session. */
export function caseProblems(c) {
  const bad = [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.repo))) bad.push("repo is not owner/name");
  if (!/^[0-9a-f]{40}$/.test(String(c.sha))) bad.push("sha is not a full commit");
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.copy))) bad.push("copy is not owner/name");
  if (c.copy === c.repo) bad.push("copy is the application's own repository");
  if (!String(c.request ?? "").trim()) bad.push("no request");
  if (!Array.isArray(c.answers)) bad.push("no answers list");
  return bad;
}

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The private copy, made if missing, holding only the pinned tree on main, with no other branch or open pull request; then a clone of it. */
function freshCopy(c) {
  try { run("gh", ["repo", "view", c.copy, "--json", "name"]); } catch { run("gh", ["repo", "create", c.copy, "--private"]); }
  for (const pr of JSON.parse(run("gh", ["pr", "list", "-R", c.copy, "--state", "open", "--json", "number"]))) run("gh", ["pr", "close", String(pr.number), "-R", c.copy]);
  const seed = mkdtempSync(join(tmpdir(), "ob-e2e-hello-build-seed-"));
  run("git", ["init", "-q", "-b", "main", seed]);
  run("git", ["fetch", "-q", "--depth", "1", `https://github.com/${c.repo}.git`, c.sha], seed);
  const commit = run("git", ["commit-tree", `${c.sha}^{tree}`, "-m", `${c.repo} at ${c.sha}`], seed).trim();
  const url = `https://github.com/${c.copy}.git`;
  run("git", ["push", "-q", "--force", url, `${commit}:refs/heads/main`], seed);
  for (const line of run("git", ["ls-remote", "--heads", url], seed).trim().split("\n").filter(Boolean)) {
    const ref = line.split("\t")[1];
    if (ref !== "refs/heads/main") run("git", ["push", "-q", url, `:${ref}`], seed);
  }
  const repo = join(mkdtempSync(join(tmpdir(), "ob-e2e-hello-build-")), c.copy.split("/")[1]);
  run("git", ["clone", "-q", url, repo]);
  return repo;
}

async function runCase(name, c) {
  const { check, ok } = checker();
  const repo = freshCopy(c);
  const state = mkdtempSync(join(tmpdir(), "ob-e2e-hello-build-state-"));
  const relay = mkdtempSync(join(tmpdir(), "ob-e2e-hello-build-relay-"));
  // The engineer's own command center stays out of the run.
  const env = { PIXIE_RELAY_STATE_DIR: relay, PIXIE_COMMAND_CENTER_INSTALL: join(relay, "none"), PIXIE_SWE_DIR: join(relay, "none") };
  console.log(`  ${name}: /ob:hello in ${repo}`);
  const hello = await session({ repo, state, env, turns: ["/ob:hello"], answers: c.answers, timeoutMs: 3 * HOUR });
  check("/ob:hello's session ends", !hello.error, hello.error);
  check("/ob:hello writes .ouroboros/profile.yaml", existsSync(join(repo, ".ouroboros/profile.yaml")));
  const skills = existsSync(join(repo, ".claude/skills")) ? readdirSync(join(repo, ".claude/skills")) : [];
  check("/ob:hello writes a run skill", skills.some((s) => s.startsWith("run-")), skills.join(", "));
  check("/ob:hello writes a check skill", skills.some((s) => s.startsWith("check-")), skills.join(", "));
  if (!ok()) return { ok: false, repo, state };

  console.log(`  ${name}: /ob:build in ${repo}`);
  const started = new Date();
  const build = await session({ repo, state, env, turns: [`/ob:build ${c.request}`, GO_ON, GO_ON, GO_ON], answers: c.answers, timeoutMs: 8 * HOUR });
  check("/ob:build's session ends", !build.error, build.error);
  // Pull requests from earlier runs stay on the copy, closed, so only the ones this build opened count.
  const prs = JSON.parse(run("gh", ["pr", "list", "-R", c.copy, "--state", "all", "--json", "url,body,createdAt"]))
    .filter((p) => new Date(p.createdAt) >= started);
  check("/ob:build opens a pull request on the copy", prs.length > 0);
  const proof = prs.find((p) => /^#+\s*Proof\b/im.test(p.body) && /!\[|\.(png|gif|jpe?g|webp)\b/i.test(p.body.split(/^#+\s*Proof\b/im)[1] ?? ""));
  check("its Proof section carries a picture", Boolean(proof), prs.map((p) => p.url).join(", "));
  console.log(`  ${name}: ${proof?.url ?? "no pull request with a picture"}; last message: ${(summarize(build.events).texts.at(-1) ?? "").slice(0, 300)}`);
  return { ok: ok(), repo, state };
}

const main = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const cases = readdirSync(CASES).filter((f) => f.endsWith(".json")).sort().map((f) => [f, JSON.parse(readFileSync(join(CASES, f), "utf8"))]);
if (main && process.argv.includes("--check-cases")) {
  let n = 0;
  for (const [f, c] of cases) {
    const bad = caseProblems(c);
    console.log(bad.length ? `FAIL  hello-build/${f}: ${bad.join("; ")}` : `ok    hello-build/${f} loads`);
    if (bad.length) n++;
  }
  process.exit(n ? 1 : 0);
}
if (main) {
  let all = true;
  for (const [f, c] of cases) {
    const r = await runCase(f, c);
    console.log(`  ${r.ok ? "ok  " : "FAIL"}  ${f}${r.ok ? "" : `; kept ${r.repo} and ${r.state}`}`);
    if (!r.ok) all = false;
  }
  process.exit(all ? 0 : 1);
}
