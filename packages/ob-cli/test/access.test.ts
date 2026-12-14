import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessList, accessState, main, PROJECT_NAMES, recordHash, renderAccessList, UNIT_NAMES, writeProofFile, type ProofFile, type Result } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

const NOW = new Date("2026-11-15T12:00:00Z");
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const res = (hours: number, ok = true): Result => ({ at: ago(hours), ok, ms: 12, detail: ok ? "level=info" : "401 Unauthorized" });
/** A unit api, with a logs check. */
const logsUnit = (check: Record<string, unknown>) => ({ units: { api: { paths: ["api/**"], observe: { logs: { check } } } } });
const LOGS = logsUnit({ call: "acme logs --since 5m", expect: "level=" });
const state = (name: Parameters<typeof accessState>[0], values: Record<string, unknown>, file?: Partial<ProofFile>, unconfirmed: string[] = [], unit = "api") =>
  accessState(name, values, new Set(unconfirmed), file ? { record: recordHash(name, values, unit), ...file } : undefined, NOW, unit);

describe("the state of an access", () => {
  it("is not set up without a call, or without the unit a unit's record needs", () => {
    expect(state("logs", {})).toBe("not set up");
    expect(state("logs", logsUnit({ expect: "level=" }))).toBe("not set up");
    expect(accessState("logs", LOGS, new Set(), undefined, NOW)).toBe("not set up");
  });

  it("is never proven with a record and no result for it", () => {
    expect(state("logs", LOGS)).toBe("never proven");
    expect(accessState("logs", LOGS, new Set(), { record: "another record's hash", desk: res(1), headless: res(1) }, NOW, "api")).toBe("never proven");
    expect(state("logs", LOGS, {})).toBe("never proven");
  });

  it("is proven when the desk passed within a day and headless passed at any age", () => {
    expect(state("logs", LOGS, { desk: res(1), headless: res(1) })).toBe("proven");
    expect(state("logs", LOGS, { desk: res(1), headless: res(30) })).toBe("proven");
  });

  it("is desk only when headless failed or never ran", () => {
    expect(state("logs", LOGS, { desk: res(1) })).toBe("desk only");
    expect(state("logs", LOGS, { desk: res(1), headless: res(1, false) })).toBe("desk only");
  });

  it("is stale once the desk result is over a day old", () => {
    expect(state("logs", LOGS, { desk: res(25), headless: res(25) })).toBe("stale");
    expect(state("logs", LOGS, { desk: res(25) })).toBe("stale");
  });

  it("is failing when the desk result failed, whatever headless says", () => {
    expect(state("logs", LOGS, { desk: res(1, false), headless: res(30), lastGood: ago(30) })).toBe("failing");
  });

  it("changes back to never proven when the record changes", () => {
    const file: ProofFile = { record: recordHash("logs", LOGS, "api"), desk: res(1), headless: res(1) };
    expect(accessState("logs", logsUnit({ call: "acme logs --since 1m", expect: "level=" }), new Set(), file, NOW, "api")).toBe("never proven");
  });

  it("hashes an unset setting as the empty string", () => {
    expect(recordHash("logs", logsUnit({ call: "x", expect: "" }), "api")).toBe(recordHash("logs", logsUnit({ call: "x" }), "api"));
  });

  it("treats the environment as set up by the unit's launch, and proven on the desk alone", () => {
    expect(state("environment", { units: { api: { paths: ["api/**"], run: { ready: { url: "http://localhost:3000" } } } } })).toBe("not set up");
    const env = { units: { api: { paths: ["api/**"], run: { launch: "make dev", ready: { url: "http://localhost:3000" } } } } };
    expect(state("environment", env)).toBe("never proven");
    expect(state("environment", env, { desk: res(2) })).toBe("proven");
  });

  it("reads the project's checks and ticket adapter with no unit", () => {
    expect(accessState("docs", { "docs.check.call": "notion search x" }, new Set(), undefined, NOW)).toBe("never proven");
    expect(accessState("source_control", {}, new Set(), undefined, NOW)).toBe("not set up");
    expect(accessState("tickets", { "tickets.adapter": "builtin:github" }, new Set(), undefined, NOW)).toBe("never proven");
  });
});

describe("ob access list", () => {
  afterEach(() => { delete process.env.OB_PROFILE_DIR; delete process.env.OB_STATE_HOME; });

  it("gives a row for each record each unit holds, then the project's, with the state, the age and the call", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-access-"));
    writeProofFile(dir, "logs", { record: recordHash("logs", LOGS, "api"), desk: res(3), headless: res(3), lastGood: ago(3) }, "api");
    const rows = accessList(LOGS, new Set(), dir, NOW);
    expect(rows.map((r) => `${r.part}/${r.name}`)).toEqual(["api/logs", ...PROJECT_NAMES.map((n) => `project/${n}`)]);
    expect(rows[0]).toMatchObject({ state: "proven", age: "3 h", call: "acme logs --since 5m" });
    const text = renderAccessList(rows);
    expect(text).toMatch(/^api\s+logs\s+proven\s+3 h\s+acme logs --since 5m$/m);
    expect(text).toMatch(/^project\s+tickets\s+not set up$/m);
    expect(accessList(LOGS, new Set(), dir, NOW, { part: "api" }).map((r) => r.name)).toEqual([...UNIT_NAMES]);
  });

  it("runs from the command line, as text and as JSON", () => {
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": "schema_version: 6\nunits:\n  api:\n    paths: [api/**]\n    observe:\n      logs:\n        check:\n          call: mcp__plugin_datadog_datadog__search_datadog_logs {}\n" });
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-state-"));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {} };
    expect(main(["access", "list"], io)).toBe(0);
    expect(out.join("\n")).toMatch(/^api\s+logs\s+never proven\s+mcp__plugin_datadog_datadog__search_datadog_logs \{\}$/m);
    out.length = 0;
    expect(main(["access", "list", "--json"], io)).toBe(0);
    const rows = JSON.parse(out.join("\n")) as { part: string; name: string; state: string }[];
    expect(rows.find((r) => r.name === "logs")).toMatchObject({ part: "api", state: "never proven" });
    expect(main(["access", "bogus"], io)).toBe(64);
  });

  it("has no access named checks, since a unit's checks live in its check skill", () => {
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": "schema_version: 8\nunits:\n  api:\n    paths: [api/**]\n" });
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-state-"));
    expect([...UNIT_NAMES, ...PROJECT_NAMES]).not.toContain("checks");
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s) };
    expect(main(["access", "prove", "checks"], io)).toBe(64);
    expect(err.join("\n")).toContain(`checks is not one of ${[...UNIT_NAMES, ...PROJECT_NAMES].join(", ")}`);
    expect(main(["access", "check", "checks"], io)).toBe(64);
    expect(main(["access", "wait", "checks"], io)).toBe(64);
    const out: string[] = [];
    expect(main(["access", "list", "--json"], { out: (s) => out.push(s), err: () => {} })).toBe(0);
    expect((JSON.parse(out.join("\n")) as { name: string }[]).map((r) => r.name)).not.toContain("checks");
  });
});
