import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAccess, readProofFile, recordHash, writeProofFile, type ProofFile } from "../src/index.js";

const NOW = new Date("2026-11-15T12:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const saved = { ...process.env };
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ob-check-"));
  mkdirSync(join(root, "bin"));
  // The logs tool counts its own runs, so a test can tell whether the proof ran again.
  writeFileSync(join(root, "bin", "logs"), `#!/bin/sh\necho run >> "${root}/runs.log"\n[ -f "${root}/broken" ] && { echo "401 Unauthorized" >&2; exit 1; }\necho level=info\n`);
  chmodSync(join(root, "bin", "logs"), 0o755);
});
afterEach(() => { process.env = { ...saved }; });

const logs = { units: { api: { paths: ["api/**"], observe: { logs: { check: { call: "./bin/logs --since 5m", expect: "level=" } } } } } };
const input = { get root() { return root; }, get stateDir() { return join(root, ".state"); }, values: logs as Record<string, unknown>, unconfirmed: new Set<string>(), now: NOW, part: "api" };
const seed = (desk: number, headless: number, ok = true) => writeProofFile(join(root, ".state"), "logs",
  { record: recordHash("logs", logs, "api"), desk: { at: ago(desk), ok, ms: 4, detail: "level=info" }, headless: { at: ago(headless), ok: true, ms: 4, detail: "level=info" }, lastGood: ago(desk) } satisfies ProofFile, "api");
const runs = () => (existsSync(join(root, "runs.log")) ? readFileSync(join(root, "runs.log"), "utf8").trim().split("\n").length : 0);

describe("ob access check", () => {
  it("gives the state of a fresh proof without running anything", () => {
    seed(3, 3);
    const c = checkAccess("logs", { ...input });
    expect(runs()).toBe(0);
    expect(c.state).toBe("proven");
    expect(c.text).toMatch(/^api\s+logs\s+proven 3 h ago\s+\.\/bin\/logs --since 5m$/m);
  });

  it("runs the desk proof again when it is over a day old, and is proven beside an older headless pass", () => {
    seed(25, 30);
    const c = checkAccess("logs", { ...input });
    expect(runs()).toBe(1);
    expect(c.state).toBe("proven");
    expect(readProofFile(join(root, ".state"), "logs", "api")!.desk!.at).toBe(NOW.toISOString());
  });

  it("guides when the proof fails: the reason, when it last worked, and a fix, keeping what worked", () => {
    seed(25, 30);
    writeFileSync(join(root, "broken"), "");
    const c = checkAccess("logs", { ...input });
    expect(c.state).toBe("failing");
    expect(c.text).toContain("401 Unauthorized");
    expect(c.text).toContain(`last worked ${ago(25)}`);
    expect(c.text).toContain("fix: run /ob:hello");
    expect(readProofFile(join(root, ".state"), "logs", "api")!.lastGood).toBe(ago(25));
  });

  it("says what to do when the access is not set up", () => {
    const c = checkAccess("logs", { ...input, values: {} });
    expect(c.state).toBe("not set up");
    expect(c.text).toContain("fix: run /ob:hello to set it up");
  });
});
