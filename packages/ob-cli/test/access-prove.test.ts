import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, proveAccess, readProofFile, recordHash, writeProofFile, type ProveInput } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

/** A scratch repo root with stub programs under bin/. */
function repo(stubs: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ob-prove-"));
  mkdirSync(join(root, "bin"));
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, "bin", name), 0o755);
  }
  return root;
}

const NOW = new Date("2026-11-15T12:00:00Z");
const input = (root: string, values: Record<string, unknown>, extra: Partial<ProveInput> = {}): ProveInput =>
  ({ root, stateDir: join(root, ".state"), values, unconfirmed: new Set(), now: NOW, part: "api", ...extra });
/** A unit api with a logs check. */
const logsUnit = (check: Record<string, unknown>) => ({ units: { api: { paths: ["api/**"], observe: { logs: { check } } } } });

describe("a command check", () => {
  const logs = logsUnit({ call: "./bin/logs --since 5m", expect: "level=" });

  it("passes when the call exits 0 and its output matches what the check expects", () => {
    const root = repo({ logs: 'echo "ts=1 level=info msg=started"' });
    const r = proveAccess("logs", input(root, logs));
    expect(r).toMatchObject({ code: 0, ok: true });
    const file = readProofFile(join(root, ".state"), "logs", "api")!;
    expect(file.record).toBe(recordHash("logs", logs, "api"));
    expect(file.desk).toMatchObject({ ok: true, at: NOW.toISOString(), detail: "ts=1 level=info msg=started" });
    expect(file.lastGood).toBe(NOW.toISOString());
  });

  it("fails when the call exits non-zero, keeping its output as the reason", () => {
    const root = repo({ logs: 'echo "401 Unauthorized: run acme login" >&2; exit 1' });
    const r = proveAccess("logs", input(root, logs));
    expect(r).toMatchObject({ code: 1, ok: false });
    expect(r.detail).toContain("401 Unauthorized");
    expect(readProofFile(join(root, ".state"), "logs", "api")!.desk?.ok).toBe(false);
  });

  it("fails when the output doesn't match, and wants some output when nothing is expected", () => {
    expect(proveAccess("logs", input(repo({ logs: "echo nothing here" }), logs)).ok).toBe(false);
    const quiet = logsUnit({ call: "./bin/logs", expect: "" });
    expect(proveAccess("logs", input(repo({ logs: "true" }), quiet)).ok).toBe(false);
    expect(proveAccess("logs", input(repo({ logs: "echo row" }), quiet)).ok).toBe(true);
  });

  it("fails, naming the setting, when what the check expects is not a valid regular expression", () => {
    const r = proveAccess("logs", input(repo({ logs: "echo level=info" }), logsUnit({ call: "./bin/logs", expect: "level=(" })));
    expect(r).toMatchObject({ code: 1, ok: false });
    expect(r.detail).toMatch(/units\.api\.observe\.logs\.check\.expect is not a valid regular expression/);
  });

  it("proves the project's own checks with no unit, stored as the project's", () => {
    const root = repo({ docs: "echo 'Design notes'" });
    const r = proveAccess("docs", input(root, { "docs.check.call": "./bin/docs", "docs.check.expect": "Design" }));
    expect(r).toMatchObject({ code: 0, ok: true });
    expect(readProofFile(join(root, ".state"), "docs")?.desk?.ok).toBe(true);
  });

  it("redacts what it stores", () => {
    const root = repo({ logs: `echo "level=info token=ghp_${"a".repeat(36)} at $HOME/x"` });
    proveAccess("logs", input(root, logs));
    const stored = readFileSync(join(root, ".state", "access", "api", "logs.json"), "utf8");
    expect(stored).not.toContain("ghp_");
    expect(stored).toContain("[redacted");
  });

  it("has nothing to prove without a record, or without a unit for a unit's name", () => {
    expect(proveAccess("logs", input(repo({}), {}))).toMatchObject({ code: 2 });
    expect(proveAccess("logs", input(repo({}), logs, { part: undefined }))).toMatchObject({ code: 2, detail: expect.stringMatching(/belongs to a unit/) });
  });
});

describe("the tickets proof", () => {
  it("lists one issue through gh for the built-in GitHub adapter, in the profile's repo", () => {
    const root = repo({ gh: 'echo "$@" > "$(dirname "$0")/../gh-args.txt"; echo "[{\\"number\\":1}]"' });
    const saved = process.env.PATH;
    process.env.PATH = `${join(root, "bin")}:${saved}`;
    try {
      expect(proveAccess("tickets", input(root, { "tickets.adapter": "builtin:github", "project.repo": "acme/shop" }))).toMatchObject({ code: 0, ok: true });
    } finally { process.env.PATH = saved; }
    expect(readFileSync(join(root, "gh-args.txt"), "utf8").trim()).toBe("issue list --limit 1 --json number -R acme/shop");
  });

  it("has nothing to prove for an adapter ob does not run yet", () => {
    const o = proveAccess("tickets", input(repo({}), { "tickets.adapter": "node tools/linear.mjs" }));
    expect(o).toMatchObject({ code: 2 });
    expect(o.detail).toMatch(/builtin:github/);
  });
});

describe("--try", () => {
  const logs = logsUnit({ call: "./bin/logs", expect: "" });

  it("proves a candidate absent from the profile, under the candidate's hash", () => {
    const root = repo({ logs: "echo row" });
    const r = proveAccess("logs", input(root, { units: { api: { paths: ["api/**"] } } }, { tries: { "units.api.observe.logs.check.call": "./bin/logs" } }));
    expect(r.ok).toBe(true);
    expect(readProofFile(join(root, ".state"), "logs", "api")!.record).toBe(recordHash("logs", logs, "api"));
  });

  it("leaves a working setup's result alone when a candidate fails", () => {
    const root = repo({ logs: "echo row", broken: "exit 1" });
    const state = join(root, ".state");
    const good = { record: recordHash("logs", logs, "api"), desk: { at: NOW.toISOString(), ok: true, ms: 5, detail: "row" }, lastGood: NOW.toISOString() };
    writeProofFile(state, "logs", good, "api");
    const r = proveAccess("logs", input(root, logs, { tries: { "units.api.observe.logs.check.call": "./bin/broken" } }));
    expect(r.ok).toBe(false);
    expect(readProofFile(state, "logs", "api")).toEqual(good);
  });
});

describe("ob access prove", () => {
  afterEach(() => { delete process.env.OB_PROFILE_DIR; delete process.env.OB_STATE_HOME; });
  const ONE_UNIT = "schema_version: 6\nunits:\n  api:\n    paths: [api/**]\n";

  it("keeps a marker in the state folder while it runs, and removes it when done", () => {
    // The proof itself lists the state folder, so it sees the marker the prover keeps.
    const root = repo({ logs: 'find "$OB_STATE_HOME" -name ".running-*"; echo level=info' });
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": ONE_UNIT });
    const state = mkdtempSync(join(tmpdir(), "ob-state-"));
    process.env.OB_STATE_HOME = state;
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(main(["access", "prove", "logs", "--try", "units.api.observe.logs.check.call=./bin/logs"], io)).toBe(0);
    } finally { process.chdir(cwd); }
    expect(out.join("\n")).toMatch(/\/access\/\.running-\d+/);
    expect(readdirSync(state, { recursive: true }).map(String).filter((f) => f.includes(".running-"))).toEqual([]);
  });

  it("proves from the command line, with --try values, and exits by the outcome", () => {
    const root = repo({ logs: "echo level=info" });
    process.env.OB_PROFILE_DIR = profileDirWith({ "profile.yaml": ONE_UNIT });
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-state-"));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(main(["access", "prove", "logs", "--try", "units.api.observe.logs.check.call=./bin/logs", "--try", "units.api.observe.logs.check.expect=level="], io)).toBe(0);
      expect(out.join("\n")).toMatch(/^logs\s+proven/m);
      expect(main(["access", "prove", "logs"], io)).toBe(2);
      expect(main(["access", "prove", "logs", "--try", "nonsense"], io)).toBe(64);
      expect(main(["access", "prove"], io)).toBe(64);
    } finally { process.chdir(cwd); }
  });
});
