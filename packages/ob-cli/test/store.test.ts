// `ob context`: the pass-through to the engine's `context` group.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/index.js";
import { engineBin } from "../src/store.js";

const run = (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

/** A stand-in engine that prints its arguments, writes to standard error and exits with `code`. */
function fakeEngine(code: number): string {
  const file = join(mkdtempSync(join(tmpdir(), "ob-store-")), "ob-engine");
  writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stderr.write("from the engine\\n");\nprocess.exit(${code});\n`);
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => { delete process.env.OB_ENGINE_BIN; });

describe("ob context", () => {
  it("runs ob-engine context with the same arguments and prints what it prints", () => {
    process.env.OB_ENGINE_BIN = fakeEngine(0);
    const r = run("context", "context", "the cart total", "--depth", "2");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(["context", "context", "the cart total", "--depth", "2"]);
    expect(r.err).toBe("from the engine");
  });
  it("returns the engine's exit code", () => {
    process.env.OB_ENGINE_BIN = fakeEngine(64);
    expect(run("context").code).toBe(64);
    process.env.OB_ENGINE_BIN = fakeEngine(1);
    expect(run("context", "get", "X-1").code).toBe(1);
  });
  it("hands the engine its standard input, for record", () => {
    const engine = join(mkdtempSync(join(tmpdir(), "ob-store-")), "ob-engine");
    writeFileSync(engine, `#!/usr/bin/env node\nprocess.stdout.write("read: " + require("node:fs").readFileSync(0, "utf8"));\n`);
    const ob = fileURLToPath(new URL("../../../plugins/ouroboros/bin/ob", import.meta.url));
    const out = execFileSync(process.execPath, [ob, "context", "record"], { input: '{"nodes":[]}', encoding: "utf8", env: { ...process.env, OB_ENGINE_BIN: engine } });
    expect(out).toContain('read: {"nodes":[]}');
  });
  it("finds the engine at bin/ob-engine under the plugin root, or at OB_ENGINE_BIN", () => {
    expect(engineBin({ OB_PLUGIN_ROOT: "/plugin" })).toBe("/plugin/bin/ob-engine");
    expect(engineBin({ OB_PLUGIN_ROOT: "/plugin", OB_ENGINE_BIN: "/elsewhere/engine" })).toBe("/elsewhere/engine");
  });
  it("exits 2 with a reason when there is no engine to run", () => {
    process.env.OB_ENGINE_BIN = "/nonexistent/ob-engine";
    const r = run("context", "get", "x");
    expect(r.code).toBe(2);
    expect(r.err).toContain("/nonexistent/ob-engine");
  });
  it("is listed in the usage", () => {
    const r = run("nope");
    expect(r.code).toBe(64);
    expect(r.err).toContain("ob context <command>");
    expect(r.err).toMatch(/usage: ob <[^>]*\bcontext\b/);
  });
  it("lists the graph's commands, and none of the record files' commands", () => {
    const usage = run("nope").err;
    for (const form of ["init", "context <text>", "impact --file <path> | --diff <base>", "get <id>", "search <text>", "record [<file>]", "export --area <area>", "status", "browser", "sync", "load", "backup | restore"]) {
      expect(usage).toContain(`  ${form}`);
    }
    for (const gone of ["for <", "why [", "open [", "work <", "browse [", "derive <", "cite <", "decide <"]) expect(usage).not.toContain(`  ${gone}`);
  });
});

describe("ob context, the project's group in the graph", () => {
  it("hands the engine the repository as the graph's group, in characters the graph's search accepts", () => {
    const engine = join(mkdtempSync(join(tmpdir(), "ob-store-")), "ob-engine");
    writeFileSync(engine, `#!/usr/bin/env node\nprocess.stdout.write(String(process.env.OB_GRAPH_GROUP));\n`);
    process.env.OB_ENGINE_BIN = engine;
    const repo = mkdtempSync(join(tmpdir(), "ob-store-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.app.git"], { cwd: repo });
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      expect(run("context", "status").out).toBe("acme__shop-app");
    } finally {
      process.chdir(cwd);
    }
  });
});
