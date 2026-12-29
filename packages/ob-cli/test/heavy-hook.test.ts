import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heavyHook } from "../src/hooks.js";
import { recordPeak, type Machine } from "../src/usage.js";
import { repoStateDir } from "../src/work.js";
import { fixtureRepo } from "./proof-repo.js";

const machine: Machine = { cores: 16, memoryGb: 32, diskMbps: 160 };
let root: string;
let home: string;
let started: string[];
const bash = (command: string, session = "s-1") => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: session, cwd: root });
const run = (command: string, env: Record<string, string> = {}, session?: string) =>
  heavyHook(bash(command, session), { env: { OB_STATE_HOME: home, ...env }, machine, start: (c) => started.push(c) });
const place = (p: string) => writeFileSync(join(root, ".ouroboros/profile.yaml"), `schema_version: 9\nsource_control:\n  trunk: main\nheavy:\n  place: ${p}\nunits:\n  api:\n    paths: ['api/**']\n`);

beforeEach(() => {
  root = fixtureRepo();
  home = mkdtempSync(join(tmpdir(), "ob-heavy-home-"));
  process.env.OB_STATE_HOME = home;
  started = [];
  mkdirSync(join(root, ".claude/skills/check-api"), { recursive: true });
  mkdirSync(join(root, ".ouroboros"), { recursive: true });
  recordPeak(repoStateDir(root), "pnpm test", { cpu: 3, memoryGb: 1, diskMbps: 2 });
  recordPeak(repoStateDir(root), "git status", { cpu: 0.1, memoryGb: 0.1, diskMbps: 0 });
});
afterEach(() => { delete process.env.OB_STATE_HOME; });

describe("the heavy hook, with heavy work in the remote environment", () => {
  beforeEach(() => place("pixie"));

  it("stops the first try at a heavy command, naming its peak, the environment and the unit's skills, and measures nothing", () => {
    const r = run("cd packages/x && pnpm --filter x test");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("pnpm test");
    expect(r.stderr).toContain("3.0 cores");
    expect(r.stderr).toMatch(/remote environment/);
    expect(r.stderr).toContain("check-api");
    expect(r.stderr).toMatch(/same command again runs it here/);
    expect(started).toEqual([]);
  });

  it("lets the second try through with the same words as context, and measures it", () => {
    expect(run("pnpm test").code).toBe(2);
    const r = run("pnpm test");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pnpm test");
    expect(started).toEqual(["pnpm test"]);
    expect(run("pnpm test", {}, "s-2").code).toBe(2);
  });

  it("lets a light command through and measures it", () => {
    expect(run("git status").code).toBe(0);
    expect(run("ls").code).toBe(0);
    expect(started).toEqual(["git status", "ls"]);
  });

  it("does nothing inside the remote environment", () => {
    expect(run("pnpm test", { OB_REMOTE_ENV: "1" })).toEqual({ code: 0 });
  });
});

it("never stops a heavy command when the engineer chose this machine, and still measures it", () => {
  place("local");
  expect(run("pnpm test")).toEqual({ code: 0 });
  expect(started).toEqual(["pnpm test"]);
});
