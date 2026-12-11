import { describe, expect, it } from "vitest";
import { COMPOSE, defaultServices, harness, SPEC, WT } from "./fakes.js";

const CLOUD_SPEC = SPEC.replace("  hooks:\n", `  cloud:
    sqs: { mode: localstack, service: localstack, init: ["awslocal sqs create-queue --queue-name orders-\${ENV_ID}"] }
  hooks:
`);
const CLOUD_COMPOSE = COMPOSE + "  localstack: { image: localstack/localstack:3 }\n";

function cloudHarness() {
  const h = harness();
  h.git.addRepo(WT, { "compose.env.yaml": CLOUD_SPEC, "compose.yaml": CLOUD_COMPOSE, "api/index.ts": "v1", "api/Dockerfile": "FROM node", "web/page.tsx": "v1", "web/Dockerfile": "FROM node" });
  let localstack: "starting" | "healthy" = "healthy";
  h.runtime.serviceState = (c, boot) => [...defaultServices(c, boot), { name: "localstack", state: "running", health: localstack, startedAt: boot, image: "localstack/localstack:3" }];
  return { h, setLocalstack: (s: typeof localstack) => (localstack = s) };
}

const cloudExecs = (h: ReturnType<typeof harness>) => h.runtime.execs.filter((e) => e.service === "localstack");

describe("x-env.cloud init commands (spec-reference cloud, design §10)", () => {
  it("run inside their LocalStack service with tokens resolved, before the data providers", async () => {
    const { h } = cloudHarness();
    const provisionedAtExec: number[] = [];
    const ran = h.runtime.execResult;
    h.runtime.execResult = (req) => {
      if (req.service === "localstack") provisionedAtExec.push(h.data.provisioned);
      return ran(req);
    };
    const up = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const st = await h.controller.status(up.id);
    expect(st.phase).toBe("ready");
    expect(provisionedAtExec).toEqual([0]);
    expect(h.data.provisioned).toBe(1);
    expect(cloudExecs(h).map((e) => e.argv)).toEqual([["sh", "-c", `awslocal sqs create-queue --queue-name orders-${st.slug}`]]);
  });

  it("wait for the service to be healthy before running", async () => {
    const { h, setLocalstack } = cloudHarness();
    let polls = 0;
    const base = h.runtime.serviceState;
    h.runtime.serviceState = (c, boot) => {
      if (++polls > 3) setLocalstack("healthy");
      return base(c, boot);
    };
    setLocalstack("starting");
    const healthyAtExec: boolean[] = [];
    const ran = h.runtime.execResult;
    h.runtime.execResult = (req) => {
      if (req.service === "localstack") healthyAtExec.push(polls > 3);
      return ran(req);
    };
    const up = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("ready");
    expect(healthyAtExec).toEqual([true]);
  });

  it("run once per generation", async () => {
    const { h } = cloudHarness();
    const up = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(await h.local.up("user:alice", { worktree: WT })).toMatchObject({ generation: 1 });
    await h.executor.drain();
    expect(cloudExecs(h)).toHaveLength(1);
    h.git.write(WT, "api/index.ts", "v2");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(up.id)).servedGeneration).toBe(2);
    expect(cloudExecs(h)).toHaveLength(2);
  });

  it("fail the seed step with the command and its stderr when one exits non-zero", async () => {
    const { h } = cloudHarness();
    h.runtime.execResult = (req) => req.service === "localstack" ? { code: 1, stdout: "", stderr: "queue exists", truncated: false } : { code: 0, stdout: "", stderr: "", truncated: false };
    const up = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const st = await h.controller.status(up.id);
    expect(st.phase).toBe("failed");
    // Fixed wording only: the command and its output stay on the host (SEC-3).
    expect(st.lastError?.message).toMatch(/^cloud sqs's init on \S+ exited 1; read its output with env_logs$/);
  });
});
