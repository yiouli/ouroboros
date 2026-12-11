import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBuildInfo } from "./buildInfo.ts";

const dir = () => mkdtempSync(join(tmpdir(), "build-info-"));

describe("readBuildInfo", () => {
  it("reads the commit and build time a build wrote beside its output", () => {
    const d = dir();
    writeFileSync(
      join(d, "build-info.json"),
      JSON.stringify({ commit: "abc123", dirty: false, built_at: "2026-10-31T00:00:00Z" }),
    );
    expect(readBuildInfo(d)).toEqual({ commit: "abc123", built_at: "2026-10-31T00:00:00Z" });
  });

  it("keeps a null commit, from a build made outside git", () => {
    const d = dir();
    writeFileSync(
      join(d, "build-info.json"),
      JSON.stringify({ commit: null, dirty: false, built_at: "2026-10-31T00:00:00Z" }),
    );
    expect(readBuildInfo(d)).toEqual({ commit: null, built_at: "2026-10-31T00:00:00Z" });
  });

  it("reads a plugin bundle's stamp, which holds its version alone", () => {
    const d = dir();
    writeFileSync(join(d, "build-info.json"), JSON.stringify({ version: "d05c6e585219e03f" }));
    expect(readBuildInfo(d)).toEqual({ version: "d05c6e585219e03f", commit: null, built_at: null });
  });

  it("keeps a version beside a checkout build's commit", () => {
    const d = dir();
    writeFileSync(
      join(d, "build-info.json"),
      JSON.stringify({ version: "v1", commit: "abc123", built_at: "2026-10-31T00:00:00Z" }),
    );
    expect(readBuildInfo(d)).toEqual({
      version: "v1",
      commit: "abc123",
      built_at: "2026-10-31T00:00:00Z",
    });
  });

  it("is null without a stamp, as in development, or with an invalid one", () => {
    expect(readBuildInfo(dir())).toBeNull();
    const d = dir();
    writeFileSync(join(d, "build-info.json"), "{ not json");
    expect(readBuildInfo(d)).toBeNull();
    writeFileSync(join(d, "build-info.json"), JSON.stringify({ commit: 7 }));
    expect(readBuildInfo(d)).toBeNull();
  });
});
