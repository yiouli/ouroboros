// Lets one case's session launch its project's environment. The box has no sign-in: its pixie-env and its web requests
// reach this broker, on this machine, through a tunnel (box.mjs), and the broker does for it only what one project's
// own environments need. For each running case it:
//   - calls envd with a token limited to the case's own project, which holds nothing else; the token never enters the box;
//   - launches from a copy it makes here of the box's worktree, with the filter put in (filter.py), so the box never
//     names a folder of this machine and the environment never sees more of the network than the box does;
//   - forwards web requests to the case's own environments and nowhere else;
//   - lends the case the Claude Code token the bench's own sessions run on, as a secret stored for the case's project
//     while the case runs, for a project that itself runs Claude Code; no other secret is there;
//   - keeps the case to MAX_ENVS environments, and takes them all down at the end.
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mux } from "./mux.mjs";
import { filterCa } from "./ca.mjs";
import { baseTime, ownCommits, packagesAt } from "../lib/packages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_ENVS = 2;
// What a box may ask, and the parameters passed on. env.up is made from scratch below.
const ENV = ["env"];
const ALLOWED = {
  "env.list": [], "env.status": ENV, "env.wait": [...ENV, "until", "timeoutSeconds"], "env.logs": [...ENV, "service", "since", "tail", "grep"],
  "env.exec": [...ENV, "service", "argv", "timeoutSeconds"], "env.sql": [...ENV, "service", "db", "query", "write"], "env.rebuild": [...ENV, "services"],
  "env.resetData": ENV, "env.sleep": ENV, "env.down": ENV, "env.extend": [...ENV, "hours"],
};
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The reply, or an error after ms. The service ends a command after 2 minutes, but envd waits about 17 for a reply that a
 * dropped connection lost, and the service meanwhile puts the environment to sleep as unused. */
function within(reply, ms) {
  let timer;
  return Promise.race([reply, new Promise((_, no) => { timer = setTimeout(() => no(new Refused("internal", `no reply from the service in ${ms / 1000} s; the command may have run`)), ms); })]).finally(() => clearTimeout(timer));
}
/** A case's project on Pixie: a name of at most 31 characters. */
export const projectOf = (id) => `bbprof-${id}`.slice(0, 31);
class Refused extends Error { constructor(code, message) { super(message); this.code = code; } }

/** envd's socket, one request at a time or many: call(method, params, onProgress). */
function envd(sock, token) {
  const s = connect(sock), waiting = new Map();
  let id = 0, buf = "";
  s.write(JSON.stringify({ type: "hello", token, client: "cli", version: 1 }) + "\n");
  s.setEncoding("utf8");
  s.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      const w = waiting.get(m.id);
      if (m.type === "progress") w?.progress?.(m);
      else if (m.type === "res" && w) { waiting.delete(m.id); if (m.ok) w.resolve(m.result); else w.reject(new Refused(m.error.code, m.error.message)); }
    }
  });
  const fail = () => { for (const w of waiting.values()) w.reject(new Refused("internal", "envd closed the connection")); waiting.clear(); };
  s.on("close", fail); s.on("error", fail);
  return { call: (method, params, progress) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject, progress }); s.write(JSON.stringify({ type: "req", id, method, params }) + "\n"); }), close: () => s.destroy() };
}

/**
 * Starts the broker of one case. c: the case (id, repo, base_sha). box: the hosted environment its box runs in.
 * state: envd's state folder in the box.
 * Resolves with stop(), which takes the case's environments down.
 */
export async function startBroker({ c, box, state, log, cache = join(homedir(), ".cache/ob-build-bench"), envdHome = join(homedir(), ".pixie-env"), gateway = 7480, replyMs = 150_000 }) {
  const project = projectOf(c.id);
  const token = JSON.parse((await run("pixie-env", ["token", "mint", "--principal", project, "--project", project, "--envs", "all", "--verbs", "agent", "--ttl", "24"])).stdout).token;
  const api = () => envd(join(envdHome, "envd.sock"), token);

  // The case's files on this machine: one git store for the case, kept between runs because envd sends each launch as
  // the difference from the last, and a checkout for each worktree the box launches from, removed at the end.
  const dir = join(cache, "mirrors", c.id), store = join(dir, "store.git"), stamp = `${Date.now()}`;
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  const git = async (cwd, args) => (await run("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "user.name=build-bench", "-c", "user.email=build-bench@example.invalid", ...args], { env: gitEnv, maxBuffer: 256 << 20 })).stdout.trim();
  mkdirSync(dir, { recursive: true });
  // Checkouts a runner that was stopped part way left behind.
  for (const d of readdirSync(dir)) if (/^\d+-\d+$/.test(d)) rmSync(join(dir, d), { recursive: true, force: true });
  // A damaged store is made again: envd would send the damage on, and every launch would be refused.
  for (let i = 1; ; i++) {
    if (!existsSync(store)) { execFileSync("git", ["init", "-q", "--bare", store], { env: gitEnv }); await git(store, ["config", "gc.auto", "0"]); }
    await git(store, ["worktree", "prune"]);
    try {
      await git(store, ["cat-file", "-e", `${c.base_sha}^{commit}`]).catch(() => git(store, ["fetch", "-q", "--depth=1", `https://github.com/${c.repo}.git`, c.base_sha]));
      const packs = join(store, "objects/pack");
      for (const f of readdirSync(packs)) if (f.endsWith(".idx")) await git(store, ["verify-pack", join(packs, f)]);
      break;
    } catch (e) {
      if (i >= 3) throw e;
      log(`this machine's copy of ${c.repo} is not whole, getting it again: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
      rmSync(store, { recursive: true, force: true });
    }
  }
  const cfg = join(dir, "filter.json");
  writeFileSync(cfg, JSON.stringify({ project, repo: c.repo, packages: { ...(await packagesAt(c, baseTime(store, c.base_sha))), own_commits: ownCommits(store, c.base_sha) }, ca_dir: filterCa(cache) }));

  // Straight from the box into the store: the value is never read here.
  const LENT = "CLAUDE_CODE_OAUTH_TOKEN";
  await run("bash", ["-c", `set -o pipefail; pixie-env ssh "$1" -- 'docker exec "$(docker ps -q --filter label=com.docker.compose.service=ob)" printenv ${LENT}' | tr -d '\\n' | pixie-env secret set ${LENT} --project "$2" >/dev/null`, "-", box, project], { timeout: 120_000 })
    .catch(() => { throw new Error(`${LENT} could not be stored for ${project}`); });

  const copies = new Map(); // the box's worktree -> its copy here
  const toBox = (v) => { let t = JSON.stringify(v); for (const [there, here] of copies) t = t.replaceAll(here.path, there); return JSON.parse(t); };
  const locks = new Map(); // pixie-env lock's turns, which only this case's own runs take: a turn not asked for again in a minute is over
  let tunnel = null, stopped = false, queue = Promise.resolve();

  /** Brings the copy of a box's worktree up to date, with the filter in it. */
  async function sync(worktree) {
    if (!tunnel) throw new Refused("busy", "the connection to envd is starting again: try once more");
    const s = tunnel.open("pack");
    s.write(JSON.stringify({ worktree }) + "\n");
    const bytes = [];
    for await (const d of s) bytes.push(d);
    const all = Buffer.concat(bytes), cut = all.indexOf(10);
    if (cut < 0) throw new Refused("busy", "the connection to envd broke: try once more");
    const head = JSON.parse(all.subarray(0, cut).toString());
    if (head.error) throw new Refused("invalid", head.error);
    if (!/^[0-9a-f]{40}$/.test(head.tree)) throw new Refused("invalid", "no tree");
    const pack = all.subarray(cut + 1);
    if (pack.length) {
      const unpack = spawn("git", ["-C", store, "index-pack", "--stdin", "--strict"], { env: gitEnv, stdio: ["pipe", "ignore", "pipe"] });
      let err = ""; unpack.stderr.on("data", (d) => (err += d)); unpack.stdin.on("error", () => {});
      unpack.stdin.end(pack);
      if (await new Promise((r) => unpack.on("close", r))) throw new Refused("invalid", `the worktree did not arrive whole: ${err.slice(0, 300)}`);
    }
    // The filter goes in a checkout nothing launches from. The launched copy then changes only in the files that differ:
    // envd may still be reading it for an earlier launch.
    const stage = join(dir, `${stamp}-0`);
    if (!existsSync(stage)) await git(store, ["worktree", "add", "-q", "-f", "--detach", stage, c.base_sha]);
    await git(stage, ["read-tree", "--reset", "-u", head.tree]);
    await git(stage, ["clean", "-qffdx"]);
    await run("python3", ["-I", join(HERE, "filter.py"), stage, cfg]).catch((e) => { throw new Refused("invalid", String(e.stderr || e.message).trim()); });
    await git(stage, ["add", "-A", "-f"]);
    const filtered = await git(stage, ["write-tree"]);
    let copy = copies.get(head.top);
    if (!copy) {
      const n = copies.size + 1;
      copy = { path: join(dir, `${stamp}-${n}`) };
      // The environment's address starts with the branch's name.
      await git(store, ["worktree", "add", "-q", "-f", "-B", n === 1 ? project : `${project}-${n}`, copy.path, c.base_sha]);
      copies.set(head.top, copy);
    }
    await git(copy.path, ["read-tree", "--reset", "-u", filtered]);
    // On top of the launch before it: envd sends each launch as the difference from the last.
    await git(copy.path, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "launch"]);
    return copy.path;
  }

  // A failed start's reason is only in a file on the environment's own machine, where a signed-in person reads it over
  // ssh and the box can't: it is put in place of the words that say where it is.
  const STAYS = "its output stays on the env's host: read it with env_logs";
  async function explain(v) {
    if (Array.isArray(v)) return Promise.all(v.map(explain));
    const text = JSON.stringify(v ?? null);
    if (!v?.slug || !text.includes(STAYS)) return v;
    const read = `f=$(ls -t ~/pixie/*/compiled/boot/*.log | head -1); tail -c 200000 "$f" | grep -vE ' (Extracting|Downloading|Pulling|Waiting|Verifying Checksum|Download complete|Pull complete)' | tail -n 15`;
    const out = await run("pixie-env", ["ssh", v.slug, "--", read], { timeout: 60_000 }).then((r) => r.stdout.trim().slice(-3000), () => "");
    return out ? JSON.parse(text.replaceAll(STAYS, () => JSON.stringify(`its output ends: ${out}`).slice(1, -1))) : v;
  }

  const live = async (e) => (await e.call("env.list", {})).filter((x) => !/^destroy/.test(x.phase));
  async function up(e, p, progress) {
    // One at a time: two launches of one worktree would share its copy.
    const mine = queue.then(() => sync(p.worktree)); queue = mine.catch(() => {});
    const worktree = await mine;
    const params = { worktree, project, ...Object.fromEntries(["name", "waitSeconds", "services"].filter((k) => p[k] !== undefined).map((k) => [k, p[k]])) };
    const have = await live(e);
    if (have.length >= MAX_ENVS && !have.some((x) => x.worktree === worktree && (x.name ?? undefined) === p.name))
      throw new Refused("invalid", `this project may have ${MAX_ENVS} environments at once: take one down first (${have.map((x) => x.slug).join(", ")})`);
    // At the plan's limit the launch waits here for another case's environment to end, as the bench's own cases do.
    for (let i = 0; ; i++) {
      try { return await e.call("env.up", params, progress); } catch (err) {
        if (i >= 30 || stopped || !/environments at once|vCPU limit|too many requests/.test(err.message)) throw err;
        log(`waiting for an environment: ${err.message.slice(0, 160)}`);
        progress({ phase: "queued", message: "waiting for capacity" });
        await sleep(60_000);
      }
    }
  }

  /** One connection of the box's pixie-env. */
  function serveApi(s) {
    const e = api(), say = (m) => { if (!s.destroyed && !s.writableEnded) s.write(JSON.stringify(m) + "\n"); };
    let buf = "";
    s.on("close", () => e.close()); s.on("end", () => { s.end(); e.close(); });
    s.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === "hello") { say({ type: "hello_ok", principal: project }); continue; }
        if (m.type !== "req") continue;
        const p = m.params ?? {}, progress = (x) => say({ type: "progress", id: m.id, phase: x.phase, message: toBox(x.message ?? "") });
        answer(e, m.method, p, progress).then(explain).then(
          (result) => { if (/^env\.(up|down|rebuild)$/.test(m.method)) log(`${m.method} ok`); say({ type: "res", id: m.id, ok: true, result: toBox(result ?? null) }); },
          (err) => { log(`${m.method} refused: ${err.message.slice(0, 300)}`); say({ type: "res", id: m.id, ok: false, error: { code: err.code ?? "internal", message: toBox(err.message) } }); });
      }
    });
  }
  async function answer(e, method, p, progress) {
    if (method === "env.up") return up(e, p, progress);
    if (method === "secret.list") return { project, names: [LENT] };
    if (method === "lock.ask") {
      const held = locks.get(p.name), free = !held || held.holder === p.holder || Date.now() - held.at > 60_000;
      if (free) locks.set(p.name, { holder: p.holder, machine: p.machine, since: held?.holder === p.holder ? held.since : Date.now(), at: Date.now() });
      return { project, held: free, holder: free ? null : { machine: held.machine, since: held.since }, ahead: free ? 0 : 1 };
    }
    if (method === "lock.release") { if (locks.get(p.name)?.holder === p.holder) locks.delete(p.name); return { project }; }
    if (method === "env.status" && !p.env) {
      const copy = [...copies].find(([there]) => `${p.worktree}/`.startsWith(`${there}/`))?.[1];
      if (!copy) throw new Refused("not_found", "no env for this worktree; run env_up");
      return e.call(method, { worktree: copy.path });
    }
    if (method === "admin.retry") {
      const x = (await live(e)).find((y) => y.id === p.env || y.slug === p.env);
      if (!x) throw new Refused("not_found", `no env ${p.env}`);
      return e.call("env.up", { worktree: x.worktree, project, ...(x.name ? { name: x.name } : {}) }, progress);
    }
    if (!Object.hasOwn(ALLOWED, method)) throw new Refused("forbidden", `this token may not call ${method}`);
    // The service limits its member's request rate, which the bench's cases reach together.
    for (let i = 0; ; i++) {
      const reply = e.call(method, Object.fromEntries(ALLOWED[method].filter((k) => p[k] !== undefined).map((k) => [k, p[k]])), progress);
      try { return await (method === "env.exec" ? within(reply, replyMs) : reply); } catch (err) {
        if (i >= 10 || stopped || !/too many requests/.test(err.message)) throw err;
        await sleep(3000 * (1 + Math.random()));
      }
    }
  }

  // The web pages of the case's environments, by the Host header of each request.
  const control = api();
  let hosts = { at: 0, slugs: [] };
  async function mine(host) {
    const slug = /(?:^|\.)([a-z0-9-]+)\.localhost(?::\d+)?$/i.exec(host ?? "")?.[1]?.toLowerCase();
    if (slug && !hosts.slugs.includes(slug) && Date.now() - hosts.at > 1000) hosts = { at: Date.now(), slugs: (await live(control).catch(() => [])).map((x) => x.slug) };
    return !!slug && hosts.slugs.includes(slug);
  }
  const web = createServer(async (req, res) => {
    if (!(await mine(req.headers.host))) { res.writeHead(404); return res.end(`no environment serves ${req.headers.host}\n`); }
    const up = request({ host: "127.0.0.1", port: gateway, method: req.method, path: req.url, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.statusMessage, r.rawHeaders); r.pipe(res); });
    up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end(`${e.message}\n`); });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  web.on("upgrade", async (req, s, head) => {
    if (!(await mine(req.headers.host))) return s.end("HTTP/1.1 404 Not Found\r\n\r\n");
    const up = connect(gateway, "127.0.0.1", () => {
      const h = []; for (let i = 0; i < req.rawHeaders.length; i += 2) h.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${h.join("\r\n")}\r\n\r\n`); up.write(head); s.pipe(up).pipe(s);
    });
    up.on("error", () => s.destroy()); s.on("error", () => up.destroy()); s.on("close", () => up.destroy());
  });
  web.on("clientError", (_e, s) => s.destroy());

  // The tunnel, started again whenever it breaks: a session may kill its end while it cleans up processes.
  let child = null, connected;
  const first = new Promise((r) => (connected = r));
  async function keep() {
    let said = false;
    while (!stopped) {
      const at = Date.now(), inBox = `node /repo/tests/ouroboros/build-bench/environment/box.mjs ${state} ${c.base_sha}`;
      child = spawn("pixie-env", ["ssh", box, "--", `exec docker exec -i "$(docker ps -q --filter label=com.docker.compose.service=ob)" ${inBox}`], { stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.on("data", (d) => log(`tunnel: ${String(d).trim().slice(0, 300)}`));
      tunnel = mux(child.stdout, child.stdin, { odd: false, onOpen: (kind, s) => {
        if (kind === "api") serveApi(s); else if (kind === "web") { s.setTimeout ??= () => s; s.setNoDelay ??= () => s; s.setKeepAlive ??= () => s; web.emit("connection", s); } else s.destroy(); } });
      connected();
      const code = await new Promise((r) => { child.on("close", r); child.on("error", r); });
      tunnel.close(); tunnel = null;
      // Said once for each time it had worked, so a box that is gone doesn't fill the log.
      if (!stopped) { const worked = Date.now() - at > 30_000; if (worked || !said) log(`the tunnel ended (${code}), starting it again`); said = !worked; await sleep(2000); }
    }
  }
  keep();
  await first;
  log(`broker ready: project ${project}`);
  return async function stop() {
    stopped = true;
    child?.kill();
    const e = api();
    for (const x of await live(e).catch(() => [])) await e.call("env.down", { env: x.id }).then(() => log(`${x.slug} taken down`), (err) => log(`${x.slug} not taken down: ${err.message}`));
    await run("pixie-env", ["secret", "rm", LENT, "--project", project]).catch((err) => log(`${LENT} still stored for ${project}: ${String(err.stderr).trim()}`));
    e.close(); control.close();
    for (const path of [join(dir, `${stamp}-0`), ...[...copies.values()].map((x) => x.path)]) rmSync(path, { recursive: true, force: true });
    await git(store, ["worktree", "prune"]).catch(() => {});
  };
}
