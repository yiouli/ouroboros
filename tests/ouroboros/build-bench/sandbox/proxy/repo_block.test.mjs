// Which requests the case's proxy lets through to the case's own repository (repo_block.py). Needs no network: the rule
// runs with a stand-in for mitmproxy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "bench-block-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const OLD = "b5444fed66a11d50ed21d2d9d8dfc0e11c846926", NEW = "a".repeat(40);
writeFileSync(join(tmp, "packages.json"), JSON.stringify({ npm: {}, pypi: {}, own_commits: [OLD] }));
writeFileSync(join(tmp, "run.py"), `
import json, sys, types
m = types.ModuleType("mitmproxy"); m.http = types.SimpleNamespace(HTTPFlow=object, Response=types.SimpleNamespace(make=lambda code, *a: code)); sys.modules["mitmproxy"] = m
sys.path.insert(0, ${JSON.stringify(HERE)})
import repo_block
repo_block._private = lambda host: False
out = []
for host, path in json.load(sys.stdin):
    req = types.SimpleNamespace(pretty_url=f"https://{host}{path}", pretty_host=host, path=path, method="GET", get_text=lambda strict: "")
    flow = types.SimpleNamespace(request=req, response=None)
    repo_block.RepoBlock().request(flow)
    out.append(flow.response or 200)
print(json.dumps(out))
`);
const ask = (...urls) => JSON.parse(spawnSync("python3", ["-I", join(tmp, "run.py")], { encoding: "utf8", input: JSON.stringify(urls),
  env: { ...process.env, BLOCK_REPOS: "Vercel/ai", PKG_CONFIG: join(tmp, "packages.json"), PROXY_LOGS: tmp } }).stdout);

test("only the files of a commit the base itself names are reachable", () => {
  assert.deepEqual(ask(["codeload.github.com", `/vercel/ai/tar.gz/${OLD}`], ["raw.githubusercontent.com", `/vercel/ai/${OLD}/content/a.mdx`],
    ["github.com", `/vercel/ai/archive/${OLD}.tar.gz`], ["github.com", "/other/repo"]), [200, 200, 200, 200]);
  assert.deepEqual(ask(["codeload.github.com", `/vercel/ai/tar.gz/${NEW}`], ["codeload.github.com", "/vercel/ai/tar.gz/refs/heads/main"], ["github.com", "/vercel/ai"],
    ["github.com", `/vercel/ai/commit/${OLD}`], ["github.com", `/vercel/ai/compare/${OLD}...main`], ["api.github.com", `/repos/vercel/ai/tarball/${OLD}`],
    ["codeload.github.com", `/vercel/ai/tar.gz/${OLD}/../refs/heads/main`], ["raw.githubusercontent.com", `/vercel/ai/${OLD}/../main/a`], ["raw.githubusercontent.com", `/vercel/ai/${OLD}/%2e%2e/main/a`]), Array(9).fill(403));
});
