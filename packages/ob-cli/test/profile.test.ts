import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadProfile, migrateProfile, ProfileError, SCHEMA_VERSION, type Tree } from "../src/index.js";
import { fixture, profileDirWith, read } from "./helpers.js";

describe("loadProfile", () => {
  it("returns defaults when the project has no profile yet", () => {
    const p = loadProfile({ dir: profileDirWith() });
    expect(p.exists).toBe(false);
    expect(p.values["communication.reader_model"]).toBe("sonnet");
    expect(p.defaulted.has("communication.reader_model")).toBe(true);
    expect(p.values["source_control.trunk"]).toBeUndefined();
  });

  it("reads the v1 fixture, whose unconfirmed check the migration forgets", () => {
    const p = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") }) });
    expect(p.values["source_control.trunk"]).toBe("main");
    expect([...p.unconfirmed]).toEqual([]);
  });

  it("merges profile.local.yaml's personal fields with the committed file's shared ones", () => {
    const p = loadProfile({
      dir: profileDirWith({
        "profile.yaml": "schema_version: 7\nsource_control:\n  trunk: main\n",
        "profile.local.yaml": "schema_version: 7\ncommunication:\n  reader: an engineer\n  reader_model: opus\n",
      }),
    });
    expect(p.values["source_control.trunk"]).toBe("main");
    expect(p.values["communication.reader"]).toBe("an engineer");
    expect(p.values["communication.reader_model"]).toBe("opus");
  });

  it("refuses a personal field in the committed file and says where it goes", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 7\ncommunication: { reader: U1 }\n" });
    expect(() => loadProfile({ dir })).toThrow(/communication.reader is personal. Move it to profile.local.yaml/);
  });

  it("refuses a shared field, or meta, in the personal file and says where it goes", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 7\n", "profile.local.yaml": "schema_version: 7\nsource_control: { trunk: mine }\nmeta: { unconfirmed: [source_control.trunk] }\n" });
    let err: unknown;
    try { loadProfile({ dir }); } catch (e) { err = e; }
    expect((err as ProfileError).problems).toEqual([
      "profile.local.yaml: source_control.trunk is shared. Set it in profile.yaml, which every checkout reads",
      "profile.local.yaml: meta.unconfirmed belongs in profile.yaml",
    ]);
  });

  it("names an unknown field and suggests the nearest one", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 2\nsource_control:\n  trnk: main\n" });
    expect(() => loadProfile({ dir })).toThrow(/unknown field source_control.trnk. Did you mean source_control.trunk\?/);
  });

  it("reports a wrong type with the expected type", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 7\nsource_control:\n  trunk: [main]\nunits:\n  web: { paths: [web/**], run: { driver: { surface: fancy } } }\n" });
    let err: unknown;
    try { loadProfile({ dir }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProfileError);
    expect((err as ProfileError).problems).toEqual([
      'profile.yaml: source_control.trunk must be string, got ["main"]',
      'profile.yaml: units.web.run.driver.surface must be one of cli, server, gui, library, agent, got "fancy"',
    ]);
  });

  it("reads an older profile through its migrations in order, writing nothing, and says so", () => {
    const text = "schema_version: 1\ncore:\n  project: { old_name: shop }\n";
    const dir = profileDirWith({ "profile.yaml": text });
    const migrations = {
      1: (t: Tree) => { const core = t.core as { project: Record<string, unknown> }; return { ...t, core: undefined, project: { name: core.project.old_name } }; },
      2: (t: Tree) => ({ ...t, touched: undefined }),
    };
    const p = loadProfile({ dir, currentVersion: 3, migrations });
    expect(p.values["project.name"]).toBe("shop");
    expect(p.notices[0]).toMatch(/profile.yaml is at schema v1; ob reads it as v3, and ob profile migrate writes it$/);
    expect(read(dir, "profile.yaml")).toBe(text);
  });

  it("writes the migrated profile only when asked, through migrateProfile", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 1\ncore:\n  project: { old_name: shop }\n" });
    const migrations = {
      1: (t: Tree) => { const core = t.core as { project: Record<string, unknown> }; return { ...t, core: undefined, project: { name: core.project.old_name } }; },
      2: (t: Tree) => ({ ...t, touched: undefined }),
    };
    const notices = migrateProfile({ dir, currentVersion: 3, migrations });
    expect(notices[0]).toMatch(/migrated .*profile.yaml from schema v1 to v3/);
    expect(read(dir, "profile.yaml")).toContain("schema_version: 3");
    expect(read(dir, "profile.yaml")).not.toContain("old_name");
  });

  it("fails when a migration step is missing", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 1\n" });
    expect(() => loadProfile({ dir, currentVersion: 3, migrations: { 1: (t) => t } })).toThrow(/no migration from schema v2 to v3/);
  });

  it("refuses a profile written by a newer plugin instead of dropping its fields", () => {
    const dir = profileDirWith({ "profile.yaml": stringify({ schema_version: SCHEMA_VERSION + 1, future: { field: 1 } }) });
    expect(() => loadProfile({ dir })).toThrow(new RegExp(`written for profile schema v${SCHEMA_VERSION + 1}, and this ob knows v${SCHEMA_VERSION}. Upgrade the ouroboros plugin`));
  });

  it("never writes anything when the profile is current", () => {
    const dir = profileDirWith();
    loadProfile({ dir });
    expect(existsSync(join(dir, "profile.yaml"))).toBe(false);
  });
});
