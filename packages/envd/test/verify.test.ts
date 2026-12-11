import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installCommand, NODE_IMAGE } from "../src/agent/verify-target.js";
import { runHook } from "../src/hooks/hook.js";
import type { VerifyRunResult } from "../src/protocol/ipc.js";
import type { EnvStatus } from "../src/protocol/types.js";
import { harness, jobKinds, SPEC, WT, type HarnessOptions } from "./fakes.js";

const VERIFY = `  verify:
    db_diff: { service: postgres, database: app, tables: [orders] }
    scenarios:
      greet:
        runner: http
        requests: [{ route: api, method: POST, path: /greet, expect: 201 }]
        expect:
          - { sql: "select status from orders", equals: [["paid"]], within: 5s }
      checkout: { runner: playwright, spec: e2e/checkout.spec.ts, gate: true }
`;

async function readyEnv(opts: HarnessOptions = {}) {
  let paid = false;
  const h = harness({
    fetch: async (url, init) => {
      if (url.endsWith("/greet")) paid = true;
      return new Response("{}", { status: init?.method === "POST" ? 201 : 200 });
    },
    ...opts,
  });
  h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", `${VERIFY}  ready:`));
  h.git.write(WT, "e2e/checkout.spec.ts", "test('checkout', …)");
  h.runtime.execResult = (req) => {
    const sql = req.stdin ?? "";
    if (sql.includes("select status from orders")) return { code: 0, stdout: `status\n${paid ? "paid" : "pending"}\n`, stderr: "", truncated: false };
    if (sql.includes("json_build_object")) return { code: 0, stdout: `json_build_object\n"{""pk"":[""id""],""count"":1,""rows"":{""1"":{""id"":1,""status"":""${paid ? "paid" : "pending"}""}}}"\n`, stderr: "", truncated: false };
    return { code: 0, stdout: "", stderr: "", truncated: false };
  };
  const st = await h.local.up("user:alice", { worktree: WT });
  await h.executor.drain();
  return { h, st };
}

async function run(h: Awaited<ReturnType<typeof readyEnv>>["h"], env: string, params: Record<string, unknown>): Promise<VerifyRunResult> {
  h.executor.start();
  try {
    return (await h.api.handle(h.admin, "verifier.run", { env, ...params })) as VerifyRunResult;
  } finally {
    await h.executor.stop();
  }
}

describe("verify_run through envd (design §3.4, §11)", () => {
  it("hands the manifest to the plugin's onVerifyResult with the env's context, at the end of the verify step once the run's result directory is written (PLG-2)", async () => {
    const seen: string[] = [];
    const { h, st } = await readyEnv({
      plugin: {
        name: "shop",
        onVerifyResult: async (m, ctx) => {
          const manifest = m as unknown as { runId: string; verdict: string };
          // The run is over: its manifest is on disk, and its job hasn't reported yet.
          const onDisk = JSON.parse(readFileSync(join(h.stateDir, "evidence", manifest.runId, "manifest.json"), "utf8")) as { verdict: string };
          const job = h.store.db.prepare("SELECT state FROM jobs WHERE kind = 'verify'").get() as { state: string };
          seen.push(`${manifest.verdict}:${onDisk.verdict}:${job.state}:${ctx.env.slug}`);
        },
      },
    });
    const r = await run(h, st.id, { scenario: "greet" });
    expect(r.verdict).toBe("pass");
    expect(seen).toEqual([`pass:pass:running:${st.slug}`]);
  });

  it("runs a scenario, checks the end state, and returns the evidence", async () => {
    const { h, st } = await readyEnv();
    const r = await run(h, st.id, { scenario: "greet" });
    expect([r.verdict, r.scenarios[0]!.verdict, r.scenarios[0]!.attempts]).toEqual(["pass", "pass", 1]);
    expect(r.bundlePath).toBe(join(h.stateDir, "evidence", r.runId));
    const manifest = JSON.parse(readFileSync(join(r.bundlePath, "manifest.json"), "utf8"));
    expect(manifest.fingerprint.treeId).toBe(h.store.getEnv(st.id)!.desired.source!.treeId);
    expect(r.scenarios[0]!.artifacts.every((a) => a.startsWith(r.bundlePath))).toBe(true);
    expect(JSON.parse(readFileSync(r.scenarios[0]!.dbDiff!, "utf8")).summary).toBe("orders: +0 -0 ~1");
    const status = await h.controller.status(st.id);
    expect(status.verified).toMatchObject({ runId: r.runId, verdict: "pass", gatesPassed: false });
  });

  it("keeps only the run id and the verdicts in the control plane; the manifest and its files stay in the result directory (VER-5)", async () => {
    const { h, st } = await readyEnv();
    const r = await run(h, st.id, { scenario: "greet" });
    const rows = h.store.db.prepare("SELECT * FROM verify_verdicts").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run_id: r.runId, env_id: st.id, generation: 1, tree_id: h.store.getEnv(st.id)!.desired.source!.treeId });
    expect(JSON.parse(rows[0]!.verdicts_json as string)).toEqual({ greet: { verdict: "pass", gate: false } });
    const job = h.store.db.prepare("SELECT result_json FROM jobs WHERE kind = 'verify'").get() as { result_json: string };
    expect(Object.keys(JSON.parse(job.result_json)).sort()).toEqual(["runId", "statuses", "verdicts"]);
    // Nothing of the manifest reaches any table: not its path, its files, its fingerprint or an assertion.
    const dump = JSON.stringify(h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((t) => h.store.db.prepare(`SELECT * FROM "${(t as { name: string }).name}"`).all()));
    // (An image's manifest digest is the registry's, not the verifier's.)
    for (const leak of [r.bundlePath, "artifacts", "dbDiff", "orders: +0"]) expect(dump).not.toContain(leak);
    expect(h.store.db.prepare("SELECT count(*) AS n FROM verify_runs").get()).toEqual({ n: 0 });
    // env_status still names the run's result directory, which the local API knows.
    expect((await h.liveStatus(st.id)).verified).toMatchObject({ runId: r.runId, verdict: "pass", treeId: rows[0]!.tree_id });
    expect((await h.api.handle(h.admin, "env.status", { env: st.id }) as EnvStatus).verified?.bundlePath).toBe(r.bundlePath);
  });

  it("refuses while the env is behind the worktree, queueing no verify job (T4, VER-1)", async () => {
    const { h, st } = await readyEnv();
    const verifies = () => h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'verify'").get() as { n: number };
    h.git.write(WT, "api/index.ts", "edited");
    await expect(h.api.handle(h.admin, "verifier.run", { env: st.id, scenario: "greet" })).rejects.toMatchObject({ code: "busy", message: expect.stringMatching(/behind .* run env_up first/) });
    expect(verifies()).toEqual({ n: 0 });
    // The tree the caller sends is the one checked: any tree but the served one is behind, the served one queues the job.
    const served = h.store.getEnv(st.id)!.desired.source!.treeId;
    await expect(h.controller.verify(st.id, { scenario: "greet", treeId: "f".repeat(40) })).rejects.toMatchObject({ code: "busy", message: expect.stringMatching(/behind/) });
    expect(verifies()).toEqual({ n: 0 });
    const jobId = await h.controller.verify(st.id, { scenario: "greet", treeId: served });
    expect(h.store.getJob(jobId)).toMatchObject({ kind: "verify", state: "queued", generation: 1, payload: { fingerprint: { treeId: served } } });
  });

  it("refuses an env that isn't ready, queueing no verify job, whether it is still coming up or asleep (VER-1)", async () => {
    const { h, st } = await readyEnv();
    const verifies = () => h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'verify'").get() as { n: number };
    const served = h.store.getEnv(st.id)!.desired.source!.treeId;
    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("sleeping");
    await expect(h.api.handle(h.admin, "verifier.run", { env: st.id, scenario: "greet" })).rejects.toMatchObject({ code: "busy", message: "env is sleeping; verify needs a ready env" });
    // Even with the tree it served last.
    await expect(h.controller.verify(st.id, { scenario: "greet", treeId: served })).rejects.toMatchObject({ code: "busy", message: "env is sleeping; verify needs a ready env" });
    // Coming up again: queued work, not ready yet.
    await h.local.up("user:alice", { worktree: WT });
    expect((await h.controller.status(st.id)).phase).not.toBe("ready");
    await expect(h.controller.verify(st.id, { scenario: "greet", treeId: served })).rejects.toMatchObject({ code: "busy", message: expect.stringMatching(/verify needs a ready env/) });
    expect(verifies()).toEqual({ n: 0 });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    await expect(h.controller.verify(st.id, { scenario: "greet", treeId: served })).resolves.toMatch(/^job_/);
  });

  it("refuses unknown scenarios, naming the ones that exist", async () => {
    const { h, st } = await readyEnv();
    await expect(h.api.handle(h.admin, "verifier.run", { env: st.id, scenario: "nope" })).rejects.toMatchObject({ message: "no scenario named nope; the spec has greet, checkout" });
  });

  it("counts a gate only once a person approved that exact spec, and an edit unapproves it (design §11.4)", async () => {
    const approved: Record<string, string> = {};
    const { h, st } = await readyEnv({ runners: [{ kind: "playwright", run: async () => ({ verdict: "pass", artifacts: [] }) }] });
    (h.api as unknown as { deps: { approveGate: unknown } }).deps.approveGate = async (_p: string, s: string, sha: string) => {
      approved[s] = sha;
      h.project.gates = { ...h.project.gates, [s]: { specSha256: sha } };
    };
    const before = await run(h, st.id, { gates: true });
    expect(before.scenarios.map((s) => [s.name, s.gate])).toEqual([["checkout", "unapproved"]]);
    expect((await h.controller.status(st.id)).verified!.gatesPassed).toBe(false);

    const { specSha256 } = (await h.api.handle(h.admin, "admin.verifyApprove", { project: "shop", scenario: "checkout", worktree: WT })) as { specSha256: string };
    expect(approved.checkout).toBe(specSha256);
    const after = await run(h, st.id, { gates: true });
    expect(after.scenarios[0]!.gate).toBe(true);
    expect((await h.controller.status(st.id)).verified!.gatesPassed).toBe(true);

    h.git.write(WT, "e2e/checkout.spec.ts", "test('checkout', () => { /* weakened */ })");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await run(h, st.id, { gates: true })).scenarios[0]!.gate).toBe("unapproved");
  });

  it("posts commit statuses unless asked not to", async () => {
    const posted: string[] = [];
    const { h, st } = await readyEnv({ reportStatuses: async (_wt, m) => m.scenarios.map((s) => (posted.push(s.name), `acme/shop@abc:pixie-env/${s.name}`)) });
    expect((await run(h, st.id, { scenario: "greet" })).statuses).toEqual(["acme/shop@abc:pixie-env/greet"]);
    expect((await run(h, st.id, { scenario: "greet", report: false })).statuses).toEqual([]);
    expect(posted).toEqual(["greet"]);
  });

  it("holds off an update while a verify runs, then applies it (design §7.5)", async () => {
    const { h, st } = await readyEnv();
    const jobId = await h.controller.verify(st.id, { scenario: "greet" });
    const job = await h.controller.claim("verifier", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    expect(job!.id).toBe(jobId);
    h.git.write(WT, "api/index.ts", "v2");
    const up = await h.local.up("user:alice", { worktree: WT });
    expect([up.phase, up.waiting]).toEqual(["ready", "waiting for verify to finish"]);
    await h.controller.report({ jobId, agentId: "verifier", status: "failed", error: { code: "internal", message: "stopped", retryable: false } });
    await h.executor.drain();
    expect(await h.controller.status(st.id)).toMatchObject({ phase: "ready", servedGeneration: 2 });
  });

  it("holds off a sleep, and the wake and start after it, until the verify finishes", async () => {
    const { h, st } = await readyEnv();
    const jobId = await h.controller.verify(st.id, { scenario: "greet" });
    await h.controller.claim("verifier", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    const kinds = () => (h.store.db.prepare("SELECT kind FROM jobs WHERE env_id = ? AND kind IN ('sleep','wake','start','sync')").all(st.id) as { kind: string }[]).map((r) => r.kind);
    const before = kinds();
    await h.controller.sleep(st.id);
    await h.controller.tick();
    expect(await h.executor.drain()).toEqual([]);
    expect(await h.controller.status(st.id)).toMatchObject({ phase: "ready", waiting: "waiting for verify to finish" });
    await h.local.up("user:alice", { worktree: WT });
    await h.controller.tick();
    expect(await h.executor.drain()).toEqual([]);
    expect(kinds()).toEqual(before);
    await h.controller.report({ jobId, agentId: "verifier", status: "succeeded", result: {} });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
  });

  it("holds off a rebuild's start, as well as its sync, until the verify finishes", async () => {
    const { h, st } = await readyEnv();
    const jobId = await h.controller.verify(st.id, { scenario: "greet" });
    await h.controller.claim("verifier", { runtimes: ["local-compose"], maxParallel: 1 }, 0);
    const before = h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE env_id = ? AND kind IN ('sync','build','start')").get(st.id) as { n: number };
    await h.controller.rebuild(st.id, ["api"]);
    await h.controller.tick();
    expect(await h.executor.drain()).toEqual([]);
    expect((h.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE env_id = ? AND kind IN ('sync','build','start')").get(st.id) as { n: number }).n).toBe(before.n);
    await h.controller.report({ jobId, agentId: "verifier", status: "succeeded", result: {} });
    await h.executor.drain();
    expect(jobKinds(h.store, st.id).slice(-4)).toEqual(["sync", "build", "start", "seed"]);
  });

  it("runs Playwright in the edge's network namespace as the host user, with the worktree read-only, and brings artifacts back", async () => {
    const { h, st } = await readyEnv({ runners: undefined });
    // What the host's `tar -cf - . | base64` sends back: Playwright's output dir with one trace.
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const out = mkdtempSync(join((await import("node:os")).tmpdir(), "pw-out-"));
    mkdirSync(join(out, "checkout"));
    writeFileSync(join(out, "checkout/trace.zip"), "PK-trace");
    // Real runs bring back megabytes of video; enough files that reading them outlasts any early cleanup.
    for (let i = 0; i < 40; i++) writeFileSync(join(out, "checkout", `video-${i}.webm`), Buffer.alloc(256 * 1024, i));
    const artifactsTar = execFileSync("tar", ["-cf", "-", "."], { cwd: out, maxBuffer: 64 * 1024 * 1024 }).toString("base64");
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", truncated: false });
    h.runtime.transportAnswer = (argv) => {
      if (argv[0] === "cat" && argv[1]!.endsWith("node_modules/@playwright/test/package.json")) return ok('{"name":"@playwright/test","version":"1.61.0"}');
      if (argv[0] === "docker" && argv[1] === "ps" && argv.includes("label=com.docker.compose.service=pixie-edge")) return ok("3f2a9c\n");
      if (argv[0] === "id") return ok(argv[1] === "-u" ? "1000\n" : "1001\n");
      if (argv[0] === "docker" && argv[1] === "run") return { code: 1, stdout: "1 failed", stderr: "", truncated: false };
      if (argv[0] === "sh" && argv[2]!.includes("tar -cf")) return ok(artifactsTar);
      return undefined;
    };
    const r = await run(h, st.id, { scenario: "checkout", report: false });
    const docker = h.runtime.transportRuns.find((a) => a[0] === "docker" && a[1] === "run")!;
    const env = h.store.getEnv(st.id)!;
    const trace = r.scenarios[0]!.artifacts.find((a) => a.endsWith("checkout/trace.zip"))!;
    expect(readFileSync(trace, "utf8")).toBe("PK-trace");
    expect(docker.slice(0, 11)).toEqual(["docker", "run", "--rm", "--network", "container:3f2a9c", "--ipc=host", "--init", "--user", "1000:1001", "-e", "HOME=/tmp"]);
    expect(docker).toContain("mcr.microsoft.com/playwright:v1.61.0-noble");
    expect(docker).toContain(`${WT}:/work:ro`);
    expect(docker).toContain("PLAYWRIGHT_BASE_URL=" + h.compiled(env.id).urls.web);
    expect(docker.slice(-6)).toEqual(["npx", "--no-install", "playwright", "test", "e2e/checkout.spec.ts", "--config=/pixie/playwright.config.mjs"]);
    expect(r.scenarios[0]!.verdict).toBe("error"); // exit 1 with no report.json: playwright itself failed
    expect(h.runtime.transportRuns.some((a) => a[0] === "rm" || a.join(" ").includes("verify/vr_"))).toBe(true);
  });

  it("picks the install from the worktree's lockfile (VER-7)", () => {
    expect(installCommand(["package.json", "package-lock.json"])).toBe("npm ci --ignore-scripts --no-audit --no-fund");
    expect(installCommand(["package.json", "pnpm-lock.yaml"])).toBe("corepack pnpm install --frozen-lockfile --ignore-scripts");
    expect(installCommand(["package.json"])).toBe("npm install --ignore-scripts --no-audit --no-fund --no-package-lock");
    expect(installCommand([])).toBeNull();
  });

  it("installs the worktree's dependencies on a VM once, from its lockfile, in a container, before Playwright runs (VER-7)", async () => {
    const { h, st } = await readyEnv({ runners: undefined, remote: true });
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", truncated: false });
    let installed = false;
    h.runtime.transportAnswer = (argv) => {
      if (argv[0] === "cat" && argv[1]!.endsWith("node_modules/@playwright/test/package.json")) return installed ? ok('{"version":"1.61.0"}') : { code: 1, stdout: "", stderr: "No such file", truncated: false };
      if (argv[0] === "sh" && argv[2]!.includes("ls -1 package.json")) return ok("package.json\npackage-lock.json\n");
      if (argv[0] === "docker" && argv[1] === "run" && argv.includes(NODE_IMAGE)) { installed = true; return ok(""); }
      if (argv[0] === "docker" && argv[1] === "ps") return ok("3f2a9c\n");
      if (argv[0] === "id") return ok(argv[1] === "-u" ? "1000\n" : "1001\n");
      if (argv[0] === "docker" && argv[1] === "run") return { code: 1, stdout: "", stderr: "", truncated: false };
      return undefined;
    };
    await run(h, st.id, { scenario: "checkout", report: false });
    const runs = h.runtime.transportRuns.filter((a) => a[0] === "docker" && a[1] === "run");
    const root = h.runtime.layout(st.id, WT).root;
    expect(runs[0]).toEqual(["docker", "run", "--rm", "--user", "1000:1001", "-e", "HOME=/tmp", "-v", `${root}:/w`, "-w", "/w", NODE_IMAGE, "sh", "-c", "npm ci --ignore-scripts --no-audit --no-fund"]);
    // Then Playwright runs with the installed version's image.
    expect(runs[1]).toContain("mcr.microsoft.com/playwright:v1.61.0-noble");
  });

  it("never installs into the developer's own worktree on local Docker (VER-7)", async () => {
    const { h, st } = await readyEnv({ runners: undefined });
    await run(h, st.id, { scenario: "checkout", report: false });
    expect(h.runtime.transportRuns.some((a) => a.includes(NODE_IMAGE))).toBe(false);
  });

  it("asks for the worktree's dependencies when @playwright/test isn't installed", async () => {
    const { h, st } = await readyEnv({ runners: undefined });
    const r = await run(h, st.id, { scenario: "checkout", report: false });
    expect(r.scenarios[0]!.verdict).toBe("error");
    expect(r.scenarios[0]!.failedAssertion).toMatch(/@playwright\/test is not installed in the worktree/);
    expect(h.runtime.transportRuns.some((a) => a[0] === "docker" && a[1] === "run")).toBe(false);
  });
});

describe("envd seeds no identities (design §5.2, §5.11)", () => {
  it("has no env.identity method, and runs a scenario with no session of envd's", async () => {
    const { h, st } = await readyEnv();
    await expect(h.api.handle(h.admin, "env.identity" as never, { env: st.id } as never)).rejects.toMatchObject({ code: "invalid" });
    const r = await run(h, st.id, { scenario: "greet" });
    expect(r.verdict).toBe("pass");
  });
});

describe("Stop hook gate (design §12.2)", () => {
  const st = (o: Partial<EnvStatus>) => ({ id: "e", slug: "s", phase: "ready", behind: false, urls: {}, worktreeTreeId: "t2", ...o }) as EnvStatus;
  const call = (s: EnvStatus) => (async () => s) as never;
  const verified = (treeId: string, gatesPassed: boolean) => ({ runId: "r", treeId, verdict: gatesPassed ? "pass" : "fail", gatesPassed, at: 0, bundlePath: "/ev/r" });

  it.each([
    ["no verify run", st({}), true],
    ["a run for older code", st({ verified: verified("t1", true) }), true],
    ["failed gates", st({ verified: verified("t2", false) }), true],
    ["passing gates for this tree", st({ verified: verified("t2", true) }), false],
  ])("%s → block: %s", async (_, s, block) => {
    const out = await runHook("stop", { cwd: "/wt" }, call(s), { PIXIE_ENV_STOP_GATE: "1" });
    expect(out ? JSON.parse(out).decision : "").toBe(block ? "block" : "");
  });
});

describe("verify_list and evidence_get (ouroboros S6)", () => {
  const agent = (principal: string) => ({ principal, envs: "own" as const, verbs: "agent" as const });

  it("lists each scenario's runner, gate flag and approval against its current spec hash", async () => {
    const { h, st } = await readyEnv();
    const list = async () => ((await h.api.handle(agent("user:alice"), "verifier.list", { env: st.id })) as { scenarios: unknown[] }).scenarios;
    expect(await list()).toEqual([
      { name: "greet", runner: "http", gate: false, approval: "not-a-gate" },
      { name: "checkout", runner: "playwright", gate: true, approval: "unapproved" },
    ]);
    h.project.gates = { checkout: { specSha256: await h.local.gateHash("shop", "checkout", WT) } };
    expect((await list())[1]).toMatchObject({ approval: "approved" });
    h.git.write(WT, "e2e/checkout.spec.ts", "test('checkout, edited', …)");
    expect((await list())[1]).toMatchObject({ approval: "changed" });
  });

  it("summarizes an evidence bundle by runId, for its owner only", async () => {
    const { h, st } = await readyEnv();
    const r = await run(h, st.id, { scenario: "greet" });
    const sum = (await h.api.handle(agent("user:alice"), "verifier.evidence", { run_id: r.runId })) as Record<string, unknown>;
    expect(sum).toMatchObject({ runId: r.runId, verdict: "pass", bundlePath: r.bundlePath, scenarios: [{ name: "greet", verdict: "pass", attempts: 1 }] });
    expect(sum.headSha).toBe(h.store.getEnv(st.id)!.desired.source!.headSha);
    await expect(h.api.handle(agent("user:bob"), "verifier.evidence", { run_id: r.runId })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("registers the verifier's own tools on envd's MCP server, routed as verifier.* methods with their arguments unread (VER-6)", async () => {
    const { tools } = await import("@pixie/verify");
    const { TOOLS } = await import("../src/mcp/tools.js");
    for (const t of tools) {
      const def = TOOLS.find((x) => x.name === t.name)!;
      expect(def.inputSchema).toEqual(t.inputSchema);
      const args = { env: "e1", scenario: "greet", run_id: "vr_1", extra: { theirs: true } };
      expect(def.toCall(args, "/w")).toEqual({ method: t.method, params: args });
    }
    expect(TOOLS.filter((x) => tools.some((t) => t.name === x.name)).map((x) => x.name)).toEqual(["verify_run", "verify_list", "evidence_get"]);
  });

  it("takes an evidence bundle's owner from the control plane's record of the run, never the result directory (VER-6)", async () => {
    const { h, st } = await readyEnv();
    const r = await run(h, st.id, { scenario: "greet" });
    const file = join(r.bundlePath, "manifest.json");
    const m = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...m, env: { ...m.env, id: "env_of_bob" } }));
    expect(await h.api.handle(agent("user:alice"), "verifier.evidence", { run_id: r.runId })).toMatchObject({ runId: r.runId });
    await expect(h.api.handle(agent("user:bob"), "verifier.evidence", { run_id: r.runId })).rejects.toMatchObject({ code: "forbidden" });
    // A result directory the control plane has no run for is no bundle at all.
    h.store.db.prepare("DELETE FROM verify_verdicts").run();
    await expect(h.api.handle(agent("user:alice"), "verifier.evidence", { run_id: r.runId })).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a runId that is not one verify_run returned, so no path can escape the evidence directory", async () => {
    const { h } = await readyEnv();
    await expect(h.api.handle(h.admin, "verifier.evidence", { run_id: "../../cli.token" })).rejects.toMatchObject({ code: "invalid" });
    await expect(h.api.handle(h.admin, "verifier.evidence", { run_id: "vr_20260101T120000_abcdef" })).rejects.toMatchObject({ code: "not_found" });
  });
});
