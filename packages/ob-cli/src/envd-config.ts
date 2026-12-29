/**
 * `ob envd project` and `ob envd restart` (docs/ob-hello, "envd's config"): writes or updates one project entry of
 * envd's machine config, `~/.pixie-env/config.yaml` (`$PIXIE_ENV_HOME/config.yaml` when set, as envd reads it),
 * keeping every other line and comment, then restarts envd, all under a lock on the config file, since envd reads its
 * config when it starts and two writers would lose each other's entry.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isSeq, parseDocument, type Document } from "yaml";
import { answering as answersOn, restartBackground, sleep, userSystemd } from "./envd-background.js";
import { withFileLock } from "./lock.js";

export const ENVD_USAGE = `ob envd project <name> --repo <checkout> --spec <file> [--runtime local-compose]
                [--runtimes-from <project>]
                              write or update one project entry of envd's config (~/.pixie-env/config.yaml, or
                              $PIXIE_ENV_HOME/config.yaml) under a lock on that file, keeping every other line, then restart
                              envd under the same lock; a relative --spec is read from the checkout;
                              --runtime adds that runtime to the entry's runtimes.allowed and makes it the default;
                              --runtimes-from copies that project's runtimes; with neither, an existing entry keeps its own;
                              exit 0 written and envd answering, 1 refused, 3 written but no user service to restart
ob envd restart               restart envd's user service (on Linux with no user systemd, envd
                              in the background) under the lock on envd's config and wait up to 30 s for its socket;
                              exit 0 answering, 1 not answering, 3 no user service installed`;

/** The engineer's home: $HOME as this process holds it, which a scratch HOME replaces, else the OS's. */
const home = (env: NodeJS.ProcessEnv = process.env): string => env.HOME || homedir();
/** envd's state folder, where envd itself reads it. */
const stateDir = (env: NodeJS.ProcessEnv = process.env): string => env.PIXIE_ENV_HOME ?? join(home(env), ".pixie-env");
/** envd's config file, where envd itself reads it. */
export const envdConfigPath = (env: NodeJS.ProcessEnv = process.env): string => join(stateDir(env), "config.yaml");

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RUNTIMES = ["local-compose"];
/** envd's phases while an environment is coming up (packages/envd/src/protocol/types.ts). */
const STARTING = /^\S+\s+(requested|provisioning|syncing|building|starting|seeding|waking)\s/m;
const IDLE_WAIT_MS = 10 * 60_000;
const SOCKET_WAIT_MS = 30_000;

interface Io { out: (s: string) => void; err: (s: string) => void }

const scalar = (x: unknown): string => String((x as { value?: unknown })?.value ?? x);

/** Adds a value to the list at a path, creating the list, unless it already holds the value. */
function addTo(doc: Document, path: string[], value: string): void {
  const seq = doc.getIn(path, true);
  if (isSeq(seq)) { if (!seq.items.some((x) => scalar(x) === value)) seq.add(doc.createNode(value)); }
  else doc.setIn(path, doc.createNode([value]));
}

/** What envd loads for an entry, as one comparable string. */
const loaded = (doc: Document, name: string): string => JSON.stringify(doc.getIn(["projects", name]) ?? null);

/** The user service's unit file, which `pixie-env install-service` writes. */
const unitFile = (): string => process.platform === "darwin" ? join(home(), "Library/LaunchAgents/com.pixie.envd.plist") : join(home(), ".config/systemd/user/pixie-envd.service");

/** Whether envd answers on its socket. */
const answering = (): boolean => answersOn(stateDir());

/** Waits, up to ten minutes, while `pixie-env ls` shows an environment coming up, so a restart never cuts one off. */
function waitForIdle(io: Io): void {
  const end = Date.now() + IDLE_WAIT_MS;
  let told = false;
  for (;;) {
    const ls = spawnSync("pixie-env", ["ls"], { encoding: "utf8", timeout: 30_000 });
    if (ls.status !== 0 || !STARTING.test(ls.stdout ?? "") || Date.now() >= end) return;
    if (!told) { io.err("ob: waiting for an environment that is coming up before restarting envd"); told = true; }
    sleep(5_000);
  }
}

/** Restarts envd's user service and waits for its socket; the caller holds the lock on envd's config. 0 answering, 1 not, 3 no service. */
function restartService(io: Io): 0 | 1 | 3 {
  if (!existsSync(unitFile())) { io.err(`ob: envd has no user service on this machine (${unitFile()}); run pixie-env install-service to install it`); return 3; }
  if (process.platform !== "darwin" && !userSystemd()) {
    // A container or WSL without systemd: envd runs in the background from the unit's start line.
    try { restartBackground(unitFile()); } catch (e) { io.err(`ob: restarting envd in the background failed: ${(e as Error).message}`); return 1; }
  } else {
    const r = process.platform === "darwin"
      ? spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 0}/com.pixie.envd`], { encoding: "utf8" })
      : spawnSync("systemctl", ["--user", "restart", "pixie-envd"], { encoding: "utf8" });
    if (r.status !== 0) { io.err(`ob: restarting envd's user service failed: ${(r.stderr || r.error?.message || "").trim()}`); return 1; }
  }
  const end = Date.now() + SOCKET_WAIT_MS;
  while (!answering()) {
    if (Date.now() >= end) { io.err(`ob: envd restarted but does not answer on ${join(stateDir(), "envd.sock")} after ${SOCKET_WAIT_MS / 1000} s`); return 1; }
    sleep(500);
  }
  return 0;
}

/** Runs `fn` holding this machine's lock on envd's config, so two writes or restarts never overlap. */
const withConfigLock = <T>(fn: () => T): T => {
  mkdirSync(dirname(envdConfigPath()), { recursive: true });
  return withFileLock(`${envdConfigPath()}.lock`, 120_000, "envd's config", fn);
};

/** `ob envd project ...` and `ob envd restart`; returns the exit code: 0 done, 1 refused or not answering, 3 no user service, 64 usage. */
export function envdCommand(cmd: string | undefined, rest: string[], io: Io): number {
  const usage = () => { io.err(ENVD_USAGE); return 64; };
  if (cmd === "restart") {
    if (rest.length) return usage();
    return withConfigLock(() => {
      const code = restartService(io);
      if (code === 0) io.out("envd restarted and answering");
      return code;
    });
  }
  if (cmd !== "project") return usage();
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--repo" || a === "--spec" || a === "--runtimes-from" || a === "--runtime") {
      const v = rest[++i];
      if (!v) return usage();
      flags[a.slice(2)] = v;
    } else positional.push(a);
  }
  const name = positional[0];
  if (positional.length !== 1 || !name || !PROJECT_NAME.test(name) || !flags.repo || !flags.spec) return usage();
  if (flags.runtime !== undefined && !RUNTIMES.includes(flags.runtime)) return usage();
  const checkout = resolve(flags.repo);
  const spec = resolve(checkout, flags.spec);
  if (!existsSync(spec)) { io.err(`ob: the spec ${spec} does not exist`); return 1; }
  const file = envdConfigPath();
  return withConfigLock(() => {
    const doc = parseDocument(existsSync(file) ? readFileSync(file, "utf8") : "");
    if (doc.errors.length) { io.err(`ob: ${file} is not valid YAML: ${doc.errors[0]!.message}`); return 1; }
    // That shape makes the whole machine a hosted client; connect rewrites it with a hosted block, beside which local projects sit.
    if (doc.get("mode") === "client") { io.err(`ob: ${file} is in the older mode: client shape, which holds no local project; run pixie-env connect <address> to rewrite it with a hosted block, then run this again`); return 1; }
    if (doc.contents === null) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
    const had = doc.getIn(["projects", name]) !== undefined;
    const before = loaded(doc, name);
    const from = flags["runtimes-from"];
    let runtimes: unknown;
    if (from !== undefined) {
      runtimes = doc.getIn(["projects", from, "runtimes"], true);
      if (runtimes === undefined) { io.err(`ob: ${file} has no project ${from} with runtimes to copy`); return 1; }
    }
    doc.setIn(["projects", name, "repo"], checkout);
    doc.setIn(["projects", name, "spec"], spec);
    // A copy of the node keeps the source entry's comments and layout.
    if (runtimes !== undefined && from !== name) doc.setIn(["projects", name, "runtimes"], (runtimes as { clone?: () => unknown }).clone ? (runtimes as { clone: () => unknown }).clone() : runtimes);
    if (flags.runtime !== undefined) {
      addTo(doc, ["projects", name, "runtimes", "allowed"], flags.runtime);
      doc.setIn(["projects", name, "runtimes", "default"], flags.runtime);
    }
    const changed = loaded(doc, name) !== before;
    if (changed) {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.ob-${process.pid}`;
      writeFileSync(tmp, doc.toString({ flowCollectionPadding: false }));
      renameSync(tmp, file);
    }
    const how = from !== undefined ? ` (runtimes from ${from})` : had && flags.runtime === undefined ? " (its runtimes kept)" : "";
    io.out(`${changed ? (had ? "updated" : "wrote") : "kept"} projects.${name} in ${file}${how}`);
    if (!existsSync(unitFile())) { io.err("ob: envd has no user service on this machine to restart; run pixie-env install-service, which starts envd with this config"); return 3; }
    // envd already runs this entry when nothing changed and it answers.
    if (!changed && answering()) return 0;
    waitForIdle(io);
    const code = restartService(io);
    if (code === 0) io.out("envd restarted and answering");
    return code;
  });
}
