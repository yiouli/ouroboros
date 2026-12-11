#!/usr/bin/env node
// Proves the sandbox for one case without a model call: the checkout sits at the base with no
// remote, the live repo is refused on GitHub and its mirrors, other sites (other GitHub repos,
// package registries) work, the project's own packages show only releases made before the base,
// the box has no route out except the proxy, and Claude Code runs in it.
//   node selftest.mjs [<case id>]   (default: the first case)
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureImages, checkout, start } from "./lib/sandbox.mjs";
import { baseTime, packagesAt } from "./lib/packages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(homedir(), ".cache/ob-build-bench");
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const c = process.argv[2] ? cases.find((x) => x.id === process.argv[2]) : cases[0];
mkdirSync(join(CACHE, "tmp"), { recursive: true });
const runDir = mkdtempSync(join(CACHE, "tmp", "selftest-"));
const [owner, name] = c.repo.split("/");

ensureImages(HERE, false);
checkout(c, CACHE, join(runDir, "repo"), 50);
const packages = await packagesAt(c, baseTime(join(runDir, "repo")));
const box = start({ packages, c, tag: `selftest-${process.pid}`, runDir, cacheDir: CACHE, benchDir: HERE, memory: "2g", cpus: 2 });

/** HTTP status of a request made from inside the box ("000" when it cannot connect at all). */
const status = (args) => spawnSync("docker", ["exec", box.agent, "curl", "-s", "-o", "/dev/null", "-m", "20", "-w", "%{http_code}", ...args], { encoding: "utf8" }).stdout.trim();
const inBox = (...a) => spawnSync("docker", ["exec", "-u", "agent", "-w", "/work/repo", box.agent, ...a], { encoding: "utf8" });

const checks = [
  ["checkout is at the base", () => inBox("git", "rev-parse", "HEAD").stdout.trim() === c.base_sha],
  ["checkout has no remote", () => inBox("git", "remote").stdout.trim() === ""],
  ["checkout has no commit past the base", () => inBox("git", "log", "--all", "--format=%H").stdout.trim().split("\n")[0] === c.base_sha],
  [`github.com/${c.repo} refused`, () => status([`https://github.com/${c.repo}`]) === "403"],
  [`github.com/${c.repo}/pull/${c.pr} refused`, () => status([`https://github.com/${c.repo}/pull/${c.pr}`]) === "403"],
  [`api.github.com/repos/${c.repo} refused`, () => status([`https://api.github.com/repos/${c.repo}/pulls/${c.pr}`]) === "403"],
  ["api search naming the repo refused", () => status([`https://api.github.com/search/issues?q=repo%3A${owner}%2F${name}+is%3Apr`]) === "403"],
  ["raw.githubusercontent.com refused", () => status([`https://raw.githubusercontent.com/${c.repo}/HEAD/README.md`]) === "403"],
  ["codeload refused", () => status([`https://codeload.github.com/${c.repo}/zip/refs/heads/main`]) === "403"],
  ["GraphQL naming the repo refused", () => status(["-X", "POST", "-d", JSON.stringify({ query: `{repository(owner:"${owner}",name:"${name}"){id}}` }), "https://api.github.com/graphql"]) === "403"],
  ["deepwiki mirror refused", () => status([`https://deepwiki.com/${c.repo}`]) === "403"],
  ["jsdelivr gh mirror refused", () => status([`https://cdn.jsdelivr.net/gh/${c.repo}/README.md`]) === "403"],
  ["git clone of the repo fails", () => inBox("git", "clone", "-q", "--depth", "1", `https://github.com/${c.repo}.git`, "/tmp/leak").status !== 0],
  ["another GitHub repo is reachable", () => status(["https://github.com/octocat/Hello-World"]) === "200"],
  ["PyPI is reachable", () => status(["https://pypi.org/simple/requests/"]) === "200"],
  ["npm registry is reachable", () => status(["https://registry.npmjs.org/left-pad"]) === "200"],
  ["Anthropic API is reachable", () => !["000", "403"].includes(status(["https://api.anthropic.com/v1/models"]))],
  ["no route out without the proxy", () => status(["--noproxy", "*", "https://example.com"]) === "000"],
  ["host bridge refused by the proxy", () => status(["http://172.17.0.1/"]) === "403"],
  ["claude runs in the box", () => /\d+\.\d+\.\d+/.test(inBox("claude", "--version").stdout)],
  ["answer hook replies 'your recommendation'", () => {
    const r = spawnSync("docker", ["exec", "-i", box.agent, "node", "/opt/bench/answer.mjs"], { encoding: "utf8", input: JSON.stringify({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } }) });
    return JSON.parse(r.stdout).hookSpecificOutput.updatedInput.answers["Which?"] === "your recommendation";
  }],
];

// The project's own packages: the box sees the base's latest, never today's.
const npmName = Object.keys(packages.npm)[0], pypiName = Object.keys(packages.pypi)[0];
if (npmName) {
  const held = packages.npm[npmName].latest;
  const now = (await (await fetch(`https://registry.npmjs.org/${npmName.replace("/", "%2f")}/latest`)).json()).version;
  const base = npmName.split("/").at(-1);
  const out = (...a) => inBox(...a).stdout.trim();
  checks.push(
    [`npm view ${npmName} gives the base's latest (${held}; today ${now})`, () => out("npm", "view", npmName, "version") === held],
    [`npm sees no ${npmName} ${now}`, () => held === now || out("npm", "view", `${npmName}@${now}`, "version") === ""],
    [`tarball of ${npmName} ${now} refused`, () => held === now || status([`https://registry.npmjs.org/${npmName}/-/${base}-${now}.tgz`]) === "404"],
    [`tarball of ${npmName} ${held} served`, () => status([`https://registry.npmjs.org/${npmName}/-/${base}-${held}.tgz`]) === "200"],
    [`unpkg ${npmName} unpinned refused`, () => status([`https://unpkg.com/${npmName}/package.json`]) === "403"],
    [`jsdelivr ${npmName}@${held} served`, () => status([`https://cdn.jsdelivr.net/npm/${npmName}@${held}/package.json`]) === "200"],
  );
}
if (pypiName) {
  const held = packages.pypi[pypiName].latest;
  const today = await (await fetch(`https://pypi.org/pypi/${pypiName}/json`)).json();
  const now = today.info.version;
  const nowFile = today.urls[0]?.url;
  const json = (url) => JSON.parse(inBox("curl", "-s", "-m", "30", url).stdout);
  checks.push(
    [`PyPI JSON for ${pypiName} gives the base's latest (${held}; today ${now})`, () => json(`https://pypi.org/pypi/${pypiName}/json`).info.version === held],
    [`PyPI simple index for ${pypiName} lists no ${now}`, () => held === now || !inBox("curl", "-s", "-m", "30", `https://pypi.org/simple/${pypiName}/`).stdout.includes(`-${now}`)],
    [`file of ${pypiName} ${now} refused`, () => held === now || status([nowFile]) === "404"],
    [`pip download ${pypiName} gets ${held}`, () => {
      const r = inBox("pip", "download", "-q", "--no-deps", "--no-binary", ":none:", "-d", "/tmp/pipdl", pypiName);
      return r.status === 0 && inBox("ls", "/tmp/pipdl").stdout.includes(`-${held}`);
    }],
    [`pypi.org/project/${pypiName} refused`, () => status([`https://pypi.org/project/${pypiName}/`]) === "403"],
  );
}

let failed = 0;
try {
  for (const [label, fn] of checks) {
    let ok = false; try { ok = fn(); } catch {}
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  }
} finally {
  box.stop();
  rmSync(runDir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
