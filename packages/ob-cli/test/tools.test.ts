import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ensureEnvd, envdCurrent, ensureTools, main, toolsBin } from "../src/index.js";
import { readFileSync, readlinkSync, readdirSync } from "node:fs";

function ob(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const saved = { PATH: process.env.PATH, OB_TOOLS_DIR: process.env.OB_TOOLS_DIR };
afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.OB_TOOLS_DIR === undefined) delete process.env.OB_TOOLS_DIR; else process.env.OB_TOOLS_DIR = saved.OB_TOOLS_DIR;
});

describe("ob tools ensure", () => {
  it("leaves a present tool alone and exits 0", () => {
    const installed: string[] = [];
    const r = ensureTools(["envd"], { present: () => true, install: (t) => { installed.push(t); } });
    expect(r.code).toBe(0);
    expect(installed).toEqual([]);
    expect(r.lines).toEqual(["envd: present"]);
  });

  it("installs a missing tool and exits 0", () => {
    const have = new Set<string>();
    const r = ensureTools(["envd"], { present: (t) => have.has(t), install: (t) => { have.add(t); } });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual(["envd: installed"]);
  });

  it("exits 4 when an install fails, or leaves the tool missing", () => {
    const fails = ensureTools(["envd"], { present: () => false, install: () => { throw new Error("download refused"); } });
    expect(fails.code).toBe(4);
    expect(fails.lines).toEqual(["envd: install failed: download refused"]);
    const silent = ensureTools(["envd"], { present: () => false, install: () => {} });
    expect(silent.code).toBe(4);
    expect(silent.lines[0]).toMatch(/^envd: install failed/);
  });

  it("exits 3 for a tool not on the list, installing nothing", () => {
    const installed: string[] = [];
    const r = ensureTools(["envd", "ffmpeg"], { present: () => false, install: (t) => { installed.push(t); } });
    expect(r.code).toBe(3);
    expect(installed).toEqual([]);
    expect(r.lines).toEqual(["ffmpeg: not on ob's list (envd)"]);
    expect(ob("tools", "ensure", "ffmpeg").code).toBe(3);
  });

  it("refuses no tool and an unknown subcommand as usage errors", () => {
    expect(ob("tools", "ensure").code).toBe(64);
    expect(ob("tools", "remove", "envd").code).toBe(64);
  });
});

describe("the tools bin", () => {
  it("is ~/.ouroboros/tools/bin, or under OB_TOOLS_DIR", () => {
    delete process.env.OB_TOOLS_DIR;
    expect(toolsBin()).toMatch(/\/\.ouroboros\/tools\/bin$/);
    process.env.OB_TOOLS_DIR = "/x/tools";
    expect(toolsBin()).toBe("/x/tools/bin");
  });

  it("comes first on PATH for the commands ob runs, once", () => {
    process.env.OB_TOOLS_DIR = mkdtempSync(join(tmpdir(), "ob-tools-"));
    ob("root");
    ob("root");
    const dirs = (process.env.PATH ?? "").split(delimiter);
    expect(dirs[0]).toBe(join(process.env.OB_TOOLS_DIR, "bin"));
    expect(dirs.filter((d) => d === dirs[0])).toHaveLength(1);
  });
});

// A stand-in for the plugin's envd bundles: pixie-env prints its version and, for install-service, writes the
// systemd unit naming the --envd it was given, as the real one does under $HOME.
function stubBundles(version: string): string {
  const bin = mkdtempSync(join(tmpdir(), "ob-envd-bundle-"));
  writeFileSync(join(bin, "pixie-env"), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
if (a[0] === "install-service") {
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(process.env.HOME, ".config/systemd/user");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pixie-envd.service"), "ExecStart=" + process.execPath + " " + a[a.indexOf("--envd") + 1] + "\\n");
  process.exit(0);
}
process.exit(2);
`);
  writeFileSync(join(bin, "envd"), "#!/usr/bin/env node\n");
  writeFileSync(join(bin, "pixie-env-hook"), "#!/usr/bin/env node\n");
  for (const f of ["pixie-env", "envd", "pixie-env-hook"]) chmodSync(join(bin, f), 0o755);
  return bin;
}

// The copy folder ensureEnvd names for a bundle folder: its version, then the first 8 hex of SHA-256 over the
// three bundles, each as its name and bytes, in name order.
function copyName(bin: string, version: string): string {
  const h = createHash("sha256");
  for (const f of ["envd", "pixie-env", "pixie-env-hook"]) { h.update(f); h.update("\0"); h.update(readFileSync(join(bin, f))); h.update("\0"); }
  return `${version}-${h.digest("hex").slice(0, 8)}`;
}

// A stand-in systemctl that logs each call and keeps pixie-envd's state in a file.
function stubSystemctl(): { dir: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "ob-systemctl-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "systemctl"), `#!/bin/sh
echo "$*" >> ${log}
state=${join(dir, "active")}
case "$*" in
  *is-active*) [ -f "$state" ] && exit 0 || exit 3 ;;
  *"enable --now"*|*restart*) touch "$state" ;;
esac
exit 0
`);
  chmodSync(join(dir, "systemctl"), 0o755);
  return { dir, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

describe("ob tools ensure envd", () => {
  const savedHome = process.env.HOME;
  afterEach(() => { process.env.HOME = savedHome; });

  function scratch() {
    const home = mkdtempSync(join(tmpdir(), "ob-envd-home-"));
    process.env.HOME = home;
    process.env.OB_TOOLS_DIR = join(home, ".ouroboros/tools");
    const sc = stubSystemctl();
    process.env.PATH = `${sc.dir}${delimiter}${saved.PATH}`;
    return { home, sc };
  }

  it("copies the plugin's bundles out, links them into ~/.local/bin and starts the user service", () => {
    const { home, sc } = scratch();
    const bin = stubBundles("0.2.0");
    expect(envdCurrent({ bin, platform: "linux" })).toBe(false);
    const r = ensureTools(["envd"], { present: () => envdCurrent({ bin, platform: "linux" }), install: () => ensureEnvd({ bin, platform: "linux" }) });
    expect(r).toEqual({ code: 0, lines: ["envd: installed"] });
    const copy = join(home, ".ouroboros/tools/envd", copyName(bin, "0.2.0"));
    expect(readdirSync(copy).sort()).toEqual(["envd", "pixie-env", "pixie-env-hook"]);
    for (const f of ["envd", "pixie-env", "pixie-env-hook"]) expect(readlinkSync(join(home, ".local/bin", f))).toBe(join(copy, f));
    expect(readFileSync(join(home, ".config/systemd/user/pixie-envd.service"), "utf8")).toContain(join(copy, "envd"));
    expect(sc.calls()).toContain("--user enable --now pixie-envd");
    expect(sc.calls().filter((c) => c.includes("restart"))).toEqual([]);
    expect(envdCurrent({ bin, platform: "linux" })).toBe(true);
  });

  it("with an older copy running, installs the newer bundle, restarts the service once and leaves the older copy", () => {
    const { home, sc } = scratch();
    const older = stubBundles("0.2.0");
    ensureEnvd({ bin: older, platform: "linux" });
    const newer = stubBundles("0.3.0");
    expect(envdCurrent({ bin: newer, platform: "linux" })).toBe(false);
    ensureEnvd({ bin: newer, platform: "linux" });
    expect(sc.calls().filter((c) => c.includes("restart"))).toEqual(["--user restart pixie-envd"]);
    const tools = join(home, ".ouroboros/tools/envd");
    expect(existsSync(join(tools, copyName(older, "0.2.0"), "envd"))).toBe(true);
    expect(readlinkSync(join(home, ".local/bin/pixie-env"))).toBe(join(tools, copyName(newer, "0.3.0"), "pixie-env"));
    expect(readFileSync(join(home, ".config/systemd/user/pixie-envd.service"), "utf8")).toContain(join(tools, copyName(newer, "0.3.0"), "envd"));
    expect(envdCurrent({ bin: newer, platform: "linux" })).toBe(true);
  });

  it("a bundle rebuilt with the same version is a new copy: not current, copied, and the service restarted once", () => {
    const { home, sc } = scratch();
    const first = stubBundles("0.2.1");
    ensureEnvd({ bin: first, platform: "linux" });
    const rebuilt = stubBundles("0.2.1");
    writeFileSync(join(rebuilt, "envd"), "#!/usr/bin/env node\n// rebuilt\n");
    expect(envdCurrent({ bin: rebuilt, platform: "linux" })).toBe(false);
    ensureEnvd({ bin: rebuilt, platform: "linux" });
    const copy = join(home, ".ouroboros/tools/envd", copyName(rebuilt, "0.2.1"));
    expect(copyName(rebuilt, "0.2.1")).not.toBe(copyName(first, "0.2.1"));
    expect(readFileSync(join(copy, "envd"), "utf8")).toContain("rebuilt");
    expect(readlinkSync(join(home, ".local/bin/envd"))).toBe(join(copy, "envd"));
    expect(sc.calls().filter((c) => c.includes("restart"))).toEqual(["--user restart pixie-envd"]);
    expect(envdCurrent({ bin: rebuilt, platform: "linux" })).toBe(true);
  });
});
