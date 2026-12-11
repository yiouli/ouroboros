import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProfile, setField } from "../src/index.js";
import { fixture, profileDirWith, read } from "./helpers.js";

describe("setField", () => {
  it("records a value as unconfirmed when asked, and a later plain set confirms it", () => {
    const dir = profileDirWith();
    expect(setField("source_control.trunk", "main", { dir, unconfirmed: true })).toMatch(/\(unconfirmed\)$/);
    expect([...loadProfile({ dir }).unconfirmed]).toContain("source_control.trunk");
    setField("source_control.trunk", "main", { dir });
    expect(loadProfile({ dir }).unconfirmed.has("source_control.trunk")).toBe(false);
  });

  it("refuses to downgrade a confirmed value to unconfirmed", () => {
    const dir = profileDirWith();
    setField("source_control.trunk", "main", { dir });
    expect(() => setField("source_control.trunk", "dev", { dir, unconfirmed: true })).toThrow(/confirmed/);
    expect(loadProfile({ dir }).values["source_control.trunk"]).toBe("main");
  });

  it("creates the profile with its schema version on first write", () => {
    const dir = profileDirWith();
    setField("source_control.trunk", "main", { dir });
    expect(read(dir, "profile.yaml")).toBe("schema_version: 8\nsource_control:\n  trunk: main\n");
  });

  it("keeps comments and clears the field from meta.unconfirmed", () => {
    const dir = profileDirWith({ "profile.yaml": `${fixture("profiles/v8/profile.yaml")}    run:\n      launch: pnpm dev\nmeta:\n  unconfirmed: [units.shop.run.launch]\n` });
    setField("units.shop.run.launch", "pnpm start", { dir });
    const text = read(dir, "profile.yaml");
    expect(text).toContain("# The v7 fixture as version 8 holds it");
    expect(text).toContain("pnpm start");
    expect(text).not.toContain("unconfirmed");
    expect(loadProfile({ dir }).unconfirmed.size).toBe(0);
  });

  it("refuses a unit's check as an unknown setting, since a unit's checks live in its check skill", () => {
    const dir = profileDirWith({ "profile.yaml": fixture("profiles/v8/profile.yaml") });
    expect(() => setField("units.shop.checks.test.command", "x", { dir })).toThrow(/checks\.test\.command is not a setting of a unit/);
    expect(read(dir, "profile.yaml")).toBe(fixture("profiles/v8/profile.yaml"));
  });

  it("routes a personal field to profile.local.yaml, and a shared one to profile.yaml alone", () => {
    const dir = profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") });
    expect(setField("communication.reader_model", "opus", { dir })).toMatch(/in profile.local.yaml$/);
    expect(read(dir, "profile.local.yaml")).toContain("reader_model: opus");
    expect(read(dir, "profile.yaml")).not.toContain("opus");
    setField("source_control.trunk", "dev", { dir });
    expect(read(dir, "profile.local.yaml")).not.toContain("dev");
    expect(read(dir, "profile.local.yaml")).not.toContain("pending");
  });

  it("parses lists and maps by the field's type", () => {
    const dir = profileDirWith();
    setField("communication.reader_knows", "the dashboard, the relay", { dir });
    setField("communication.reader_words", '{"envd":"the environment service"}', { dir });
    const v = loadProfile({ dir }).values;
    expect(v["communication.reader_knows"]).toEqual(["the dashboard", "the relay"]);
    expect(v["communication.reader_words"]).toEqual({ envd: "the environment service" });
  });

  it("refuses an unknown field and creates no file", () => {
    const dir = profileDirWith();
    expect(() => setField("source_control.trnk", "main", { dir })).toThrow(/unknown field source_control.trnk. Did you mean source_control.trunk\?/);
    expect(existsSync(join(dir, "profile.yaml"))).toBe(false);
  });

  it("refuses a value of the wrong type", () => {
    const dir = profileDirWith();
    expect(() => setField("units.web.run.driver.surface", "fancy", { dir })).toThrow(/one of cli, server, gui, library, agent/);
    expect(() => setField("communication.reader_words", "[1]", { dir })).toThrow(/expected map/);
  });
});
