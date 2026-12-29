import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/lock.js";

const lockIn = () => join(mkdtempSync(join(tmpdir(), "ob-lock-")), "thing.lock");

describe("withFileLock", () => {
  it("holds the lock file while its work runs, and removes it after, even when the work throws", () => {
    const lock = lockIn();
    expect(withFileLock(lock, 1000, "the thing", () => existsSync(lock))).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(() => withFileLock(lock, 1000, "the thing", () => { throw new Error("boom"); })).toThrow("boom");
    expect(existsSync(lock)).toBe(false);
  });

  it("waits for a live holder and gives up past its wait, naming what it waited for", () => {
    const lock = lockIn();
    const holder = spawn("sleep", ["30"]);
    try {
      writeFileSync(lock, String(holder.pid));
      const start = Date.now();
      expect(() => withFileLock(lock, 300, "envd's config", () => 1)).toThrow(/envd's config.*held/);
      expect(Date.now() - start).toBeGreaterThanOrEqual(300);
    } finally { holder.kill(); }
  });

  it("takes a lock whose holder is gone", () => {
    const lock = lockIn();
    writeFileSync(lock, "999999999");
    expect(withFileLock(lock, 1000, "the thing", () => "ran")).toBe("ran");
  });
});
