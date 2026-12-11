import { describe, expect, it } from "vitest";
import { envName, fieldsFor, loadProfile, renderContext, renderEnv, skillNames } from "../src/index.js";
import { fixture, profileDirWith } from "./helpers.js";

const v1 = () => loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") }) });

describe("renderContext", () => {
  it("lists a skill's fields with values and descriptions", () => {
    const out = renderContext(v1(), "z-communication-confirm-request");
    expect(out).toMatch(/^Project settings for z-communication-confirm-request \(schema v8, validated\):/);
    expect(out).toContain("- Repository (project.repo): acme/shop. The GitHub repository as owner/name.");
    expect(out).toContain("- Trunk (source_control.trunk): main.");
  });

  it("marks an unconfirmed field so the skill asks before relying on it", () => {
    const p = loadProfile({ dir: profileDirWith({ "profile.yaml": `${fixture("profiles/v8/profile.yaml")}    run:\n      launch: pnpm dev\nmeta:\n  unconfirmed: [units.shop.run.launch]\n` }) });
    expect(renderContext(p, "hello")).toMatch(/- shop: paths \*\*; set: .*run\.launch \[UNCONFIRMED\]/);
  });

  it("shows a value's default", () => {
    expect(renderContext(v1(), "hello")).toContain("- Reader model (communication.reader_model): sonnet (default).");
  });

  it("does not show one skill the settings only another skill reads", () => {
    expect(renderContext(v1(), "z-communication-confirm-request")).not.toContain("tickets.adapter");
  });

  it("refuses an unknown skill", () => {
    expect(() => renderContext(v1(), "z-nope")).toThrow(/unknown skill z-nope/);
  });
});

describe("fieldsFor hello", () => {
  it("gives hello the settings it surveys and the reader's, for the questions it has read", () => {
    const mine = new Set(fieldsFor("hello").map(([k]) => k));
    for (const k of ["project.name", "source_control.trunk", "units", "tickets.adapter", "docs.check.call", "source_control.check.call", "communication.reader_words"]) expect(mine).toContain(k);
  });
});

describe("renderEnv", () => {
  it("exports shell-quoted variables, with lists space-joined and unset fields empty", () => {
    const p = v1();
    p.values["communication.reader_knows"] = ["the dashboard", "the relay"];
    const out = renderEnv(p, "hello");
    expect(out).toContain("export OB_SOURCE_CONTROL_TRUNK='main'");
    expect(out).toContain("export OB_COMMUNICATION_READER_KNOWS='the dashboard the relay'");
    expect(out).toContain("export OB_TICKETS_ADAPTER=''");
  });

  it("quotes values that hold a single quote", () => {
    const p = v1();
    p.values["project.name"] = "it's";
    expect(renderEnv(p, "build")).toBe("");
    expect(renderEnv(p, "hello")).toContain(`export OB_PROJECT_NAME='it'\\''s'`);
  });

  it("gives no two fields of one skill the same variable", () => {
    for (const skill of skillNames()) {
      const names = fieldsFor(skill).map(([k]) => envName(k));
      expect(names.length, skill).toBe(new Set(names).size);
    }
  });
});
