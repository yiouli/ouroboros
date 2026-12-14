import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { main } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

const run = (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

const TWO_UNITS = `schema_version: 6
units:
  web:
    paths: ["apps/web/**", "packages/ui/**"]
    run:
      setup: pnpm install --frozen-lockfile
      build: pnpm --filter web build
      launch: pnpm --filter web dev
      ready:
        url: http://localhost:3000
  api:
    paths: ["apps/**"]
    run:
      launch: pnpm --filter api dev
`;

const withProfile = (text: string) => { process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": text }); return process.env.OB_PROFILE_DIR; };

afterEach(() => {
  delete process.env.OB_PROFILE_DIR;
  delete process.env.OB_PROFILE_ROOT;
  delete process.env.OB_STATE_HOME;
});

describe("the units setting", () => {
  it("refuses a bad unit name, in a file and through ob profile set", () => {
    withProfile("schema_version: 6\nunits:\n  Web_App:\n    paths: [\"a/**\"]\n");
    const r = run("profile", "validate");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Web_App.*\^\[a-z0-9\]/);
    withProfile("schema_version: 6\n");
    const s = run("profile", "set", "units.Web_App", '{"paths":["a/**"]}');
    expect(s.code).toBe(1);
    expect(s.err).toMatch(/Web_App.*\^\[a-z0-9\]/);
  });

  it("refuses a unit named notes, and units has no notes setting", () => {
    withProfile("schema_version: 7\n");
    const s = run("profile", "set", "units.notes", '{"paths":["a/**"]}');
    expect(s.code).toBe(1);
    expect(s.err).toContain("notes");
    expect(run("profile", "set", "units.notes", "the units share one CI").code).toBe(1);
    expect(run("profile", "validate").code).toBe(0);
  });

  it("refuses a unit without paths, and a key the unit shape lacks", () => {
    withProfile("schema_version: 6\nunits:\n  web:\n    color: blue\n");
    const r = run("profile", "validate");
    expect(r.code).toBe(1);
    expect(r.err).toContain("units.web: paths is required");
    expect(r.err).toContain("units.web.color");
  });

  it("merges one sub-path into the tree, keeping the rest, and tracks it as unconfirmed", () => {
    const dir = withProfile(TWO_UNITS);
    expect(run("profile", "set", "units.web.observe.logs.check.call", "kubectl logs deploy/web", "--unconfirmed").code).toBe(0);
    expect(run("profile", "set", "units.web.paths", "+apps/admin/**").code).toBe(0);
    const yaml = readFileSync(join(dir, "profile.yaml"), "utf8");
    expect(yaml).toContain("kubectl logs deploy/web");
    expect(yaml).toContain("pnpm --filter web build");
    expect(yaml).toContain("units.web.observe.logs.check.call");
    const list = JSON.parse(run("part", "list", "--json").out) as { name: string; paths: string[] }[];
    expect(list.find((p) => p.name === "web")!.paths).toEqual(["apps/web/**", "packages/ui/**", "apps/admin/**"]);
    // A confirmed value is not overwritten by an unconfirmed reading.
    expect(run("profile", "set", "units.web.run.build", "make web", "--unconfirmed").code).toBe(1);
    // An unknown sub-path is refused.
    expect(run("profile", "set", "units.web.run.coverage", "x").code).toBe(1);
    // So is a unit's check, which lives in the unit's check skill.
    const check = run("profile", "set", "units.web.checks.test.command", "x");
    expect(check.code).toBe(1);
    expect(check.err).toMatch(/checks\.test\.command is not a setting of a unit/);
  });

  it("removes a unit with --unset", () => {
    withProfile(TWO_UNITS);
    expect(run("profile", "set", "units.api", "--unset").code).toBe(0);
    expect(run("part", "list").out).not.toContain("api");
    expect(run("part", "list").out).toContain("web");
  });

  it("prints one line per unit in ob profile context", () => {
    withProfile(TWO_UNITS);
    const out = run("profile", "context", "hello").out;
    expect(out).toMatch(/web: paths apps\/web\/\*\*, packages\/ui\/\*\*; set: .*run\.build.*run\.launch/);
    expect(out).toMatch(/api: paths apps\/\*\*/);
  });
});

describe("ob part", () => {
  it("ob part of picks the first unit whose globs match, and prints project for none", () => {
    withProfile(TWO_UNITS);
    expect(run("part", "of", "apps/web/src/main.ts").out).toBe("web");
    expect(run("part", "of", "apps/api/server.ts").out).toBe("api");
    expect(run("part", "of", "docs/readme.md").out).toBe("project");
    expect(JSON.parse(run("part", "of", "docs/readme.md", "--json").out)).toEqual({ path: "docs/readme.md", part: "project" });
  });

  it("ob part checks prints the settings of the unit a path belongs to, by their paths inside the unit", () => {
    withProfile(TWO_UNITS);
    const web = JSON.parse(run("part", "checks", "apps/web/x.ts", "--json").out);
    expect(web).toEqual({
      part: "web",
      settings: {
        "run.setup": "pnpm install --frozen-lockfile", "run.build": "pnpm --filter web build",
        "run.launch": "pnpm --filter web dev", "run.ready.url": "http://localhost:3000",
      },
      unconfirmed: [],
    });
    expect(JSON.parse(run("part", "checks", "apps/api/x.ts", "--json").out).settings).toEqual({ "run.launch": "pnpm --filter api dev" });
    expect(run("part", "checks", "apps/web/x.ts").out).toContain("run.ready.url  http://localhost:3000  (units.web.run.ready.url)");
    expect(JSON.parse(run("part", "checks", "docs/a.md", "--json").out)).toEqual({ part: "project", settings: {}, unconfirmed: [] });
    expect(run("part", "checks", "docs/a.md").out).toBe("part  project\nnothing set");
  });

  it("ob part checks marks each unconfirmed value, as ob profile context does", () => {
    withProfile(`${TWO_UNITS}source_control:\n  trunk: main\nmeta:\n  unconfirmed: [units.web.run.launch, source_control.trunk]\n`);
    expect(run("profile", "validate").code).toBe(0);
    const web = JSON.parse(run("part", "checks", "apps/web/x.ts", "--json").out);
    expect(web.unconfirmed).toEqual(["run.launch"]);
    const marker = " [UNCONFIRMED: detected, not confirmed. Ask the user before relying on it, then record the answer with `ob profile set`.]";
    const plain = run("part", "checks", "apps/web/x.ts").out;
    expect(plain).toContain(`run.launch  pnpm --filter web dev  (units.web.run.launch)${marker}`);
    expect(plain).toContain("run.build  pnpm --filter web build  (units.web.run.build)\n");
    // ob profile context marks an unconfirmed setting with the same text.
    expect(run("profile", "context", "hello").out).toMatch(/\(source_control\.trunk\): main\..*\[UNCONFIRMED: detected, not confirmed\. Ask the user before relying on it, then record the answer with `ob profile set`\.\]/);
  });
});

describe("OB_PROFILE_ROOT", () => {
  it("reads another checkout's profile and state folder, while commands run from this repo", () => {
    const other = mkdtempSync(join(tmpdir(), "ob-root-"));
    execFileSync("git", ["init", "-q"], { cwd: other });
    mkdirSync(join(other, ".ouroboros"));
    writeFileSync(join(other, ".ouroboros", "profile.yaml"), TWO_UNITS);
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-state-"));
    // The profile guard names a scratch OB_PROFILE_DIR for every test, and that setting wins over OB_PROFILE_ROOT.
    delete process.env.OB_PROFILE_DIR;
    process.env.OB_PROFILE_ROOT = other;
    expect(run("profile", "dir").out).toBe(join(other, ".ouroboros"));
    expect(run("part", "of", "apps/web/a.ts").out).toBe("web");
    expect(run("work", "dir").out).toBe(join(process.env.OB_STATE_HOME, basename(other)));
  });
});

describe("the version 6 project-wide settings", () => {
  it("lists every one in ob profile schema", () => {
    const out = run("profile", "schema").out;
    for (const key of ["tickets.adapter", "docs.check.call", "docs.check.expect", "source_control.check.call", "source_control.check.expect"]) expect(out).toContain(`${key}  (string)`);
    expect(out).toMatch(/\nunits {2}\(units\)/);
  });
});

describe("ci teeth", () => {
  it("fails on purpose to show CI catches an ob-cli test failure", () => {
    expect(1 + 1).toBe(3);
  });
});
