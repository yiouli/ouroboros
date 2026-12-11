import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Bundle, CommandRunner, diff, firstFailure, HttpRunner, jsonPath, playwrightRun, pollExpect, readManifest, runVerdict,
  scenarioVerdict, shouldRetry, snapshotQuery, statusReports, urlTarget, validateManifest, verify,
  type AttemptResult, type Clock, type EvidenceManifest, type Scenario, type ScenarioRunner, type VerifyTarget,
} from "../src/index.js";

class FakeClock implements Clock {
  t = 1_000_000;
  now() {
    return this.t;
  }
  async sleep(ms: number) {
    this.t += ms;
  }
}

const sc = (o: Partial<Scenario> = {}): Scenario => ({ name: "checkout", runner: "command", service: "api", argv: ["true"], resetData: false, gate: false, retries: 1, expect: [], ...o });

function scripted(verdicts: AttemptResult["verdict"][]): ScenarioRunner & { calls: number } {
  return {
    kind: "command", calls: 0,
    async run(_s, _t, out) {
      const v = verdicts[this.calls++] ?? "pass";
      return { verdict: v, artifacts: [await out.attemptFile("stdout.txt", v)], ...(v !== "pass" ? { failedAssertion: `attempt ${this.calls} ${v}` } : {}) };
    },
  };
}

function target(o: Partial<VerifyTarget> = {}): VerifyTarget & { log: string[] } {
  const log: string[] = [];
  return {
    log, envId: "env_1", urls: { web: "http://web.s.localhost:7480", api: "http://api.s.localhost:7480" },
    fingerprint: async () => ({ headSha: "abc", treeId: "t1", dirty: false, specDigest: "d", images: {}, data: {} }),
    sql: async () => [["paid"]],
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    logs: async () => ({ api: "hello\n" }),
    resetData: async () => {
      log.push("reset");
      return { provider: "migrate", templateVersion: "g1", seededAt: 0, outputs: {} };
    },
    ...o,
  };
}

const req = (scenarios: Scenario[], o = {}) => ({
  runId: "run-1", env: { id: "env_1", slug: "s", project: "shop", runtime: "local-compose" }, scenarios,
  specSha256: {}, approvedSha256: {}, evidenceDir: mkdtempSync(join(tmpdir(), "ev-")), ...o,
});

describe("flake policy (T9)", () => {
  it.each([
    [["pass"], "pass"], [["fail", "pass"], "flaky"], [["error", "pass"], "flaky"], [["fail", "fail"], "fail"],
    [["error", "error"], "error"], [["error", "fail"], "fail"], [[], "error"],
  ] as const)("%j → %s", (a, v) => expect(scenarioVerdict([...a])).toBe(v));

  it.each([
    [["fail"], 1, true], [["fail", "fail"], 1, false], [["pass"], 1, false], [["fail"], 0, false], [["error", "fail"], 2, true],
  ] as const)("retry after %j with %d retries: %s", (a, r, want) => expect(shouldRetry([...a], r)).toBe(want));

  it.each([[["pass", "pass"], "pass"], [["pass", "flaky"], "flaky"], [["flaky", "fail"], "fail"], [["fail", "error"], "error"]] as const)(
    "run of %j → %s", (s, v) => expect(runVerdict([...s])).toBe(v));
});

describe("verify()", () => {
  it("records a pass on retry as flaky, with both attempts", async () => {
    const r = scripted(["fail", "pass"]);
    const m = await verify(req([sc()]), target(), [r], { clock: new FakeClock() });
    expect([m.verdict, m.scenarios[0]!.verdict, m.scenarios[0]!.attempts.map((a) => a.verdict)]).toEqual(["flaky", "flaky", ["fail", "pass"]]);
    expect(m.scenarios[0]!.attempts[0]!.failedAssertion).toBe("attempt 1 fail");
  });

  it("resets data before every attempt", async () => {
    const t = target();
    await verify(req([sc({ resetData: true })]), t, [scripted(["fail", "fail"])], { clock: new FakeClock() });
    expect(t.log).toEqual(["reset", "reset"]);
  });

  it("fails a scenario whose page passed when the terminal state never appears", async () => {
    const m = await verify(req([sc({ retries: 0, expect: [{ kind: "sql", sql: "select status from orders", equals: [["paid"]], withinMs: 10_000, service: "pg", db: "app" }] })]),
      target({ sql: async () => [["pending"]] }), [scripted(["pass"])], { clock: new FakeClock(), pollMs: 1_000 });
    expect(m.verdict).toBe("fail");
    expect(m.scenarios[0]!.attempts[0]!.failedAssertion).toBe('sql "select status from orders" expected [["paid"]] within 10s, last saw [["pending"]]');
  });

  it("enforces gate approval by the spec's hash (design §11.4)", async () => {
    const ok = await verify(req([sc({ gate: true })], { specSha256: { checkout: "h1" }, approvedSha256: { checkout: "h1" } }), target(), [scripted(["pass"])], { clock: new FakeClock() });
    const edited = await verify(req([sc({ gate: true })], { specSha256: { checkout: "h2" }, approvedSha256: { checkout: "h1" } }), target(), [scripted(["pass"])], { clock: new FakeClock() });
    const never = await verify(req([sc({ gate: true })], { specSha256: { checkout: "h1" } }), target(), [scripted(["pass"])], { clock: new FakeClock() });
    const plain = await verify(req([sc()]), target(), [scripted(["pass"])], { clock: new FakeClock() });
    expect([ok, edited, never, plain].map((m) => m.scenarios[0]!.gate)).toEqual([true, "unapproved", "unapproved", false]);
  });

  it("passes every text file of the bundle through the caller's redactor: attempt output, logs and the DB diff", async () => {
    let n = 0;
    const t = target({
      logs: async () => ({ api: "key=plain-value-7d3f\n" }),
      sql: async () => [[JSON.stringify({ pk: ["id"], count: 1, rows: n++ === 0 ? {} : { "1": { id: 1, token: "plain-value-7d3f" } } })]],
    });
    const leaky: ScenarioRunner = { kind: "command", async run(_s, _t, out) { return { verdict: "pass", artifacts: [await out.attemptFile("stdout.txt", "echo plain-value-7d3f")] }; } };
    const r = req([sc()], { dbDiff: { service: "pg", database: "app", tables: ["orders"], ignoreColumns: [], maxRows: 1000 } });
    await verify(r, t, [leaky], { clock: new FakeClock(), redact: (text) => text.split("plain-value-7d3f").join("[REDACTED]") });
    const dir = join(r.evidenceDir, "run-1");
    const all = ["checkout/attempt-1/stdout.txt", "logs/api.log", "checkout/db-diff.json"].map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    expect(all).not.toContain("plain-value-7d3f");
    expect(all).toContain("[REDACTED]");
  });

  it("writes a bundle with attempts, logs, a DB diff and a schema-1 manifest that reads back", async () => {
    let n = 0;
    const t = target({
      sql: async () => [[JSON.stringify({ pk: ["id"], count: 1, rows: n++ === 0 ? { "1": { id: 1, status: "pending" } } : { "1": { id: 1, status: "paid" }, "2": { id: 2, status: "new" } } })]],
    });
    const r = req([sc()], { dbDiff: { service: "pg", database: "app", tables: ["orders"], ignoreColumns: [], maxRows: 1000 } });
    const m = await verify(r, t, [scripted(["pass"])], { clock: new FakeClock() });
    const dir = join(r.evidenceDir, "run-1");
    expect(await readManifest(dir)).toEqual(m);
    expect(readFileSync(join(dir, "checkout/attempt-1/stdout.txt"), "utf8")).toBe("pass");
    expect(readFileSync(join(dir, "logs/api.log"), "utf8")).toBe("hello\n");
    const d = JSON.parse(readFileSync(join(dir, m.scenarios[0]!.dbDiff!), "utf8"));
    expect(d.summary).toBe("orders: +1 -0 ~1");
  });

  it("reports an error, not a crash, when a runner is missing or throws", async () => {
    const boom: ScenarioRunner = { kind: "command", run: async () => { throw new Error("exec failed: no such service"); } };
    const m = await verify(req([sc({ retries: 0 }), sc({ name: "ui", runner: "playwright", retries: 0 })]), target(), [boom], { clock: new FakeClock() });
    expect(m.scenarios.map((s) => [s.verdict, s.attempts[0]!.failedAssertion])).toEqual([["error", "exec failed: no such service"], ["error", "no playwright runner available"]]);
    expect(m.verdict).toBe("error");
  });
});

describe("terminal-state checks", () => {
  it("polls until async work lands, on a fake clock", async () => {
    const clock = new FakeClock();
    const start = clock.t;
    const t = target({ fetch: async () => new Response(JSON.stringify({ order: { status: clock.t - start >= 3_000 ? "paid" : "pending" } })) });
    const o = await pollExpect({ kind: "http", route: "api", path: "/o/1", jsonPath: "$.order.status", equals: "paid", withinMs: 10_000 }, t, {}, clock, new AbortController().signal, 1_000);
    expect([o.ok, o.tries]).toEqual([true, 4]);
  });

  it("checks status codes, and records errors from the last try", async () => {
    const clock = new FakeClock();
    const o = await pollExpect({ kind: "http", route: "api", path: "/x", status: 201, withinMs: 2_000 }, target({ fetch: async () => new Response("", { status: 500 }) }), {}, clock, new AbortController().signal);
    expect(o.ok).toBe(false);
    const e = await pollExpect({ kind: "sql", sql: "x", equals: [], withinMs: 0 }, target(), {}, clock, new AbortController().signal);
    expect(e.error).toBe("sql checks need a service and database (or verify.db_diff)");
  });

  it.each([["$.a.b[1].c", { a: { b: [{}, { c: 3 }] } }, 3], ["$.missing.x", {}, undefined], ["$", 5, 5]])("jsonPath(%s)", (p, v, want) => expect(jsonPath(v, p)).toEqual(want));
});

describe("db diff (design §11.2)", () => {
  const snap = (rows: Record<string, Record<string, unknown>>, truncated = false) => ({ orders: { rows, truncated } });
  it.each([
    ["no change", snap({ "1": { s: "a" } }), snap({ "1": { s: "a" } }), { added: [], removed: [], changed: [], truncated: false }],
    ["added", snap({}), snap({ "1": { s: "a" } }), { added: [{ key: "1", row: { s: "a" } }], removed: [], changed: [], truncated: false }],
    ["removed", snap({ "1": { s: "a" } }), snap({}), { added: [], removed: [{ key: "1", row: { s: "a" } }], changed: [], truncated: false }],
    ["changed column", snap({ "1": { s: "a", n: 1 } }), snap({ "1": { s: "b", n: 1 } }), { added: [], removed: [], changed: [{ key: "1", columns: { s: { before: "a", after: "b" } } }], truncated: false }],
    ["truncated", snap({}, true), snap({}), { added: [], removed: [], changed: [], truncated: true }],
  ])("%s", (_, b, a, want) => expect(diff(b, a).orders).toEqual(want));

  it("drops ignored columns in SQL and limits rows", () => {
    const q = snapshotQuery("orders", ["updated_at"], 1000);
    expect(q).toContain(`- ARRAY['updated_at']::text[]`);
    expect(q).toContain(`FROM "orders" t LIMIT 1001`);
    expect(q).toContain("i.indisprimary");
  });
});

describe("runners", () => {
  const out = () => {
    const files: Record<string, string> = {};
    return { files, w: { attemptFile: async (n: string, c: string | Buffer) => ((files[n] = String(c)), n) } };
  };

  it("command: exit 0 passes, otherwise the tail of the output is the failed assertion", async () => {
    const o = out();
    const t = target({ exec: async () => ({ code: 2, stdout: "1 passing\n1 failing\n  contract: GET /orders 500", stderr: "" }) });
    const r = await new CommandRunner().run(sc({ argv: ["pnpm", "test:contract"] }), t, o.w);
    expect(r).toEqual({ verdict: "fail", failedAssertion: "pnpm test:contract exited 2: 1 passing\n1 failing\n  contract: GET /orders 500", artifacts: ["stdout.txt"] });
  });

  it("http: sends requests in order and stops at the first unexpected status", async () => {
    const o = out();
    const seen: string[] = [];
    const t = target({ fetch: async (url, init) => {
      seen.push(`${init?.method} ${url}`);
      return new Response("{}", { status: url.endsWith("/greet") ? 500 : 200 });
    } });
    const s = sc({ runner: "http", requests: [{ route: "api", method: "GET", path: "/healthz", expect: [200] }, { route: "api", method: "POST", path: "/greet", body: { n: 1 }, expect: [201] }, { route: "api", method: "GET", path: "/never", expect: [200] }] });
    const r = await new HttpRunner().run(s, t, o.w, new AbortController().signal, { timeoutMs: 1000 });
    expect(r.failedAssertion).toBe("POST /greet answered 500, want 201");
    expect(seen).toEqual(["GET http://api.s.localhost:7480/healthz", "POST http://api.s.localhost:7480/greet"]);
  });

  it("playwright: runs the project's runner with a wrapper config in a scratch dir, never in the worktree", () => {
    const run = playwrightRun(sc({ runner: "playwright", spec: "e2e/checkout.spec.ts" }), target(), { timeoutMs: 60_000 });
    expect(run.argv).toEqual(["npx", "--no-install", "playwright", "test", "e2e/checkout.spec.ts", "--config=@WORK@/playwright.config.mjs"]);
    expect(run.env).toMatchObject({ PLAYWRIGHT_BASE_URL: "http://web.s.localhost:7480", ENV_URL_api: "http://api.s.localhost:7480", PIXIE_ARTIFACTS_DIR: "@WORK@/artifacts" });
    expect(Object.keys(run.files!)).toEqual(["playwright.config.mjs"]);
  });

  it("finds the first failing test in a Playwright JSON report", () => {
    const report = { suites: [{ title: "checkout.spec.ts", specs: [], suites: [{ title: "checkout", specs: [{ title: "pays", tests: [{ results: [{ status: "failed", error: { message: "\u001b[31mexpect(received).toHaveText(expected)\u001b[39m\nExpected: Thanks" } }] }] }] }] }] };
    expect(firstFailure(JSON.stringify(report))).toBe("checkout.spec.ts › checkout › pays: expect(received).toHaveText(expected)\nExpected: Thanks");
    expect(firstFailure("not json")).toBeUndefined();
  });
});

describe("bundle and reporting", () => {
  const manifest = (o: Partial<EvidenceManifest> = {}): EvidenceManifest => ({
    schema: 1, runId: "r", env: { id: "e", slug: "s", project: "p", runtime: "ec2" },
    fingerprint: { headSha: "abc123", treeId: "t", dirty: false, specDigest: "d", images: {}, data: {} },
    scenarios: [
      { name: "checkout", gate: true, verdict: "pass", attempts: [{ verdict: "pass", startedAt: 0, durationMs: 1, artifacts: [] }] },
      { name: "upload", gate: "unapproved", verdict: "fail", attempts: [{ verdict: "fail", failedAssertion: "row missing", startedAt: 0, durationMs: 1, artifacts: [] }] },
    ],
    verdict: "fail", startedAt: 0, finishedAt: 1, ...o,
  });

  it("round-trips a manifest and rejects other schemas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b-"));
    await new Bundle(dir, "r").writeManifest(manifest());
    expect(await readManifest(join(dir, "r"))).toEqual(manifest());
    writeFileSync(join(dir, "r", "manifest.json"), JSON.stringify({ ...manifest(), schema: 2 }));
    await expect(readManifest(join(dir, "r"))).rejects.toThrow("schema 2, want 1");
    expect(() => validateManifest({ ...manifest(), scenarios: [{ name: "x", verdict: "pass", attempts: [] }] })).toThrow("has no attempts");
  });

  it("makes one commit status per scenario, and none for a dirty tree (design §5.12)", () => {
    expect(statusReports(manifest(), "acme/shop", "/b")).toEqual([
      { repo: "acme/shop", sha: "abc123", context: "pixie-env/checkout", state: "success", description: "checkout: pass (1 attempt)", bundlePath: "/b" },
      { repo: "acme/shop", sha: "abc123", context: "pixie-env/upload", state: "failure", description: "upload: row missing [gate unapproved]", bundlePath: "/b" },
    ]);
    expect(statusReports(manifest({ fingerprint: { ...manifest().fingerprint, dirty: true } }), "acme/shop", "/b")).toEqual([]);
  });

  it("a URL-only target refuses what it can't do", async () => {
    await expect(urlTarget({ envId: "e", urls: {} }).sql("a", "b", "c")).rejects.toThrow("not available on a URL-only target");
  });
});
