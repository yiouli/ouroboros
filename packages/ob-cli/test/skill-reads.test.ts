import { cpSync, mkdtempSync, renameSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIELDS, fieldsFor, ProfileError, readers, readsOf } from "../src/index.js";

const fixturePlugin = join(import.meta.dirname, "fixtures/plugin");
const copyOfPlugin = () => {
  const dir = join(mkdtempSync(join(tmpdir(), "ob-plugin-")), "plugin");
  cpSync(fixturePlugin, dir, { recursive: true });
  return dir;
};
const keys = (skill: string, root: string) => fieldsFor(skill, FIELDS, root).map(([k]) => k);

describe("readsOf", () => {
  it("reads a skill's list from its own file", () => {
    expect(readsOf("beta", fixturePlugin)).toEqual(["tickets.adapter"]);
  });

  it("reads an agent's list the same way", () => {
    expect(readsOf("helper", fixturePlugin)).toEqual(["source_control.trunk"]);
  });

  it("refuses a name that no skill or agent file carries", () => {
    expect(() => readsOf("gamma", fixturePlugin)).toThrow(/unknown skill gamma. Known: alpha, beta, helper/);
  });
});

describe("fieldsFor", () => {
  it("returns exactly the listed settings, in schema order and not list order", () => {
    expect(keys("alpha", fixturePlugin)).toEqual(["project.name", "source_control.trunk", "docs.check.call"]);
  });

  it("refuses a list entry that names no setting, naming the file", () => {
    const dir = copyOfPlugin();
    const file = join(dir, "skills/beta/SKILL.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("tickets.adapter", "tracker.kinds"));
    expect(() => fieldsFor("beta", FIELDS, dir)).toThrow(new RegExp(`${file}.*tracker.kinds`));
  });

  it("gives a renamed skill the same settings, with no other file edited", () => {
    const dir = copyOfPlugin();
    renameSync(join(dir, "skills/alpha"), join(dir, "skills/omega"));
    const file = join(dir, "skills/omega/SKILL.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("name: alpha", "name: omega"));
    expect(keys("omega", dir)).toEqual(keys("alpha", fixturePlugin));
  });
});

describe("readers", () => {
  it("maps each setting to the skills and agents that list it", () => {
    const r = readers(FIELDS, fixturePlugin);
    expect(r["source_control.trunk"]).toEqual(["alpha", "helper"]);
    expect(r["tickets.adapter"]).toEqual(["beta"]);
    expect(r["docs.check.expect"]).toEqual([]);
  });
});

describe("ProfileError", () => {
  it("is exported", () => {
    expect(new ProfileError("x")).toBeInstanceOf(Error);
  });
});

describe("frontmatter that is not valid YAML", () => {
  it("still yields the list, because a description may hold a colon", () => {
    expect(readsOf("beta", fixturePlugin)).toEqual(["tickets.adapter"]);
  });
});
