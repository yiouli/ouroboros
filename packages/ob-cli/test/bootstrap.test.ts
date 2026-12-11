import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrap, init, loadProfile, redetect, renderContext, setField } from "../src/index.js";
import { fakeRun, gitAnswers, pnpmMonorepo } from "./repos.js";

describe("bootstrap", () => {
  it("detects a skill's missing fields on first context, as unconfirmed, and ignores the local file", () => {
    const root = pnpmMonorepo();
    const dir = join(root, ".ouroboros");
    const notices = bootstrap("z-communication-confirm-request", { dir, run: fakeRun(gitAnswers) });
    expect(notices.some((n) => n.startsWith("detected source_control.trunk"))).toBe(true);
    const p = loadProfile({ dir });
    expect(p.values["source_control.trunk"]).toBe("main");
    expect(p.unconfirmed.has("source_control.trunk")).toBe(true);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(".ouroboros/profile.local.yaml\n");
    expect(renderContext(p, "z-communication-confirm-request")).toMatch(/Trunk \(source_control.trunk\): main\. .*UNCONFIRMED/);
  });

  it("runs only the detectors that skill needs", () => {
    const root = pnpmMonorepo();
    const run = fakeRun(gitAnswers);
    bootstrap("build", { dir: join(root, ".ouroboros"), run });
    expect(run.calls).toEqual([]);
    expect(loadProfile({ dir: join(root, ".ouroboros") }).values["source_control.trunk"]).toBeUndefined();
  });

  it("never runs a detector twice, even when it found nothing", () => {
    const root = pnpmMonorepo();
    const dir = join(root, ".ouroboros");
    const first = fakeRun({});
    bootstrap("z-communication-confirm-request", { dir, run: first });
    expect(first.calls.length).toBeGreaterThan(0);
    const second = fakeRun({});
    expect(bootstrap("z-communication-confirm-request", { dir, run: second })).toEqual([]);
    expect(second.calls).toEqual([]);
  });

  it("leaves a value the user already set alone", () => {
    const root = pnpmMonorepo();
    const dir = join(root, ".ouroboros");
    setField("source_control.trunk", "develop", { dir });
    bootstrap("z-communication-confirm-request", { dir, run: fakeRun(gitAnswers) });
    const p = loadProfile({ dir });
    expect(p.values["source_control.trunk"]).toBe("develop");
    expect(p.unconfirmed.has("source_control.trunk")).toBe(false);
  });
});

describe("redetect", () => {
  it("re-runs one field's detector and marks it unconfirmed again", () => {
    const root = pnpmMonorepo();
    const dir = join(root, ".ouroboros");
    setField("source_control.trunk", "old", { dir });
    expect(redetect("source_control.trunk", { dir, run: fakeRun(gitAnswers) })).toMatch(/trunk = "main" in profile.yaml \(unconfirmed\)/);
    expect(loadProfile({ dir }).unconfirmed.has("source_control.trunk")).toBe(true);
  });

  it("refuses a field no detector fills", () => {
    const dir = join(pnpmMonorepo(), ".ouroboros");
    expect(() => redetect("tickets.adapter", { dir })).toThrow(/is not detected from the repo. Ask the user/);
  });
});

describe("init", () => {
  it("creates .ouroboros/ and fills everything the repo can answer", () => {
    const root = pnpmMonorepo();
    const dir = join(root, ".ouroboros");
    const notices = init({ dir, run: fakeRun(gitAnswers) });
    expect(existsSync(join(dir, "profile.yaml"))).toBe(true);
    expect(notices.at(-1)).toMatch(/holds \d+ detected value\(s\); \d+ await confirmation$/);
    const p = loadProfile({ dir });
    expect(p.values["project.repo"]).toBe("acme/shop");
    expect([...p.unconfirmed].sort()).toEqual(["project.name", "project.repo", "source_control.trunk"]);
  });
});
