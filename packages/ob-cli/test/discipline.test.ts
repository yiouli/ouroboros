import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { breakingChanges, fieldsWithoutUsers, FIELDS, loadProfile, SCHEMA_VERSION, sectionOf, snapshot, unbumpedBreaks, unknownProsePaths, unknownReads, type Baseline } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

const history = join(import.meta.dirname, "../schema-history");
const baseline = (): Baseline => JSON.parse(readFileSync(join(history, "released.json"), "utf8")) as Baseline;
/** The released baseline without the fields a raised version retired or retyped on purpose, for the teeth cases. */
const kept = (): Baseline => { const b = baseline(); const now = snapshot(); return { ...b, fields: Object.fromEntries(Object.entries(b.fields).filter(([k, t]) => now[k] === t)) }; };

describe("schema discipline", () => {
  it("gives every field at least one reader, and every entry in a skill or agent list names a field", () => {
    expect(fieldsWithoutUsers()).toEqual([]);
    expect(unknownReads()).toEqual([]);
  });

  it("keeps one generated baseline of the last release, and no snapshot per version", () => {
    expect(readdirSync(history)).toEqual(["released.json"]);
    expect(baseline().schema_version).toBeLessThanOrEqual(SCHEMA_VERSION);
  });

  it("changes no released field without a version bump", () => {
    expect(unbumpedBreaks(baseline())).toEqual([]);
  });

  it("fails when a released key is retyped without a version bump", () => {
    const current = snapshot();
    delete current["source_control.trunk"];
    current["project.repo"] = "string[]";
    const base = kept();
    expect(unbumpedBreaks(base, current, base.schema_version)).toEqual([
      "project.repo changed type from string to string[]",
      "source_control.trunk was removed or renamed",
    ]);
    expect(unbumpedBreaks(base, current, base.schema_version + 1)).toEqual([]);
  });

  it("catches a removed or retyped field against any snapshot (teeth)", () => {
    const current = snapshot();
    delete current["source_control.trunk"];
    expect(breakingChanges(kept().fields, current)).toEqual(["source_control.trunk was removed or renamed"]);
  });

  it("migrates and validates a fixture from every released version", () => {
    for (const file of readdirSync(join(import.meta.dirname, "fixtures/profiles"))) {
      const text = readFileSync(join(import.meta.dirname, "fixtures/profiles", file, "profile.yaml"), "utf8");
      const p = loadProfile({ dir: profileDirWith({ "profile.yaml": text }) });
      expect(p.values["project.name"], file).toBe("shop");
    }
    for (let v = 1; v <= SCHEMA_VERSION; v++) expect(readdirSync(join(import.meta.dirname, "fixtures/profiles"))).toContain(`v${v}`);
  });

  it("finds profile paths in prose that the schema lacks", () => {
    const prose = "Read source_control.trunk and source_control.trnk, then deploy.preview.ecr_repo and environments.";
    expect(unknownProsePaths(prose)).toEqual(["source_control.trnk"]);
    expect(Object.keys(FIELDS).every((k) => unknownProsePaths(k).length === 0)).toBe(true);
  });

  it("does not read a file name that starts with a topic as a profile path", () => {
    expect(unknownProsePaths("See design.md, deploy.sh and proof.mp4 beside audit.json.")).toEqual([]);
  });

  it("does not read a camel-case JSON key that starts with a topic as a profile path", () => {
    expect(unknownProsePaths("Set `observability.cannotSee` in the persona file.")).toEqual([]);
  });

  it("has no setting under the core prefix", () => {
    expect(Object.keys(FIELDS).filter((k) => k.startsWith("core."))).toEqual([]);
  });

  it("gives each topic one notes setting", () => {
    expect(sectionOf("source_control.checks.test")).toBe("source_control");
    expect(Object.keys(FIELDS).filter((k) => k.endsWith(".notes")).every((k) => sectionOf(k) === k.slice(0, -".notes".length))).toBe(true);
  });
});
