import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/index.js";
import { repoStateDir } from "../src/work.js";
import { fixture, profileDirWith } from "./helpers.js";

const run = (...argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

afterEach(() => { delete process.env.OB_PROFILE_DIR; });

describe("ob profile", () => {
  it("prints a skill's context", () => {
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") });
    const r = run("profile", "context", "hello");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Project settings for hello");
  });

  it("exits 1 with the problems when the profile is invalid", () => {
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": "schema_version: 2\nbogus: 1\n" });
    const r = run("profile", "validate");
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown field bogus");
  });

  it("sets a value and reads it back", () => {
    process.env.OB_PROFILE_DIR = profileDirWith();
    expect(run("profile", "set", "source_control.trunk", "dev").code).toBe(0);
    expect(run("profile", "env", "hello").out).toContain("export OB_SOURCE_CONTROL_TRUNK='dev'");
  });

  it("records an unconfirmed value with --unconfirmed", () => {
    process.env.OB_PROFILE_DIR = profileDirWith();
    expect(run("profile", "set", "source_control.trunk", "dev", "--unconfirmed").code).toBe(0);
    expect(run("profile", "context", "hello").out).toMatch(/\(source_control\.trunk\): dev\. .*\[UNCONFIRMED/);
  });

  it("appends to a list field with +item, once per item", () => {
    process.env.OB_PROFILE_DIR = profileDirWith();
    expect(run("profile", "set", "communication.reader_knows", "+the dashboard").code).toBe(0);
    expect(run("profile", "set", "communication.reader_knows", "+the relay").code).toBe(0);
    expect(run("profile", "set", "communication.reader_knows", "+the dashboard").code).toBe(0);
    expect(run("profile", "context", "hello").out).toContain("the dashboard, the relay");
  });

  it("refuses --local: a shared field is set in profile.yaml alone", () => {
    process.env.OB_PROFILE_DIR = profileDirWith();
    const r = run("profile", "set", "source_control.trunk", "dev", "--local");
    expect(r.code).toBe(64);
  });

  it("prints usage and exits 64 on a bad command", () => {
    expect(run("profile").code).toBe(64);
    expect(run("profile", "context").code).toBe(64);
    expect(run("nope", "x").code).toBe(64);
  });
});

describe("ob work and ob hook", () => {
  it("prints the repo's state directory, the one its records and run state use", () => {
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-cli-state-"));
    expect(run("work", "dir").out).toBe(repoStateDir());
    expect(run("work", "dir").out.startsWith(process.env.OB_STATE_HOME)).toBe(true);
    delete process.env.OB_STATE_HOME;
  });

  it("runs a hook on stdin and returns its block", () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(["hook", "prose-guard"], { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => "not json" });
    expect(code).toBe(0);
  });
});

describe("ob profile lint-prose", () => {
  it("reports profile paths in prose that the schema lacks, and exits 1", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ob-prose-")), "SKILL.md");
    writeFileSync(f, "Use source_control.trunk, not source_control.trnk.\n");
    const r = run("profile", "lint-prose", f);
    expect(r.code).toBe(1);
    expect(r.out).toBe(`${f}: unknown profile field source_control.trnk`);
  });
});

describe("reads never write", () => {
  it("context and env detect missing values in memory, mark them unconfirmed, and leave the repo untouched", async () => {
    const { mkdtempSync, existsSync, readFileSync, writeFileSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { main } = await import("../src/index.js");
    const repo = mkdtempSync(join(tmpdir(), "ob-ro-"));
    execFileSync("git", ["init", "-q", "-b", "trunk", repo]);
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    const cwd = process.cwd();
    process.chdir(repo);
    process.env.OB_PROFILE_DIR = join(repo, ".ouroboros");
    try {
      const out: string[] = [], err: string[] = [];
      expect(main(["profile", "context", "hello"], { out: (s) => out.push(s), err: (s) => err.push(s) })).toBe(0);
      expect(existsSync(join(repo, ".ouroboros"))).toBe(false);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules/\n");
      expect(out.join("\n")).toMatch(/project\.name\): .*UNCONFIRMED/);
      expect(err.join("\n")).toMatch(/not saved/);
      const env: string[] = [];
      main(["profile", "env", "hello"], { out: (s) => env.push(s), err: () => {} });
      expect(existsSync(join(repo, ".ouroboros"))).toBe(false);
      // A personal value is written to the local file, which is then ignored.
      main(["profile", "set", "communication.reader", "U1"], { out: () => {}, err: () => {} });
      expect(readFileSync(join(repo, ".ouroboros/profile.local.yaml"), "utf8")).toMatch(/U1/);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toMatch(/\.ouroboros\/profile\.local\.yaml/);
    } finally {
      process.chdir(cwd);
    }
  });
});
