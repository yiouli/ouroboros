import { describe, expect, it } from "vitest";
import { callWaiting, formatStatus, statusExitCode, toCall } from "../src/cli.js";
import { harness, WT } from "./fakes.js";
import { parseConfig } from "../src/config.js";
import { usageReport } from "../src/control/metering.js";
import { redact, redactValue } from "../src/protocol/redact.js";

describe("CLI argument mapping", () => {
  it.each([
    [["up", "--wait", "300"], { method: "env.up", params: { worktree: "/wt", waitSeconds: 300 } }],
    [["up", "--name", "nightly-e2e", "--project", "shop"], { method: "env.up", params: { worktree: "/wt", name: "nightly-e2e", project: "shop" } }],
    [["status"], { method: "env.status", params: { worktree: "/wt" } }],
    [["exec", "e1", "api", "--", "ls", "-la"], { method: "env.exec", params: { env: "e1", service: "api", argv: ["ls", "-la"] } }],
    [["logs", "e1", "--service", "api", "--tail", "50"], { method: "env.logs", params: { env: "e1", service: "api", tail: 50 } }],
    [["token", "mint", "--principal", "relay:s1", "--envs", "own", "--ttl", "8"], { method: "admin.tokenMint", params: { scope: { principal: "relay:s1", envs: "own", verbs: "agent" }, ttlHours: 8 } }],
    [["status", "e1"], { method: "env.status", params: { env: "e1" } }],
    [["wait", "e1", "--until", "sleeping", "--timeout", "90"], { method: "env.wait", params: { env: "e1", until: "sleeping", timeoutSeconds: 90 } }],
    [["list"], { method: "env.list", params: {} }],
    [["ls"], { method: "env.list", params: {} }],
    [["rebuild", "e1", "api", "web"], { method: "env.rebuild", params: { env: "e1", services: ["api", "web"] } }],
    [["reset-data", "e1"], { method: "env.resetData", params: { env: "e1" } }],
    [["sql", "e1", "--", "select", "1"], { method: "env.sql", params: { env: "e1", query: "select 1" } }],
    [["sql", "e1", "--write=false", "--", "select 1"], { method: "env.sql", params: { env: "e1", query: "select 1" } }],
    [["sql", "e1", "--service", "pg", "--db", "app", "--write", "--", "delete from t"], { method: "env.sql", params: { env: "e1", service: "pg", db: "app", write: true, query: "delete from t" } }],
    [["sleep", "e1"], { method: "env.sleep", params: { env: "e1" } }],
    [["down", "e1"], { method: "env.down", params: { env: "e1" } }],
    [["extend", "e1", "--hours", "2"], { method: "env.extend", params: { env: "e1", hours: 2 } }],
    [["verify", "e1", "greet"], { method: "verifier.run", params: { env: "e1", scenario: "greet" } }],
    [["retry", "e1"], { method: "admin.retry", params: { env: "e1" } }],
    [["keep", "e1"], { method: "admin.keep", params: { env: "e1", keep: true } }],
    [["keep", "e1", "--off"], { method: "admin.keep", params: { env: "e1", keep: false } }],
    [["audit", "--env", "e1", "--limit", "5"], { method: "admin.audit", params: { env: "e1", limit: 5 } }],
    [["usage", "--since", "7"], { method: "admin.usage", params: { sinceMs: 7 * 86_400_000 } }],
    [["usage", "--since", "7d"], { method: "admin.usage", params: { sinceMs: 7 * 86_400_000 } }],
    [["usage", "--since", "12h"], { method: "admin.usage", params: { sinceMs: 12 * 3_600_000 } }],
    [["release", "relay:s1"], { method: "admin.release", params: { principal: "relay:s1" } }],
  ])("%j", (argv, want) => {
    expect(toCall(argv, "/wt")).toEqual(want);
  });

  it("has no identity command: envd seeds no users (design §5.2)", () => {
    expect(() => toCall(["identity", "e1"], "/wt")).toThrow(/usage/);
  });

  it("has no reap command: this machine's envd runs no cloud instances (GH-1003)", () => {
    expect(() => toCall(["reap"], "/wt")).toThrow(/usage/);
  });

  it("passes up --hold through as env_up's hold (HOLD-2)", () => {
    expect(toCall(["up", "--hold", "3d"], "/wt")).toEqual({ method: "env.up", params: { worktree: "/wt", hold: "3d" } });
    expect(toCall(["up"], "/wt").params).not.toHaveProperty("hold");
  });

  it("down --wait waits until the env is destroyed, like up --wait waits for ready (GH-612)", async () => {
    const call = toCall(["down", "e1", "--wait", "900"], "/wt");
    expect(call).toEqual({ method: "env.down", params: { env: "e1" }, waitSeconds: 900 });
    const calls: [string, unknown][] = [];
    const phases = ["destroying", "destroying", "destroyed"];
    const client = { call: async (m: string, p: unknown) => { calls.push([m, p]); return { id: "env_1", phase: phases.shift() }; } };
    const st = (await callWaiting(client as never, call, () => {}, () => 0)) as { phase: string };
    expect(st.phase).toBe("destroyed");
    expect(calls).toEqual([
      ["env.down", { env: "e1" }],
      ["env.wait", { env: "env_1", until: "destroyed", timeoutSeconds: 900 }],
      ["env.wait", { env: "env_1", until: "destroyed", timeoutSeconds: 900 }],
    ]);
    expect(statusExitCode(call, { phase: "destroying" } as never)).toBe(1);
    expect(statusExitCode(call, { phase: "destroyed" } as never)).toBe(0);
    expect(statusExitCode(toCall(["down", "e1"], "/wt"), { phase: "destroying" } as never)).toBe(0);
  });

  it("explains missing arguments", () => {
    expect(() => toCall(["down"], "/wt")).toThrow(/missing ENV/);
  });

  it("formats a status for people", () => {
    expect(formatStatus({ slug: "feat-1a2b", phase: "ready", behind: true, servedGeneration: 1, generation: 2, runtime: "local-compose",
      urls: { web: "http://web.feat-1a2b.localhost:7480" }, services: [], needsHuman: "run: aws sso login" } as never))
      .toBe("feat-1a2b  ready (behind)  gen 1/2  local-compose\n  web      http://web.feat-1a2b.localhost:7480\n  needs a person: run: aws sso login");
  });

  it("prints a notice the control plane sent with a status", () => {
    expect(formatStatus({ slug: "feat-1a2b", phase: "ready", servedGeneration: 2, generation: 2, runtime: "ec2", urls: {}, services: [],
      notice: "you have used 81% of the free plan's monthly budget" } as never))
      .toBe("feat-1a2b  ready  gen 2/2  ec2\n  notice: you have used 81% of the free plan's monthly budget");
  });

  it("exits non-zero when an env failed or a wait ended short of its target", () => {
    const st = (phase: string) => ({ phase }) as never;
    const up = (wait?: string) => toCall(["up", ...(wait ? ["--wait", wait] : [])], "/wt");
    expect(statusExitCode(up("600"), st("failed"))).toBe(1);
    expect(statusExitCode(up("600"), st("building"))).toBe(1);
    expect(statusExitCode(up("600"), st("ready"))).toBe(0);
    expect(statusExitCode(up(), st("provisioning"))).toBe(0);
    expect(statusExitCode(toCall(["wait", "e1", "--until", "destroyed"], "/wt"), st("destroyed"))).toBe(0);
    expect(statusExitCode(toCall(["wait", "e1"], "/wt"), st("building"))).toBe(1);
    expect(statusExitCode(toCall(["status", "e1"], "/wt"), st("failed"))).toBe(1);
  });
});

describe("operator config", () => {
  it("applies the defaults from spec-reference.md", () => {
    const c = parseConfig("projects:\n  shop:\n    repo: /src/shop\n", "/state");
    expect(c.gateway).toEqual({ port: 7480, domain: "localhost" });
    expect(c.limits).toEqual({ maxActiveEnvs: 12, maxParallelBuilds: 2, maxParallelJobs: 8, local: { maxEnvs: 2, minFreeMemGb: 8 } });
    expect(c.projects.shop!.runtimes).toEqual({ allowed: ["local-compose"], params: {} });
    expect(c.projects.shop!.reap).toEqual({ protect: [], keepTag: "Keep", stoppedOlderThanDays: 7 });
  });

  it("reads runtimes, secrets and pinned gates, ignoring a runtime's own block such as ec2 (GH-1003)", () => {
    const c = parseConfig(`projects:
  shop:
    runtimes: { default: ec2, allowed: [ec2], ec2: { instance_type: m7i.2xlarge } }
    secrets: { AUTH_API_KEY: "keychain:shop-auth" }
    verify: { gates: { checkout: { spec_sha256: abc } } }
`);
    const p = c.projects.shop!;
    expect(p.runtimes).toEqual({ default: "ec2", allowed: ["ec2"], params: {} });
    expect(p.secrets).toEqual({ AUTH_API_KEY: "keychain:shop-auth" });
    expect(p.gates).toEqual({ checkout: { specSha256: "abc" } });
  });

  it("names the key when a type is wrong", () => {
    expect(() => parseConfig("gateway: { port: high }")).toThrow("gateway.port");
  });

  it("reads projects.<p>.allow, empty by default, and refuses a feature the policy lint doesn't know", () => {
    expect(parseConfig("projects:\n  shop:\n    repo: /r\n", "/state").projects.shop!.allow).toEqual([]);
    expect(parseConfig("projects:\n  shop:\n    allow: [privileged, outside_mounts]\n", "/state").projects.shop!.allow).toEqual(["privileged", "outside_mounts"]);
    expect(() => parseConfig("projects:\n  shop:\n    allow: [root]\n", "/state")).toThrow(/projects\.shop\.allow.*privileged, host_namespaces/);
  });

  it("reads projects.<p>.lifecycle, defaulting to 15 minutes idle, 3 days and no on_max: sleep", () => {
    const H = 3_600_000;
    expect(parseConfig("projects:\n  shop:\n    repo: /r\n", "/state").projects.shop!.lifecycle).toEqual({ maxIdleTtlMs: 15 * 60_000, maxTtlMs: 72 * H, allowOnMaxSleep: false, maxHoldMs: 7 * 24 * H });
    expect(parseConfig("projects:\n  shop:\n    lifecycle: { max_idle_ttl: 12h, max_ttl: 10d, allow_on_max_sleep: true }\n", "/state").projects.shop!.lifecycle)
      .toEqual({ maxIdleTtlMs: 12 * H, maxTtlMs: 240 * H, allowOnMaxSleep: true, maxHoldMs: 7 * 24 * H });
    expect(() => parseConfig("projects:\n  shop:\n    lifecycle: { max_ttl: forever }\n", "/state")).toThrow("projects.shop.lifecycle.max_ttl");
  });
});

describe("metering (design §8.4)", () => {
  const H = 3_600_000;
  it("sums env-hours per phase and prices billed hours by instance type", () => {
    const rows = [
      { id: 1, env_id: "e1", project: "shop", runtime: "ec2", phase: "building" as const, unit: { instanceType: "m7i.2xlarge" }, started_at: 0, ended_at: H },
      { id: 2, env_id: "e1", project: "shop", runtime: "ec2", phase: "ready" as const, unit: { instanceType: "m7i.2xlarge" }, started_at: H, ended_at: 3 * H },
      { id: 3, env_id: "e1", project: "shop", runtime: "ec2", phase: "sleeping" as const, unit: { instanceType: "m7i.2xlarge" }, started_at: 3 * H, ended_at: null },
      { id: 4, env_id: "e2", project: "blog", runtime: "local-compose", phase: "ready" as const, unit: null, started_at: 0, ended_at: null },
    ];
    const r = usageReport(rows, 0, 5 * H, { shop: { "m7i.2xlarge": 0.4 }, blog: {} }, 2);
    expect(r.byProject.shop).toEqual({ hoursByPhase: { building: 1, ready: 2, sleeping: 2 }, billedHours: 3, costUsd: expect.closeTo(1.2, 6) });
    expect(r.byProject.blog!.costUsd).toBe(0);
    expect(r.costPerPassingRun).toBeCloseTo(0.6, 6);
  });
});

describe("redaction (T8)", () => {
  it("removes known values and secret shapes", () => {
    expect(redact("key=sk-abcdefghijklmnopqrstu and hunter22", ["hunter22"])).toBe("key=[REDACTED] and [REDACTED]");
    expect(redactValue({ token: "pxe_x", argv: ["--password=topsecret"] })).toEqual({ token: "[REDACTED]", argv: ["--password=[REDACTED]"] });
  });
});

describe("pricing (spec-reference projects.<name>.pricing)", () => {
  it("reads each project's prices from projects.<p>.pricing", () => {
    const cfg = parseConfig("projects:\n  shop:\n    repo: /r\n    pricing: { m7i.2xlarge: 0.4 }\n  blog:\n    repo: /b\n    pricing: { t3.large: 0.08 }\n", "/state");
    expect(cfg.projects.shop!.pricing).toEqual({ "m7i.2xlarge": 0.4 });
    expect(cfg.projects.blog!.pricing).toEqual({ "t3.large": 0.08 });
  });

  it("prices each project's usage with its own prices", () => {
    const H = 3_600_000;
    const rows = [
      { env_id: "e1", project: "shop", runtime: "ec2", phase: "ready", unit: { instanceType: "m7i.2xlarge" }, started_at: 0, ended_at: H },
      { env_id: "e2", project: "blog", runtime: "ec2", phase: "ready", unit: { instanceType: "t3.large" }, started_at: 0, ended_at: H },
    ];
    const r = usageReport(rows as never, 0, H, { shop: { "m7i.2xlarge": 0.4 }, blog: { "t3.large": 0.08 } });
    expect([r.byProject.shop!.costUsd, r.byProject.blog!.costUsd]).toEqual([0.4, 0.08]);
  });
});

describe("long waits (pixie-env up --wait, pixie-env wait --timeout)", () => {
  /** A stand-in client: env.up and env.wait answer the phases given in turn, each call taking the time it asked for. */
  function client(phases: string[]) {
    let t = 0;
    const calls: [string, Record<string, unknown>][] = [];
    return {
      calls, now: () => t,
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push([method, params]);
        t += Number(params.waitSeconds ?? params.timeoutSeconds ?? 0) * 1000;
        return { id: "env_1", slug: "s", phase: phases.shift() ?? "building" };
      },
    };
  }

  it("honours a --wait past the API's 600 s: up waits 600, env_wait the rest, until ready or the time runs out", async () => {
    // A cold large stack through the hosted mode took more than 600 s; `up --wait 3000` returned after 600 without a word.
    const c = client(["building", "ready"]);
    const st = (await callWaiting(c as never, { method: "env.up", params: { worktree: WT, waitSeconds: 3000 } as never }, () => {}, c.now)) as { phase: string };
    expect(st.phase).toBe("ready");
    expect(c.calls).toEqual([["env.up", { worktree: WT, waitSeconds: 600 }], ["env.wait", { env: "env_1", until: "ready", timeoutSeconds: 2400 }]]);
    const long = client([]);
    const timedOut = (await callWaiting(long as never, { method: "env.wait", params: { env: "env_1", until: "ready", timeoutSeconds: 9000 } as never }, () => {}, long.now)) as { phase: string };
    expect(timedOut.phase).toBe("building");
    expect(long.calls.map(([, p]) => p.timeoutSeconds)).toEqual([3600, 3600, 1800]);
    // A short wait is one call, as before.
    const short = client(["ready"]);
    await callWaiting(short as never, { method: "env.up", params: { worktree: WT, waitSeconds: 300 } as never }, () => {}, short.now);
    expect(short.calls).toEqual([["env.up", { worktree: WT, waitSeconds: 300 }]]);
  });

  it("the local API refuses a wait past its cap with what to do instead, rather than cutting it short", async () => {
    const h = harness();
    await expect(h.api.handle(h.admin, "env.up", { worktree: WT, waitSeconds: 601 })).rejects.toMatchObject({ code: "invalid", message: "waitSeconds is at most 600; wait longer with env_wait" });
    const st = (await h.api.handle(h.admin, "env.up", { worktree: WT })) as { id: string };
    await expect(h.api.handle(h.admin, "env.wait", { env: st.id, until: "ready", timeoutSeconds: 3601 })).rejects.toMatchObject({ code: "invalid", message: "timeoutSeconds is at most 3600; call env_wait again to wait longer" });
  });
});
