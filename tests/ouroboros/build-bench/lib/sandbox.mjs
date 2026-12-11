// The per-case sandbox: a checkout at the PR's base, an internal Docker network with no route out,
// a mitmproxy container that is the network's only exit, refuses the case's repository and hides
// the releases of the project's own packages made after the base (see lib/packages.mjs), and the
// agent container on that network with the host's Claude Code binary mounted read-only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, chmodSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_IMAGE = "ob-build-bench-agent:1";
// mitmproxy pinned by digest (11.x); its entrypoint runs as the owner of the mounted confdir.
export const PROXY_IMAGE = "mitmproxy/mitmproxy@sha256:0d7b2a14b4a71a908cd6f31b8f50e29bbc5c8720fe6caa706acf782da558e5c7";

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 << 20, ...opts });
const docker = (...args) => sh("docker", args);
const quiet = (...args) => spawnSync("docker", args, { stdio: "ignore" });

/**
 * Builds the agent image when it is missing (or when asked to). Another bench builds the same
 * Dockerfile under its own tag, with its own build args (hello-bench needs a newer Node).
 */
export function ensureImages(benchDir, rebuild, { image = AGENT_IMAGE, buildArgs = {} } = {}) {
  const sandboxDir = join(dirname(fileURLToPath(import.meta.url)), "../sandbox");
  const have = spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0;
  if (!have || rebuild) {
    console.log(`building ${image} ...`);
    execFileSync("docker", ["build", "-t", image, ...Object.entries(buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
      "-f", join(sandboxDir, "agent.Dockerfile"), sandboxDir], { stdio: "inherit" });
  }
  if (spawnSync("docker", ["image", "inspect", PROXY_IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["pull", PROXY_IMAGE], { stdio: "inherit" });
  }
}

/**
 * A git checkout of the case's repo at base_sha, with no remote and no history past the base. The
 * fetched base is cached (one shallow clone per case) and cloned fresh for each run.
 */
export function checkout(c, cacheDir, dest, depth) {
  const cache = join(cacheDir, "repos", `${c.id}.git`);
  if (!existsSync(join(cache, "HEAD"))) {
    mkdirSync(cache, { recursive: true });
    sh("git", ["init", "-q", "--bare", cache]);
    sh("git", ["-C", cache, "fetch", "-q", `--depth=${depth}`, `https://github.com/${c.repo}.git`, `${c.base_sha}:refs/heads/eval-base`], { stdio: "inherit" });
  }
  rmSync(dest, { recursive: true, force: true });
  sh("git", ["clone", "-q", "--no-hardlinks", "-b", "eval-base", cache, dest]);
  sh("git", ["-C", dest, "remote", "remove", "origin"]);
  sh("git", ["-C", dest, "reflog", "expire", "--expire=now", "--all"]);
  const head = sh("git", ["-C", dest, "rev-parse", "HEAD"]).trim();
  if (head !== c.base_sha) throw new Error(`${c.id}: checkout at ${head}, expected ${c.base_sha}`);
  // Who commits in the box: a fixed eval identity, so the agent's commits do not need one.
  sh("git", ["-C", dest, "config", "user.name", "Eval Agent"]);
  sh("git", ["-C", dest, "config", "user.email", "eval-agent@example.invalid"]);
}

/**
 * Starts proxy and agent for one case. `packages` is the proxy's view of the project's own releases
 * (packagesAt). By default the proxy refuses the case's repo; `blockRepos` overrides that ([] blocks
 * none). `image`, `work` ([host, box]: the checkout by default), `mounts` ([host, box, "ro"?]) and `env`
 * shape the agent box; /opt/bench is the bench's own sandbox folder (`benchDir`/sandbox). Returns
 * names and a stop() that removes all of it.
 */
export function start({ c, tag, runDir, cacheDir, benchDir, memory, cpus, packages, blockRepos = [c.repo], image = AGENT_IMAGE,
  work = [join(runDir, "repo"), "/work/repo"], mounts = [], env = {} }) {
  const net = `obb-${tag}`, proxy = `obb-${tag}-proxy`, agent = `obb-${tag}-agent`;
  const certs = join(cacheDir, "mitm");
  const logs = join(runDir, "proxy");
  mkdirSync(certs, { recursive: true });
  mkdirSync(logs, { recursive: true });
  chmodSync(logs, 0o777);
  // The proxy's configuration sits beside the run, out of the agent's reach (only repo/ is mounted).
  const config = join(runDir, "proxy-config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "packages.json"), JSON.stringify(packages ?? {}));
  const stop = () => { quiet("rm", "-f", agent, proxy); quiet("network", "rm", net); };
  stop();
  try { return launch(); } catch (e) { stop(); throw e; }

  function launch() {
  docker("network", "create", "--internal", net);
  docker("run", "-d", "--name", proxy, "--network", "bridge",
    "-e", `BLOCK_REPOS=${blockRepos.join(",")}`,
    "-v", `${certs}:/home/mitmproxy/.mitmproxy`,
    "-v", `${join(benchDir, "sandbox/proxy")}:/addon:ro`,
    "-v", `${logs}:/logs`,
    "-v", `${config}:/config:ro`,
    PROXY_IMAGE, "mitmdump", "-q", "-s", "/addon/repo_block.py", "-s", "/addon/pkg_block.py", "--listen-port", "8080",
    "--set", "block_global=false", "--set", "connection_strategy=lazy");
  docker("network", "connect", "--alias", "proxy", net, proxy);
  const ca = join(certs, "mitmproxy-ca-cert.pem");
  for (let i = 0; i < 360 && !existsSync(ca); i++) sh("sleep", ["0.5"]);
  if (!existsSync(ca)) throw new Error("mitmproxy did not write its CA certificate");
  // The CA can be there from an earlier run before the proxy listens: wait for the port itself. On a loaded machine
  // mitmproxy took 117 s to listen (2026-12-01), so both waits allow 3 minutes.
  const listening = () => spawnSync("docker", ["exec", proxy, "python3", "-c",
    "import socket; socket.create_connection(('127.0.0.1', 8080), 1)"], { stdio: "ignore" }).status === 0;
  for (let i = 0; i < 360 && !listening(); i++) sh("sleep", ["0.5"]);
  if (!listening()) throw new Error("mitmproxy is not listening on 8080");

  const claudeBin = realpathSync(sh("bash", ["-lc", "command -v claude"]).trim());
  const proxyUrl = "http://proxy:8080";
  docker("run", "-d", "--name", agent, "--network", net, "--hostname", "sandbox",
    "--memory", memory, "--cpus", String(cpus), "--pids-limit", "4096",
    ...["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].flatMap((k) => ["-e", `${k}=${proxyUrl}`]),
    "-e", "NO_PROXY=localhost,127.0.0.1,::1", "-e", "no_proxy=localhost,127.0.0.1,::1",
    "-v", `${work[0]}:${work[1]}`,
    "-v", `${claudeBin}:/usr/local/bin/claude:ro`,
    "-v", `${ca}:/usr/local/share/ca-certificates/mitm.crt:ro`,
    "-v", `${join(benchDir, "sandbox")}:/opt/bench:ro`,
    ...mounts.flatMap(([from, to, mode]) => ["-v", `${from}:${to}${mode ? `:${mode}` : ""}`]),
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image);
  docker("exec", "-u", "root", agent, "update-ca-certificates");
  return { net, proxy, agent, stop };
  }
}

/**
 * Processes in the box other than its init, Claude Code itself, the probe and any whose command line
 * matches `ignore` (a plugin's own tool servers): what the agent left running.
 */
export function strayProcesses(agent, ignore = null) {
  let out = "";
  try { out = docker("exec", agent, "ps", "-eo", "pid=,ppid=,args="); } catch { return []; }
  return out.split("\n").map((l) => l.trim()).filter(Boolean)
    .map((l) => { const [pid, ppid, ...a] = l.split(/\s+/); return { pid: +pid, ppid: +ppid, args: a.join(" ") }; })
    // zombies (<defunct>) are finished and waiting only to be reaped: not work
    .filter((p) => p.pid !== 1 && !/^(\/usr\/local\/bin\/)?claude(\s|$)/.test(p.args) && !/^ps -eo/.test(p.args) && !/<defunct>$/.test(p.args))
    .filter((p) => !ignore || !ignore.test(p.args));
}

/** Copies a path out of the box; returns false when it is not there. */
export function copyOut(agent, from, to) {
  return spawnSync("docker", ["cp", `${agent}:${from}`, to], { stdio: "ignore" }).status === 0;
}
