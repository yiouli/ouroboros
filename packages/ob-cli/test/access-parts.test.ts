import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { accessState, checkAccess, main, proveAccess, readProofFile, type ProveInput } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

/** A scratch repo root with stub programs under bin/, each logging its run to ran.log. */
function repo(stubs: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ob-units-"));
  mkdirSync(join(root, "bin"));
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(root, "bin", name), `#!/bin/sh\necho "${name} $*" | sed 's/ *$//' >> "$(dirname "$0")/../ran.log"\n${body}\n`);
    chmodSync(join(root, "bin", name), 0o755);
  }
  return root;
}
const ran = (root: string) => (existsSync(join(root, "ran.log")) ? readFileSync(join(root, "ran.log"), "utf8").trim().split("\n") : []);

const NOW = new Date("2026-11-15T12:00:00Z");
const input = (root: string, values: Record<string, unknown>, extra: Partial<ProveInput> = {}): ProveInput =>
  ({ root, stateDir: join(root, ".state"), values, unconfirmed: new Set(), now: NOW, ...extra });
const logs = (call: string) => ({ observe: { logs: { check: { call, expect: "level=" } } } });
const TWO_UNITS = { units: { api: { paths: ["api/**"], ...logs("./bin/logs api") }, web: { paths: ["web/**"], ...logs("./bin/logs web") } } };

describe("a unit's proof", () => {
  it("is stored under the unit's own folder, apart from every other unit's", () => {
    const root = repo({ logs: "echo level=info" });
    expect(proveAccess("logs", input(root, TWO_UNITS, { part: "api" }))).toMatchObject({ code: 0 });
    expect(existsSync(join(root, ".state", "access", "api", "logs.json"))).toBe(true);
    expect(readProofFile(join(root, ".state"), "logs", "web")).toBeUndefined();
    expect(ran(root)).toEqual(["logs api"]);
    proveAccess("logs", input(root, TWO_UNITS, { part: "web" }));
    expect(ran(root)).toEqual(["logs api", "logs web"]);
    expect(readProofFile(join(root, ".state"), "logs", "web")?.desk?.ok).toBe(true);
  });

  it("proves a unit's candidate given with --try units.<name>.<path>=<value>", () => {
    const root = repo({ logs: "echo level=info" });
    const o = proveAccess("logs", input(root, TWO_UNITS, { part: "api", tries: { "units.api.observe.logs.check.call": "./bin/logs tried" } }));
    expect(o).toMatchObject({ code: 0 });
    expect(ran(root)).toEqual(["logs tried"]);
    expect(readProofFile(join(root, ".state"), "logs", "api")?.desk?.ok).toBe(true);
  });
});

describe("the build proof", () => {
  const values = (build?: string, setup = "./bin/setup") => ({ units: { relay: { paths: ["relay/**"], run: { setup, ...(build ? { build } : {}) } } } });

  it("runs the setup the first time, then the build, and skips the setup once this worktree has run it", () => {
    const root = repo({ setup: "true", build: "true" });
    expect(proveAccess("build", input(root, values("./bin/build"), { part: "relay" }))).toMatchObject({ code: 0, ok: true });
    expect(ran(root)).toEqual(["setup", "build"]);
    expect(proveAccess("build", input(root, values("./bin/build"), { part: "relay" }))).toMatchObject({ code: 0 });
    expect(ran(root)).toEqual(["setup", "build", "build"]);
    expect(accessState("build", values("./bin/build"), new Set(), readProofFile(join(root, ".state"), "build", "relay"), NOW, "relay")).toBe("proven");
  });

  it("reports a failed setup as the setup's, and never runs the build", () => {
    const root = repo({ setup: 'echo "ERR_PNPM_FETCH_404" >&2; exit 1', build: "true" });
    const o = proveAccess("build", input(root, values("./bin/build"), { part: "relay" }));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toMatch(/^the setup failed/);
    expect(o.detail).toContain("ERR_PNPM_FETCH_404");
    expect(o.detail).not.toMatch(/build failed/);
    expect(ran(root)).toEqual(["setup"]);
  });

  it("fails when the build exits non-zero, naming the build", () => {
    const root = repo({ setup: "true", build: 'echo "TS2304: Cannot find name" >&2; exit 2' });
    const o = proveAccess("build", input(root, values("./bin/build"), { part: "relay" }));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toMatch(/^the build failed/);
  });

  it("has nothing to prove for a unit without a build command", () => {
    expect(proveAccess("build", input(repo({}), values(), { part: "relay" }))).toMatchObject({ code: 2 });
  });
});

describe("ob access with --part and --path", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  /** A git repo with a profile of two units, api and web, each with a logs check. */
  function project(): { root: string; out: string[]; run: (args: string[]) => number } {
    const root = repo({ logs: "echo level=info" });
    spawnSync("git", ["init", "-q", root]);
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": [
      "schema_version: 6",
      "units:",
      ...["api", "web"].flatMap((u) => [`  ${u}:`, `    paths: [${u}/**]`, "    observe:", "      logs:", "        check:", `          call: ./bin/logs ${u}`, "          expect: level="]),
      "",
    ].join("\n") });
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-state-"));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    const run = (args: string[]) => {
      const cwd = process.cwd();
      process.chdir(root);
      try { return main(args, io); } finally { process.chdir(cwd); }
    };
    return { root, out, run };
  }

  it("--path picks the unit that holds the path", () => {
    const p = project();
    expect(p.run(["access", "prove", "logs", "--part", "web"])).toBe(0);
    expect(ran(p.root)).toEqual(["logs web"]);
    p.out.length = 0;
    expect(p.run(["access", "check", "logs", "--path", "web/src/a.ts"])).toBe(0);
    expect(p.out.join("\n")).toMatch(/^web\s+logs\s+desk only, proven under 1 h ago/m);
    // The fresh result was used as it is: nothing ran again.
    expect(ran(p.root)).toEqual(["logs web"]);
  });

  it("exits 64 for --part with an access only the project has, for a unit the profile lacks, and for a unit's name with no unit", () => {
    const p = project();
    for (const name of ["tickets", "docs", "source_control"]) {
      expect(p.run(["access", "prove", name, "--part", "web"]), name).toBe(64);
      expect(p.run(["access", "check", name, "--part", "web"]), name).toBe(64);
    }
    expect(p.run(["access", "prove", "logs", "--part", "nope"])).toBe(64);
    expect(p.run(["access", "prove", "logs", "--part", "web", "--path", "web/a.ts"])).toBe(64);
    expect(p.run(["access", "prove", "logs"])).toBe(64);
    expect(p.out.join("\n")).toMatch(/logs belongs to a unit: name it with --part <unit> or --path <path> \(the units: api, web\)/);
    expect(p.run(["access", "prove", "logs", "--path", "docs/a.md"])).toBe(64);
  });

  it("takes --try units.<name>.<path>=<value> on the command line", () => {
    const p = project();
    expect(p.run(["access", "prove", "logs", "--part", "web", "--try", "units.web.observe.logs.check.call=./bin/logs tried"])).toBe(0);
    expect(ran(p.root)).toEqual(["logs tried"]);
    expect(p.run(["access", "prove", "logs", "--part", "web", "--try", "units.web.nonsense=1"])).toBe(64);
  });

  it("checks a unit's record by --part, and runs it when it was never proven", () => {
    const p = project();
    const c = checkAccess("logs", { root: p.root, stateDir: join(p.root, ".state"), values: TWO_UNITS, unconfirmed: new Set(), now: NOW, part: "web" });
    expect(c.state).toBe("desk only");
    expect(ran(p.root)).toEqual(["logs web"]);
  });
});
