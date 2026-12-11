/**
 * Acceptance check 12 (design §16): with the executor instance terminated during a build, the Auto Scaling group's
 * replacement finishes the job, and `env_exec` succeeds on every environment that existed before (G6).
 *
 * A one-line change to the API brings the session's environment up again (after check 11 it sleeps), which builds the
 * API's image on the builder; while that image build runs, the executor's instance is terminated. The group's
 * replacement restores the executor's keys from Secrets Manager and finishes the image build, whose request it reads
 * from the stack's bucket. The environment's own build step held its tree on the old instance's disk, so it fails
 * `source_missing` and the next `env_up` sends the tree again (the reworded ACX-13, design §4.4); then every
 * environment that existed before the termination answers `env_exec`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { EnvStatus } from "../../src/protocol/types.js";
import { MIN } from "./harness.js";
import { HOSTED, PROJECT, SANDBOX, api, aws, awsJson, executorInstances, log, onInstance, ready, sleep, sourcePushes, update, type Session } from "./hosted.js";

describe.skipIf(!HOSTED)("check 12: the executor terminated during a build; the replacement finishes it (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;
  let before: string[] = [];

  beforeAll(async () => {
    s = await ready();
  }, 3 * 60 * MIN);

  it("with the executor instance terminated during a build, the group's replacement finishes the image build, and every earlier environment answers env_exec", async () => {
    const c = await api(s);
    before = (await c.call("env.list", {})).map((e) => e.id);
    expect(before).toContain(s.envId);
    const [first, ...others] = executorInstances(s);
    expect(others).toEqual([]);
    const fingerprint = awsJson(SANDBOX, "ssm", "get-parameter", "--name", `/pixie-env/${s.executorId}/relay-key`).Parameter.Value as string;
    // New code for the API: the up builds its image on the builder. The build takes four minutes more than its own
    // (a step that sleeps), so it outlasts the terminated instance's shutdown: in live run 2 a cached API build ended
    // within the 30 s the old instance took to go, which left nothing for the replacement to finish.
    const file = join(s.wt!, "services/api/src/version.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace(/VERSION = "[^"]+"/, `VERSION = "acceptance-12-${Date.now()}"`));
    const dockerfile = join(s.wt!, "services/api/Dockerfile");
    writeFileSync(dockerfile, readFileSync(dockerfile, "utf8").replace('FROM runtime AS api\n', 'FROM runtime AS api\nRUN sleep 240 # acceptance check 12: a build that outlasts its executor\n'));
    expect(readFileSync(dockerfile, "utf8")).toContain("RUN sleep 240");
    const target = ((await c.call("env.up", { worktree: s.wt! })) as EnvStatus).generation;
    // Mid-build: the env in its build step and an image build of the project running, polled every 2 s. (Waking, it may
    // serve its last generation for a while before the new one's build.)
    let running: string[] = [];
    let terminatedAt = 0;
    for (let i = 0; i < 1200 && !terminatedAt; i++) {
      const st = (await c.call("env.status", { env: s.envId! })) as EnvStatus;
      if (st.phase === "failed" || st.servedGeneration >= target) throw new Error(`the env passed its build before one was seen running: ${JSON.stringify(st).slice(0, 800)}`);
      // A build that has run 30 s is the API's (four minutes of sleep); the cached others end in seconds.
      const now = Date.now();
      const listed = st.phase === "building" ? (await c.call("image.list", { project: PROJECT, state: "running" })) as { buildId: string; startedAt?: number }[] : [];
      running = listed.map((b) => b.buildId);
      if (listed.some((b) => b.startedAt && now - b.startedAt > 30_000)) {
        log(`terminating the executor ${first} while build(s) ${running.join(", ")} run`);
        aws(SANDBOX, "ec2", "terminate-instances", "--instance-ids", first!);
        terminatedAt = Date.now();
        update(s, { terminatedExecutor: first, terminatedAt });
      } else await sleep(2_000);
    }
    expect(terminatedAt, "the env never reached its build with an image build running").toBeGreaterThan(0);
    // The old instance gone: from here only another instance can report the builds.
    let goneAt = 0;
    for (let i = 0; i < 60 && !goneAt; i++) {
      const state = awsJson(SANDBOX, "ec2", "describe-instances", "--instance-ids", first!).Reservations[0].Instances[0].State.Name as string;
      if (state === "terminated") goneAt = Date.now(); else await sleep(5_000);
    }
    expect(goneAt, "the terminated executor never went").toBeGreaterThan(0);
    log(`${first} terminated ${Math.round((goneAt - terminatedAt) / 1000)} s after the call`);
    // The group's replacement: a new instance, the same executor.
    let second: string | undefined;
    for (let i = 0; i < 90 && !second; i++) {
      second = executorInstances(s).find((x) => x !== first);
      if (!second) await sleep(10_000);
    }
    expect(second, "no replacement executor").toBeTruthy();
    log(`replacement ${second}`);
    // Each build that ran at the termination ends built with its digest; those still unfinished once the old instance
    // was gone, the API's among them, end after that: the replacement finished them.
    const unfinished: string[] = [];
    for (const id of running) if (((await c.call("image.status", { buildId: id })) as { state: string }).state !== "done") unfinished.push(id);
    log(`unfinished once ${first} was gone: ${unfinished.join(", ") || "none"}`);
    expect(unfinished.length, "no build outlasted the terminated executor").toBeGreaterThan(0);
    for (const id of running) {
      let b = { state: "running" } as { state: string; outcome?: string; manifestDigest?: string; attempt?: number; endedAt?: number; detail?: string };
      for (let i = 0; i < 180 && b.state !== "done"; i++) {
        b = (await c.call("image.status", { buildId: id })) as typeof b;
        if (b.state !== "done") await sleep(10_000);
      }
      log(`${id}: ${JSON.stringify({ state: b.state, outcome: b.outcome, attempt: b.attempt, digest: b.manifestDigest })}`);
      expect([b.state, b.outcome], `${id}: ${JSON.stringify(b).slice(0, 600)}`).toEqual(["done", "built"]);
      expect(b.manifestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      // It ended after the old instance was gone: the replacement reported it.
      if (unfinished.includes(id)) expect(b.endedAt!, `${id} ended ${Math.round((b.endedAt! - goneAt) / 1000)} s after the old executor was gone`).toBeGreaterThan(goneAt);
    }
    // The replacement did that work: the same key, no enrollment of its own, and the build in its journal.
    expect(awsJson(SANDBOX, "ssm", "get-parameter", "--name", `/pixie-env/${s.executorId}/relay-key`).Parameter.Value).toBe(fingerprint);
    let journal = "";
    for (let i = 0; i < 30 && !journal.includes("started in the executor role"); i++) {
      journal = await onInstance(second!, "journalctl -u pixie-executor --no-pager -o cat | grep -E 'enroll|image_build|started in the executor role' | tail -20 | cut -c1-300 || true", 120);
      if (!journal.includes("started in the executor role")) await sleep(10_000);
    }
    log(journal);
    expect(journal).toContain("started in the executor role");
    // The env's own build step lost its tree with the old disk: source_missing, then one env_up resends it, then ready.
    let st = (await c.call("env.wait", { env: s.envId!, until: "ready", timeoutSeconds: 1800 })) as EnvStatus;
    if (st.phase !== "ready") {
      expect([st.phase, st.lastError?.code], JSON.stringify(st).slice(0, 800)).toEqual(["failed", "source_missing"]);
      const pushes = sourcePushes(s).length;
      await c.call("env.up", { worktree: s.wt! });
      st = (await c.call("env.wait", { env: s.envId!, until: "ready", timeoutSeconds: 1800 })) as EnvStatus;
      expect(sourcePushes(s).length - pushes).toBe(1);
    }
    expect(st.phase, JSON.stringify(st).slice(0, 1500)).toBe("ready");
    // Every environment that existed before the termination answers env_exec through the replacement.
    for (const id of before) {
      const r = (await c.call("env.exec", { env: id, service: "api", argv: ["true"] })) as { code: number; stderr: string };
      expect([id, r.code], r.stderr).toEqual([id, 0]);
    }
  }, 150 * MIN);
});
