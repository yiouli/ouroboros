// The broker and its tunnel, end to end with no network: envd and pixie-env are stand-ins, the box is this machine.
// What a box may ask, what envd is asked for it, what is launched, and which web pages answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as httpServer, get } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

test("every case has a project name of its own that envd takes", async () => {
  const { projectOf } = await import("./broker.mjs");
  const names = JSON.parse(readFileSync(join(HERE, "../cases.json"), "utf8")).map((c) => projectOf(c.id));
  for (const n of names) assert.match(n, /^[a-z][a-z0-9-]{0,30}$/);
  assert.equal(new Set(names).size, names.length);
});

test("a box launches and reaches its own project's environments, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-broker-")), PATH = process.env.PATH;
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=x", "-c", "user.email=x@example.invalid", ...a], { encoding: "utf8" }).trim();
  let stop, envd, web;
  try {
    // The box's checkout, with a change past the base; the broker's store already holds the base.
    const box = join(dir, "box"), state = join(dir, "state"), cache = join(dir, "cache"), port = 20000 + (process.pid % 20000);
    mkdirSync(box);
    git(box, "init", "-q", "-b", "main");
    writeFileSync(join(box, "Dockerfile"), "FROM debian\n");
    writeFileSync(join(box, "compose.env.yaml"), "x-env:\n  version: 1\n  project: theirs\nservices:\n  app:\n    build: .\n");
    writeFileSync(join(box, ".gitignore"), "*.log\n");
    git(box, "add", "-A"); git(box, "commit", "-qm", "base");
    const base = git(box, "rev-parse", "HEAD"), store = join(cache, "mirrors/c1/store.git");
    execFileSync("git", ["init", "-q", "--bare", store]);
    git(box, "push", "-q", store, "HEAD:refs/heads/base");
    writeFileSync(join(box, "new.txt"), "new\n"); writeFileSync(join(box, "x.log"), "ignored\n");

    // pixie-env: `token mint` answers a token, `ssh` starts the box's end of the tunnel here, or reads the box's Claude Code
    // token, and `secret` keeps what it is given.
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/pixie-env"), `#!/bin/sh\n[ "$1" = token ] && { echo '{"token":"limited"}'; echo "$@" > ${dir}/minted; exit; }\ncase "$*" in "ssh mine-0 "*boot*) echo 'no space left on "device"'; exit;; "ssh box "*printenv*) echo lent-value; exit;; "secret set"*) cat > ${dir}/secret; echo "$@" > ${dir}/secret-for; exit;; "secret rm"*) rm ${dir}/secret; exit;; esac\nexec node ${HERE}/box.mjs ${state} ${base} ${port}\n`);
    chmodSync(join(dir, "bin/pixie-env"), 0o755);
    process.env.PATH = `${dir}/bin:${PATH}`;
    // envd: keeps what it was asked.
    let busy = 0;
    const asked = [], envs = [], home = join(dir, "envd");
    mkdirSync(home);
    envd = createServer((s) => { let buf = ""; s.on("error", () => {}); s.on("data", (d) => { buf += d; for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.type === "hello") { asked.push(["token", m.token]); s.write('{"type":"hello_ok","principal":"p"}\n'); continue; }
      asked.push([m.method, m.params]);
      if (m.params?.argv?.[0] === "lost") continue;
      if (m.method === "env.wait" && busy++ === 0) { s.write(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "busy", message: "too many requests from this member; slow down" } }) + "\n"); continue; }
      if (m.method === "env.up" && !envs.some((e) => e.worktree === m.params.worktree)) envs.push({ id: `e${envs.length}`, slug: `mine-${envs.length}`, name: null, phase: "ready", worktree: m.params.worktree });
      if (m.method === "env.down") envs.splice(envs.findIndex((e) => e.id === m.params.env), 1);
      const result = m.method === "env.list" ? envs : m.method === "env.up" ? envs.find((e) => e.worktree === m.params.worktree)
        : m.method === "env.status" ? { slug: "mine-0", error: "compose up exited 1; its output stays on the env's host: read it with env_logs" } : {};
      s.write(JSON.stringify({ type: "res", id: m.id, ok: true, result }) + "\n");
    } }); }).listen(join(home, "envd.sock"));
    web = httpServer((q, r) => r.end(`page of ${q.headers.host}`)).listen(0, "127.0.0.1");
    await new Promise((r) => web.on("listening", r));

    const { startBroker } = await import("./broker.mjs");
    stop = await startBroker({ c: { id: "c1", repo: "o/r", base_sha: base }, box: "box", state, cache, envdHome: home, gateway: web.address().port, replyMs: 300, log() {} });
    assert.equal(readFileSync(join(dir, "secret"), "utf8"), "lent-value");
    assert.equal(readFileSync(join(dir, "secret-for"), "utf8"), "secret set CLAUDE_CODE_OAUTH_TOKEN --project bbprof-c1\n");
    assert.match(readFileSync(join(dir, "minted"), "utf8"), /--project bbprof-c1 .*--verbs agent/);
    for (let i = 0; i < 100 && !existsSync(join(state, "envd.sock")); i++) await new Promise((r) => setTimeout(r, 50));
    const ask = (method, params = {}) => new Promise((resolve) => {
      const s = connect(join(state, "envd.sock")); let buf = "";
      s.write(`{"type":"hello","token":"anything"}\n${JSON.stringify({ type: "req", id: 1, method, params })}\n`);
      s.on("data", (d) => { buf += d; const l = buf.split("\n").find((x) => x.includes('"res"') && x.endsWith("}")); if (l) { s.end(); resolve(JSON.parse(l)); } });
    });

    const up = await ask("env.up", { worktree: box, project: "someone-elses", public: true, hold: "9d" });
    assert.equal(up.ok, true, JSON.stringify(up));
    assert.equal(up.result.worktree, box, "the box sees its own path");
    const [, sent] = asked.find(([m]) => m === "env.up");
    assert.deepEqual(Object.keys(sent).sort(), ["project", "worktree"]);
    assert.equal(sent.project, "bbprof-c1");
    assert.deepEqual(readdirSync(sent.worktree).sort(), [".bench-proxy", ".git", ".gitignore", "Dockerfile", "compose.env.yaml", "new.txt"]);
    assert.match(readFileSync(join(sent.worktree, ".bench-proxy/1/Dockerfile"), "utf8"), /bench-filter/);
    assert.equal(readFileSync(join(box, "Dockerfile"), "utf8"), "FROM debian\n", "the box's own file is untouched");
    // A second launch leaves the files that didn't change in place: envd may still be reading them for the first.
    const layer = join(sent.worktree, ".bench-proxy/compose.yaml"), { ino, mtimeMs } = statSync(layer);
    writeFileSync(join(box, "new.txt"), "newer\n");
    assert.equal((await ask("env.up", { worktree: box })).ok, true);
    assert.equal(readFileSync(join(sent.worktree, "new.txt"), "utf8"), "newer\n");
    assert.deepEqual([statSync(layer).ino, statSync(layer).mtimeMs], [ino, mtimeMs]);
    assert.ok(asked.filter(([m]) => m === "token").every(([, t]) => t === "limited"));

    // What a signed-in person would read over ssh, or do with `pixie-env retry`.
    assert.equal((await ask("env.status", { env: "e0" })).result.error, 'compose up exited 1; its output ends: no space left on "device"');
    const before = asked.filter(([m]) => m === "env.up").length;
    assert.equal((await ask("admin.retry", { env: "mine-0" })).ok, true);
    assert.deepEqual(asked.filter(([m]) => m === "env.up").slice(before).map(([, p]) => p), [{ worktree: sent.worktree, project: "bbprof-c1" }]);
    assert.equal((await ask("admin.retry", { env: "other-1234" })).ok, false);

    for (const m of ["admin.tokenMint", "secret.set", "env.forward", "verifier.run"]) assert.equal((await ask(m, { name: "x" })).error.code, "forbidden", m);
    assert.equal((await ask("env.wait", { env: "e0" })).ok, true, "a call the service had no room for is made again");
    assert.match((await ask("env.exec", { env: "e0", service: "app", argv: ["lost"] })).error.message, /no reply/, "a command whose reply is lost ends");
    assert.equal(asked.filter(([m, q]) => m === "env.exec" && q.argv[0] === "lost").length, 1, "and is not run again");
    assert.equal((await ask("env.exec", { env: "e0", service: "app", argv: ["true"] })).ok, true);
    assert.deepEqual((await ask("secret.list")).result.names, ["CLAUDE_CODE_OAUTH_TOKEN"]);
    assert.equal((await ask("env.up", { worktree: "/etc" })).ok, false);

    // Two environments at once, no more.
    const third = [join(dir, "w2"), join(dir, "w3")];
    for (const w of third) git(box, "worktree", "add", "-q", "--detach", w);
    assert.equal((await ask("env.up", { worktree: third[0] })).ok, true);
    assert.match((await ask("env.up", { worktree: third[1] })).error.message, /2 environments at once/);

    const page = (host) => new Promise((r) => get({ host: "127.0.0.1", port, headers: { host } }, (res) => { let t = ""; res.on("data", (d) => (t += d)); res.on("end", () => r([res.statusCode, t])); }));
    assert.deepEqual(await page("app.mine-0.localhost:7480"), [200, "page of app.mine-0.localhost:7480"]);
    assert.equal((await page("app.other-1234.localhost:7480"))[0], 404);

    await stop(); stop = null;
    assert.equal(envs.length, 0, "the case's environments are taken down");
    assert.equal(existsSync(join(dir, "secret")), false, "and nothing stays stored");
    assert.deepEqual(readdirSync(join(cache, "mirrors/c1")).sort(), ["filter.json", "store.git"]);
  } finally {
    await stop?.(); envd?.close(); web?.close(); web?.closeAllConnections?.();
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});
