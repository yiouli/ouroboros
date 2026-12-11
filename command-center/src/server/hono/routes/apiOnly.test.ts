import { describe, expect, it } from "vitest";
import { apiOnlyAllows } from "./index.ts";

describe("--api-only", () => {
  it("serves a session's approvals and setup's project endpoint", () => {
    expect(apiOnlyAllows("/api/runner/requests")).toBe(true);
    expect(apiOnlyAllows("/api/chat/projects")).toBe(true);
    expect(apiOnlyAllows("/api/chat/status")).toBe(true);
  });

  it("serves the listed API routes and nothing else", () => {
    expect(apiOnlyAllows("/api/projects")).toBe(true);
    expect(apiOnlyAllows("/api/runnerx")).toBe(false);
    expect(apiOnlyAllows("/projects/p1")).toBe(false);
  });
});
