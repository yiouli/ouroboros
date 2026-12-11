/**
 * GH-941: on Linux with no working user systemd (a container, WSL without systemd), `ob tools ensure envd` and
 * `ob envd restart` must not crash on systemctl, and must leave envd running and answering on its socket.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureEnvd, envdCurrent, ensureTools, main } from "../src/index.js";

const saved = { ...process.env };
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  // Restore keys in place: a replaced process.env no longer reaches the PATH lookup of the commands spawned,
  // so a later test would find the machine's own systemctl.
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

// A stand-in for the plugin's envd bundles. pixie-env prints its version and, for install-service, writes the systemd
// unit as the real one does; envd listens on $PIXIE_ENV_HOME/envd.sock, writes envd.pid and records its version.
function stubBundles(version: string): string {
  const bin = mkdtempSync(join(tmpdir(), "ob-envd-bundle-"));
  writeFileSync(join(bin, "pixie-env"), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
if (a[0] === "install-service") {
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(process.env.HOME, ".config/systemd/user");
  fs.mkdirSync(dir, { recursive: true });
  const state = process.env.PIXIE_ENV_HOME || path.join(process.env.HOME, ".pixie-env");
  fs.writeFileSync(path.join(dir, "pixie-envd.service"), "[Service]\\nType=simple\\nEnvironment=PIXIE_ENV_HOME=" + state + "\\nExecStart=" + process.execPath + " " + a[a.indexOf("--envd") + 1] + "\\n");
  process.exit(0);
}
process.exit(2);
`);
  writeFileSync(join(bin, "envd"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), net = require("node:net");
const state = process.env.PIXIE_ENV_HOME;
fs.mkdirSync(state, { recursive: true });
const sock = path.join(state, "envd.sock");
try { fs.unlinkSync(sock); } catch {}
fs.writeFileSync(path.join(state, "envd.pid"), String(process.pid));
fs.appendFileSync(path.join(state, "started.log"), ${JSON.stringify(version)} + " " + process.pid + "\\n");
net.createServer((s) => s.end()).listen(sock);
process.on("SIGTERM", () => process.exit(0));
`);
  writeFileSync(join(bin, "pixie-env-hook"), "#!/usr/bin/env node\n");
  for (const f of ["pixie-env", "envd", "pixie-env-hook"]) chmodSync(join(bin, f), 0o755);
  return bin;
}

/** A scratch HOME and envd state folder, with PATH holding only `bin`: no systemctl, unless the test puts one there. */
function scratch(): { home: string; state: string; bin: string } {
  const home = mkdtempSync(join(tmpdir(), "ob-envd-home-"));
  const state = join(home, ".pixie-env");
  const bin = mkdtempSync(join(tmpdir(), "ob-envd-path-"));
  process.env.HOME = home;
  process.env.PIXIE_ENV_HOME = state;
  process.env.OB_TOOLS_DIR = join(home, ".ouroboros/tools");
  process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-envd-state-"));
  process.env.PATH = bin;
  return { home, state, bin };
}

/** A systemctl that can't reach a user manager, as on a machine whose PID 1 is not systemd. */
function noBusSystemctl(bin: string): void {
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> ${join(bin, "calls.log")}\necho "Failed to connect to bus: No medium found" >&2\nexit 1\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
}

const starts = (state: string) => (existsSync(join(state, "started.log")) ? readFileSync(join(state, "started.log"), "utf8").trim().split("\n") : []);
const pidOf = (state: string) => Number(readFileSync(join(state, "envd.pid"), "utf8"));
// envd's stand-ins are this process's children, so a stopped one stays a zombie until the test process reaps it.
const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
};
function answers(state: string): boolean {
  const r = spawnSync(process.execPath, ["-e", `const s = require("node:net").connect(process.argv[1]); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(1));`, join(state, "envd.sock")], { timeout: 5_000 });
  return r.status === 0;
}
function track(state: string): number { const pid = pidOf(state); started.push(pid); return pid; }

describe("ob tools ensure envd without systemd", () => {
  it("with no systemctl at all, installs envd and starts it in the background, answering on its socket", () => {
    const { state } = scratch();
    const bundles = stubBundles("0.2.0");
    const r = ensureTools(["envd"], { present: () => envdCurrent({ bin: bundles, platform: "linux" }), install: () => ensureEnvd({ bin: bundles, platform: "linux" }) });
    expect(r).toEqual({ code: 0, lines: ["envd: installed"] });
    const pid = track(state);
    expect(alive(pid)).toBe(true);
    expect(answers(state)).toBe(true);
    expect(envdCurrent({ bin: bundles, platform: "linux" })).toBe(true);
    // A second ensure finds it current and starts nothing more.
    expect(ensureTools(["envd"], { present: () => envdCurrent({ bin: bundles, platform: "linux" }), install: () => ensureEnvd({ bin: bundles, platform: "linux" }) })).toEqual({ code: 0, lines: ["envd: present"] });
    expect(starts(state)).toHaveLength(1);
  });

  it("with a systemctl that can't reach a user manager, starts envd in the background the same way", () => {
    const { state, bin } = scratch();
    noBusSystemctl(bin);
    const bundles = stubBundles("0.2.0");
    ensureEnvd({ bin: bundles, platform: "linux" });
    const pid = track(state);
    expect(alive(pid)).toBe(true);
    expect(answers(state)).toBe(true);
    expect(readFileSync(join(bin, "calls.log"), "utf8")).not.toMatch(/enable|restart|daemon-reload/);
  });

  it("with an older envd running in the background, stops it and starts the newer bundle once", () => {
    const { state } = scratch();
    ensureEnvd({ bin: stubBundles("0.2.0"), platform: "linux" });
    const old = track(state);
    const newer = stubBundles("0.3.0");
    expect(envdCurrent({ bin: newer, platform: "linux" })).toBe(false);
    ensureEnvd({ bin: newer, platform: "linux" });
    const pid = track(state);
    expect(pid).not.toBe(old);
    expect(alive(old)).toBe(false);
    expect(answers(state)).toBe(true);
    expect(starts(state).map((l) => l.split(" ")[0])).toEqual(["0.2.0", "0.3.0"]);
    expect(envdCurrent({ bin: newer, platform: "linux" })).toBe(true);
  });
});

describe.skipIf(process.platform === "darwin")("ob envd restart without systemd", () => {
  it("restarts the background envd and waits for its socket", () => {
    const { state } = scratch();
    ensureEnvd({ bin: stubBundles("0.2.0"), platform: "linux" });
    const old = track(state);
    const out: string[] = [];
    const code = main(["envd", "restart"], { out: (s) => out.push(s), err: (s) => out.push(s) });
    expect(code, out.join("\n")).toBe(0);
    const pid = track(state);
    expect(pid).not.toBe(old);
    expect(alive(old)).toBe(false);
    expect(answers(state)).toBe(true);
    expect(starts(state)).toHaveLength(2);
  });

  it("starts envd in the background when its unit is installed but nothing runs it", () => {
    const { home, state } = scratch();
    const bundles = stubBundles("0.2.0");
    mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(home, ".config/systemd/user/pixie-envd.service"), `[Service]\nEnvironment=PIXIE_ENV_HOME=${state}\nExecStart=${process.execPath} ${join(bundles, "envd")}\n`);
    const out: string[] = [];
    expect(main(["envd", "restart"], { out: (s) => out.push(s), err: (s) => out.push(s) }), out.join("\n")).toBe(0);
    track(state);
    expect(answers(state)).toBe(true);
  });
});
