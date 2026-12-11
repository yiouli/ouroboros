import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseIndexDir, indexDirectory, seedFolderMemory } from "./indexDir.ts";

const SETTINGS = `machine: test-box
owners: [U0OWNER]
slack:
  app_token: xapp-test
  bot_token: xoxb-test
  team_id: T0TEST
web:
  port: 4000
projects: []
`;

describe("index folder (design §6.1)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ccv-index-dir-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("points the index at <state dir>/index when a settings file loads", () => {
    const stateDir = join(root, "state");
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, "config.yaml"), SETTINGS);
    const env: NodeJS.ProcessEnv = { PIXIE_RELAY_STATE_DIR: stateDir };

    chooseIndexDir(undefined, env);

    expect(env.CC_INDEX_DIR).toBe(join(stateDir, "index"));
    expect(indexDirectory(join(root, "home"), env)).toBe(join(stateDir, "index"));
  });

  it("keeps a CC_INDEX_DIR already set, and falls back to ~/.command-center with no settings", () => {
    const stateDir = join(root, "state");
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, "config.yaml"), SETTINGS);
    const set: NodeJS.ProcessEnv = { PIXIE_RELAY_STATE_DIR: stateDir, CC_INDEX_DIR: "/elsewhere" };
    chooseIndexDir(undefined, set);
    expect(set.CC_INDEX_DIR).toBe("/elsewhere");

    const none: NodeJS.ProcessEnv = { PIXIE_RELAY_STATE_DIR: join(root, "no-state") };
    chooseIndexDir(undefined, none);
    expect(none.CC_INDEX_DIR).toBeUndefined();
    expect(indexDirectory(join(root, "home"), none)).toBe(join(root, "home", ".command-center"));
  });

  it("gives two services on two state folders two index folders", () => {
    const dirs = ["a", "b"].map((name) => {
      const stateDir = join(root, name);
      mkdirSync(stateDir);
      writeFileSync(join(stateDir, "config.yaml"), SETTINGS);
      const env: NodeJS.ProcessEnv = { PIXIE_RELAY_STATE_DIR: stateDir };
      chooseIndexDir(undefined, env);
      return env.CC_INDEX_DIR;
    });
    expect(dirs).toEqual([join(root, "a", "index"), join(root, "b", "index")]);
  });

  it("copies the home folder's folder memory once and leaves the original in place", () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".command-center"), { recursive: true });
    const legacy = join(home, ".command-center", "folders.json");
    writeFileSync(legacy, '{"remembered":1}');
    const indexDir = join(root, "state", "index");

    seedFolderMemory(indexDir, home);
    expect(readFileSync(join(indexDir, "folders.json"), "utf8")).toBe('{"remembered":1}');
    expect(existsSync(legacy)).toBe(true);

    // The index's own memory, once it exists, is never overwritten by the old one.
    writeFileSync(join(indexDir, "folders.json"), '{"newer":1}');
    seedFolderMemory(indexDir, home);
    expect(readFileSync(join(indexDir, "folders.json"), "utf8")).toBe('{"newer":1}');
  });

  it("copies nothing when the home folder has no folder memory", () => {
    const indexDir = join(root, "state", "index");
    seedFolderMemory(indexDir, join(root, "home"));
    expect(existsSync(join(indexDir, "folders.json"))).toBe(false);
  });
});
