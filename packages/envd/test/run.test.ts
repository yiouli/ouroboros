import { describe, expect, it } from "vitest";
import { IpcError } from "../src/protocol/ipc.js";
import { runSuite, type RunDeps, type RunOptions } from "../src/run.js";

/** A scripted envd and shell around runSuite. */
function deps(o: { phase?: string; exit?: number; hangSpawn?: boolean; dirty?: boolean; upThrows?: boolean } = {}) {
  const calls: string[] = [];
  const logParams: unknown[] = [];
  const evidence: Record<string, Record<string, string>> = {};
  const statuses: string[] = [];
  const gitCalls: string[] = [];
  let signal: ((s: string) => void) | undefined;
  let destroyed = false;
  const status = (phase: string) => ({ id: "env_1", slug: "nightly-e2e-1a2b", project: "shop", runtime: "ec2", phase, servedTreeId: "t1", urls: { web: "http://web.n.localhost:7480", api: "http://api.n.localhost:7480" } });
  const d: RunDeps & { fire(s: string): void } = {
    call: async (m, p) => {
      calls.push(m);
      if (m === "env.up") {
        if (o.upThrows) throw new IpcError("forbidden", "runtime ec2 is not allowed");
        return status(o.phase === "slow" ? "building" : o.phase ?? "ready");
      }
      if (m === "env.wait") return status((p as { until: string }).until === "destroyed" ? (destroyed ? "destroyed" : "destroying") : o.phase === "slow" ? "ready" : o.phase ?? "ready");
      if (m === "env.down") destroyed = true;
      if (m === "env.sleep") return status("sleeping");
      if (m === "env.logs") logParams.push(p);
      if (m === "env.logs") return { lines: [{ at: 0, service: "api", line: "GET /orders 200" }] };
      return {};
    },
    spawn: async (argv, env, _cwd, sig) => {
      calls.push(`spawn ${argv.join(" ")} ${env.ENV_URL_web} ${env.ENV_URL_api} ${env.PIXIE_ENV_ID} ${env.PIXIE_ENV_SLUG}`);
      if (o.hangSpawn) {
        await new Promise((_r, reject) => sig.addEventListener("abort", () => reject(sig.reason)));
      }
      return { code: o.exit ?? 0, output: "12 passed\n" };
    },
    git: async (args) => {
      gitCalls.push(args.join(" "));
      if (args[0] === "rev-parse") return "abc123\n";
      if (args[0] === "status") return o.dirty ? " M x\n" : "";
      return "";
    },
    onSignal: (h) => {
      signal = h;
      return () => (signal = undefined);
    },
    writeEvidence: async (id, files) => ((evidence[id] = files), `/state/evidence/${id}`),
    reportStatus: async (_w, sha, ctx, state, desc) => (statuses.push(`${sha} ${ctx} ${state} ${desc}`), `acme/shop@${sha}:${ctx}`),
    log: () => {},
    now: () => Date.UTC(2026, 9, 9, 2),
    tmpdir: async () => "/tmp/pixie-run-x",
    fire: (s) => signal?.(s),
  };
  return { d, calls, logParams, evidence, statuses, gitCalls, isDestroyed: () => destroyed };
}

const opts: RunOptions = { worktree: "/src/shop", name: "nightly-e2e", ephemeral: true, argv: ["pnpm", "e2e"] };

describe("pixie-env run --ephemeral (F9, acceptance 6)", () => {
  it("brings up, resets data, runs the command with ENV_URL_*, PIXIE_ENV_ID and PIXIE_ENV_SLUG, saves the run's logs, posts a status, and tears down", async () => {
    const x = deps();
    const r = await runSuite(x.d, opts);
    expect(r).toMatchObject({ code: 0, phase: "destroyed", bundlePath: "/state/evidence/run_nightly-e2e_20261009T020000", status: "acme/shop@abc123:pixie-env/run-nightly-e2e" });
    expect(x.calls).toEqual(["env.up", "env.resetData", "spawn pnpm e2e http://web.n.localhost:7480 http://api.n.localhost:7480 env_1 nightly-e2e-1a2b", "env.logs", "env.down", "env.wait"]);
    // Every service's logs from the run's start (less a 5 s margin), into the bundle.
    expect(x.logParams).toEqual([{ env: "env_1", since: Date.UTC(2026, 9, 9, 2) - 5_000, tail: 2000 }]);
    const files = x.evidence["run_nightly-e2e_20261009T020000"]!;
    expect(JSON.parse(files["manifest.json"]!)).toMatchObject({ schema: 1, verdict: "pass", fingerprint: { headSha: "abc123", treeId: "t1", dirty: false } });
    expect(files["logs/api.log"]).toContain("GET /orders 200");
    expect(x.statuses).toEqual(["abc123 pixie-env/run-nightly-e2e success nightly-e2e: pass"]);
  });

  it("tears down after a failing suite and reports the failure", async () => {
    const x = deps({ exit: 1 });
    const r = await runSuite(x.d, opts);
    expect([r.code, r.phase]).toEqual([1, "destroyed"]);
    expect(x.statuses[0]).toContain("failure nightly-e2e: fail (exit 1)");
  });

  it("tears down on SIGTERM mid-run and exits 143", async () => {
    const x = deps({ hangSpawn: true });
    const p = runSuite(x.d, opts);
    await new Promise((r) => setTimeout(r, 10));
    x.d.fire("SIGTERM");
    const r = await p;
    expect([r.code, r.phase, r.interrupted]).toEqual([143, "destroyed", "SIGTERM"]);
    expect(x.isDestroyed()).toBe(true);
  });

  it("tears down when the env never becomes ready, and says why", async () => {
    const x = deps({ phase: "failed" });
    const r = await runSuite(x.d, opts);
    expect([r.code, r.phase]).toEqual([3, "destroyed"]);
    expect(x.calls.some((c) => c.startsWith("spawn"))).toBe(false);
  });

  it("waits through a slow bring-up", async () => {
    const x = deps({ phase: "slow" });
    expect((await runSuite(x.d, opts)).code).toBe(0);
    expect(x.calls.slice(0, 2)).toEqual(["env.up", "env.wait"]);
  });

  it("sleeps instead of destroying without --ephemeral", async () => {
    const x = deps();
    expect((await runSuite(x.d, { ...opts, ephemeral: false })).phase).toBe("sleeping");
    expect(x.calls).not.toContain("env.down");
  });

  it("runs a ref in a temporary detached worktree and removes it", async () => {
    const x = deps();
    await runSuite(x.d, { ...opts, ref: "deadbeef" });
    expect(x.gitCalls[0]).toBe("worktree add --detach /tmp/pixie-run-x/nightly-e2e deadbeef");
    expect(x.gitCalls.at(-1)).toBe("worktree remove --force /tmp/pixie-run-x/nightly-e2e");
  });

  it("posts no status for a dirty tree", async () => {
    const x = deps({ dirty: true });
    const r = await runSuite(x.d, opts);
    expect([r.code, r.status]).toEqual([0, undefined]);
  });

  it("reports a refused bring-up without creating anything to clean up", async () => {
    const x = deps({ upThrows: true });
    const r = await runSuite(x.d, opts);
    expect([r.code, r.phase]).toEqual([2, ""]);
    expect(x.calls).toEqual(["env.up"]);
  });
});
