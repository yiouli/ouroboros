// A case's own origin: a bare copy of its checkout, holding nothing past the base, served to git over HTTP on a local
// port. The checkout's origin keeps the project's real address, and the case's proxy sends git's requests for it here
// (sandbox/proxy/repo_block.py), so a session can push, open a pull request with the stand-in gh and merge it.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_GH = join(dirname(fileURLToPath(import.meta.url)), "../../lib/fake-gh.mjs");

/** Gives checkout (on main) an origin at bare, and serves it. Resolves with the port. */
export async function serveOrigin({ checkout, bare, repo }) {
  const git = (...a) => execFileSync("git", a, { stdio: ["ignore", "pipe", "pipe"] });
  git("clone", "-q", "--bare", checkout, bare);
  git("-C", bare, "config", "http.receivepack", "true");
  git("-C", bare, "config", "receive.shallowUpdate", "true");
  git("-C", bare, "remote", "remove", "origin");
  git("-C", checkout, "remote", "add", "origin", `https://github.com/${repo}.git`);
  git("-C", checkout, "update-ref", "refs/remotes/origin/main", "main");
  git("-C", checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("-C", checkout, "branch", "-q", "--set-upstream-to", "origin/main", "main");
  const server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url, "http://origin");
    const p = spawn("git", ["http-backend"], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, GIT_PROJECT_ROOT: bare, GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers["content-type"] ?? "", REMOTE_ADDR: "127.0.0.1",
      ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}), ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: req.headers["git-protocol"] } : {}) } });
    p.stdin.on("error", () => {});
    req.pipe(p.stdin);
    // The backend answers as a CGI program does: header lines, a blank line, the body.
    let head = Buffer.alloc(0), started = false;
    p.stdout.on("data", (d) => {
      if (started) { res.write(d); return; }
      head = Buffer.concat([head, d]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      started = true;
      const headers = head.subarray(0, end).toString().split("\r\n").map((l) => l.split(/:\s*/, 2));
      res.writeHead(parseInt(headers.find(([k]) => /^status$/i.test(k))?.[1] ?? "200"), Object.fromEntries(headers.filter(([k]) => !/^status$/i.test(k))));
      res.write(head.subarray(end + 4));
    });
    p.on("close", () => res.end());
  });
  server.unref();
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
}

/** The stand-in gh, as a program in bin: it keeps the case's pull requests and issues in state, and lets them merge. */
export function standInGh({ bin, state, repo }) {
  mkdirSync(bin, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "gh-approved"), "");
  copyFileSync(FAKE_GH, join(state, "gh.mjs"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nOB_FAKE_GH_LOG=${state}/gh.jsonl OB_FAKE_GH_LIFECYCLE=1 OB_FAKE_GH_REPO=${repo} exec node ${state}/gh.mjs "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
}
