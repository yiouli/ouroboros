import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { envKey, envSlug, interpolate, isDnsLabel, isHostname, parseDuration, routeHost, tokenVars } from "../src/index.js";

describe("identity (design §7.1)", () => {
  const key = envKey("shop", "m1", "/home/a/wt/feat-login");

  it("is sha256 of project, machine id, worktree and name, stable and unique on the four (SPEC-2)", () => {
    expect(key).toBe(createHash("sha256").update("shop\0m1\0/home/a/wt/feat-login\0").digest("hex"));
    expect(envKey("shop", "m1", "/home/a/wt/feat-login")).toBe(key);
    expect(new Set([
      key, envKey("shop", "m1", "/home/a/wt/other"), envKey("shop", "m1", "/home/a/wt/feat-login", "nightly"),
      envKey("blog", "m1", "/home/a/wt/feat-login"), envKey("shop", "m2", "/home/a/wt/feat-login"),
    ]).size).toBe(5);
  });

  it.each([
    ["feat/login", "feat-login"],
    ["Feature/JIRA-123_Add__Things", "feature-jira-123-add"],
    ["---", "env"],
    ["nightly-e2e", "nightly-e2e"],
    ["a-very-long-branch-name-that-goes-on", "a-very-long-branch-n"],
    ["exactly-twenty-chars-x", "exactly-twenty-chars"],
    ["ends-with-dash-at-20-", "ends-with-dash-at-20"],
  ])("slug(%s) → %s-<4 hex>", (base, want) => {
    const s = envSlug(base, key);
    expect(s).toBe(`${want}-${key.slice(0, 4)}`);
    expect(isDnsLabel(s)).toBe(true);
    expect(s.length).toBeLessThanOrEqual(25);
  });

  it("keeps the longest route hostname valid as DNS", () => {
    const slug = envSlug("x".repeat(40), key);
    expect(isHostname(routeHost("r".repeat(20), slug, { port: 7480, domain: "localhost" }))).toBe(true);
  });
});

describe("tokens (design §6.3)", () => {
  it("writes ENV_* tokens, with - in route names becoming _", () => {
    const vars = tokenVars({
      slug: "feat-login-3f9a", gateway: { port: 7480, domain: "localhost" },
      routes: ["web", "api-v2"], dataOutputs: { postgres: { url: "postgres://x/app_feat" } },
    });
    expect(vars).toEqual({
      ENV_ID: "feat-login-3f9a",
      ENV_DOMAIN: "feat-login-3f9a.localhost",
      ENV_GATEWAY_PORT: "7480",
      ENV_URL_web: "http://web.feat-login-3f9a.localhost:7480",
      ENV_HOST_web: "web.feat-login-3f9a.localhost:7480",
      ENV_URL_api_v2: "http://api-v2.feat-login-3f9a.localhost:7480",
      ENV_HOST_api_v2: "api-v2.feat-login-3f9a.localhost:7480",
      ENV_DATA_postgres_url: "postgres://x/app_feat",
    });
  });

  it("uses the fallback gateway domain", () => {
    expect(tokenVars({ slug: "s-1234", gateway: { port: 80, domain: "lvh.me" }, routes: ["web"], dataOutputs: {} }).ENV_URL_web)
      .toBe("http://web.s-1234.lvh.me:80");
  });

  it.each([
    ["${A}", "1"],
    ["$A/x", "1/x"],
    ["${MISSING}", "${MISSING}"],
    ["${MISSING:-d}", "d"],
    ["${EMPTY:-d}", "d"],
    ["${EMPTY-d}", ""],
    ["$$A", "$$A"],
    ["${A}${A}", "11"],
  ])("interpolate(%s) → %s", (s, want) => {
    expect(interpolate(s, { A: "1", EMPTY: "" })).toBe(want);
  });

  it.each([["30s", 30_000], ["45m", 2_700_000], ["4h", 14_400_000], ["3d", 259_200_000], [90, 90_000], ["1w", null], ["", null]])(
    "parseDuration(%j) → %j", (v, ms) => expect(parseDuration(v)).toBe(ms),
  );
});
