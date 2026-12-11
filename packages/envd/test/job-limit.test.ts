/**
 * The executor's job limit and batches (design §8.5, §9.5 Batches, increment 12): limits.max_parallel_jobs
 * caps the jobs one executor runs at once, a job beyond it says it waits for a job slot, and a batch caller
 * brings many environments up without waiting and then waits on all of them.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { startDaemon } from "../src/daemon.js";
import { silentLogger } from "../src/log.js";
import type { EnvStatus } from "../src/protocol/types.js";
import { FakeRuntime, FakeClock, harness, WT } from "./fakes.js";

async function until(cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`condition never held: ${cond.toString()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("limits.max_parallel_jobs (design §8.5)", () => {
  it("runs 8 of ten provisions at once, and the other two say they wait for a job slot (JOB-1)", { timeout: 30_000 }, async () => {
    const h = harness({ remote: true, maxParallel: 8, limits: { maxActiveEnvs: 20 } });
    let release!: () => void;
    h.runtime.hold.provision = new Promise((r) => (release = r));
    const envs: EnvStatus[] = [];
    for (let i = 0; i < 10; i++) envs.push(await h.local.up("user:alice", { worktree: WT, name: `batch-${i}` }));
    h.executor.start();
    try {
      await until(() => h.runtime.provisioning === 8);
      await new Promise((r) => setTimeout(r, 200));
      expect(h.runtime.peakProvisioning).toBe(8);
      const waiting = (await Promise.all(envs.map((e) => h.controller.status(e.id)))).filter((s) => s.waiting);
      expect(waiting.map((s) => [s.phase, s.waiting])).toEqual(Array(2).fill(["provisioning", "waiting for a job slot (8 running, limits.max_parallel_jobs 8)"]));
      release();
      await until(async () => (await Promise.all(envs.map((e) => h.controller.status(e.id)))).every((s) => s.phase === "ready"), 25_000);
      expect(h.runtime.peakProvisioning).toBe(8);
    } finally {
      release();
      await h.executor.stop();
    }
  });

  it("reads limits.max_parallel_jobs, 8 by default, into the executor's AgentCaps.maxParallel (JOB-1)", async () => {
    expect(parseConfig("", "/s").limits.maxParallelJobs).toBe(8);
    expect(parseConfig("limits: { max_parallel_jobs: 10 }\n", "/s").limits.maxParallelJobs).toBe(10);
    expect(() => parseConfig("limits: { max_parallel_jobs: 0 }\n", "/s")).toThrow(/limits\.max_parallel_jobs must be a positive whole number/);
    const state = mkdtempSync(join(tmpdir(), "pixie-jobs-"));
    const d = await startDaemon({ stateDir: state, log: silentLogger, runtimes: { "local-compose": new FakeRuntime(new FakeClock(Date.now())) },
      config: parseConfig("gateway: { port: 0 }\nmcp: { port: 0 }\nlimits: { max_parallel_jobs: 5 }\n", state) });
    try {
      expect(d.executor.caps.maxParallel).toBe(5);
    } finally {
      await d.stop();
    }
  });
});

describe("batches (design §9.5)", () => {
  it("brings ten named environments up with env_up without waiting, then env_wait on each: all reach ready (JOB-3)", { timeout: 30_000 }, async () => {
    const h = harness({ remote: true, maxParallel: 8, limits: { maxActiveEnvs: 20 } });
    const ups = await Promise.all(Array.from({ length: 10 }, (_, i) => h.api.handle(h.admin, "env.up", { worktree: WT, name: `case-${i}`, waitSeconds: 0 }) as Promise<EnvStatus>));
    expect(new Set(ups.map((e) => e.id)).size).toBe(10);
    expect(ups.every((e) => e.phase !== "ready")).toBe(true);
    h.executor.start();
    try {
      const done = await Promise.all(ups.map((e) => h.api.handle(h.admin, "env.wait", { env: e.id, until: "ready", timeoutSeconds: 25 }) as Promise<EnvStatus>));
      expect(done.map((e) => e.phase)).toEqual(Array(10).fill("ready"));
      expect(new Set(done.map((e) => e.urls.web)).size).toBe(10);
    } finally {
      await h.executor.stop();
    }
  });
});

describe("pixie-env doctor (design §14.2)", () => {
  it("checks Compose 2.24 or later and no AWS account, even for a config with an ec2 block (JOB-4, GH-1003)", async () => {
    const state = mkdtempSync(join(tmpdir(), "pixie-doctor-"));
    writeFileSync(join(state, "config.yaml"), `projects:
  large:
    runtimes:
      allowed: [ec2]
      ec2: { region: us-east-2, subnet_ids: [subnet-a], security_group_id: sg-1, instance_profile: p, instance_type: m7i.2xlarge, ami: ami-1 }
`, { mode: 0o600 });
    const prior = process.env.PIXIE_ENV_HOME;
    process.env.PIXIE_ENV_HOME = state;
    // A stand-in docker first on PATH: its daemon answers, and its Compose reports PIXIE_TEST_COMPOSE_VERSION.
    const bin = join(state, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), `#!/bin/sh\ncase "$1 $2" in\n  "info --format") echo 27.0.1 ;;\n  "compose version") echo "$PIXIE_TEST_COMPOSE_VERSION" ;;\n  *) exit 1 ;;\nesac\n`);
    chmodSync(join(bin, "docker"), 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = `${bin}:${priorPath}`;
    const run = async () => {
      const out: string[] = [];
      const code = await runCli(["doctor"], { out: (l: string) => out.push(l), err: (l: string) => out.push(l) });
      return { code, out: out.join("\n") };
    };
    try {
      process.env.PIXIE_TEST_COMPOSE_VERSION = "2.24.0";
      const ok = await run();
      // doctor checks Compose 2.24 or later: 2.24.0 passes, and so does a later one.
      expect(ok.out).toMatch(/^ok {4}docker and compose 2\.24\+$/m);
      expect(ok.out).not.toMatch(/security group|vCPU quota|sweeper/);
      process.env.PIXIE_TEST_COMPOSE_VERSION = "v2.29.1";
      expect((await run()).out).toMatch(/^ok {4}docker and compose 2\.24\+$/m);
      // An older Compose fails, naming the version it found and the fix.
      process.env.PIXIE_TEST_COMPOSE_VERSION = "2.23.3";
      const bad = await run();
      expect(bad.code).toBe(1);
      expect(bad.out).toContain("FAIL  docker and compose 2.24+: Docker Compose 2.24.0 or later is required, found 2.23.3 (fix: install Docker Compose 2.24.0+)");
    } finally {
      process.env.PATH = priorPath;
      delete process.env.PIXIE_TEST_COMPOSE_VERSION;
      if (prior === undefined) delete process.env.PIXIE_ENV_HOME;
      else process.env.PIXIE_ENV_HOME = prior;
    }
  });
});
