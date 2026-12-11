import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvidence } from "../src/agent/evidence-files.js";
import { HostedProjects } from "../src/local/hosted-projects.js";
import type { EnvRecord } from "../src/protocol/control.js";

const RUN = "vr_20261029T120000_abc123";
const env = (id: string): EnvRecord => ({ id, slug: "s", project: "hello", principal: "user:a", envKey: "k", phase: "ready", shipIgnored: [],
  target: { runtime: "ec2", handle: null, project: "hello", envKey: "k", slug: "s", source: null, gateway: { port: 7480, domain: "localhost" }, generation: 1 } });

describe("verifier results in the hosted mode (design §4.2, §5.5)", () => {
  const exDir = mkdtempSync(join(tmpdir(), "pixie-exev-"));
  mkdirSync(join(exDir, RUN, "home"), { recursive: true });
  writeFileSync(join(exDir, RUN, "manifest.json"), JSON.stringify({ runId: RUN, env: { id: "env_1" } }));
  writeFileSync(join(exDir, RUN, "home", "trace.zip"), Buffer.from([0, 1, 2, 255]));

  it("RLY-13: the executor answers I5 evidence with a run's files, only for the run's own environment", () => {
    const files = readEvidence(exDir, "env_1", RUN);
    expect(files.map((f) => f.path).sort()).toEqual(["home/trace.zip", "manifest.json"]);
    expect(() => readEvidence(exDir, "env_2", RUN)).toThrow(/forbidden/);
    expect(() => readEvidence(exDir, "env_1", "../etc")).toThrow(/invalid/);
    expect(() => readEvidence(exDir, "env_1", "vr_20261029T120000_ffffff")).toThrow(/not_found/);
  });

  it("RLY-13: results are copied to ~/.pixie-env/evidence/<run-id>/ when read, and nothing escapes it", async () => {
    const evidenceDir = mkdtempSync(join(tmpdir(), "pixie-ev-"));
    const calls: string[] = [];
    const hosted = new HostedProjects({
      workspace: {} as never, control: {} as never, worktrees: {} as never, machineId: "m", evidenceDir, projects: {},
      relay: {
        syncPlan: async () => ({ shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }), sourceKnown: async () => [], pushSource: async () => ({ stored: true }),
        evidence: async (envId, _t, runId) => { calls.push(`${envId}:${runId}`); return [...readEvidence(exDir, envId, runId), { path: "../escape.txt", content: "eA==" }]; },
      },
    });
    expect(hosted.evidenceManifest(RUN)).toBeNull();
    await hosted.fetchEvidence(RUN, env("env_1"));
    expect(calls).toEqual([`env_1:${RUN}`]);
    expect(hosted.evidenceManifest(RUN)).toMatchObject({ runId: RUN });
    expect([...readFileSync(join(evidenceDir, RUN, "home", "trace.zip"))]).toEqual([0, 1, 2, 255]);
    expect(() => readFileSync(join(evidenceDir, "escape.txt"))).toThrow();
    expect(hosted.bundlePath(RUN)).toBe(join(evidenceDir, RUN));
  });
});

describe("verifier results in the stack's bucket (design §5.11, §4.4)", () => {
  it("ACX-16: a hosted verify run's files go to evidence/<run-id>/ in the bucket, the manifest last, and leave the executor's disk", async () => {
    const { harness, SPEC, WT } = await import("./fakes.js");
    const { BucketEvidence } = await import("../src/agent/bucket-evidence.js");
    const { FakeBucket } = await import("./aws-fakes.js");
    const bucket = new FakeBucket();
    let sink: InstanceType<typeof BucketEvidence> | null = null;
    const h = harness({ evidenceSink: (runId) => sink!.upload(runId), fetch: async () => new Response("{}", { status: 201 }) });
    sink = new BucketEvidence({ store: bucket, dir: join(h.stateDir, "evidence") });
    h.git.write(WT, "compose.env.yaml", SPEC.replace("  ready:", "  verify:\n    scenarios:\n      greet:\n        runner: http\n        requests: [{ route: api, method: POST, path: /greet, expect: 201 }]\n  ready:"));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    h.executor.start();
    try {
      // In process, the self-hosted local API then looks for the run in the executor's result directory: it's gone.
      await expect(h.api.handle(h.admin, "verifier.run", { env: st.id, scenario: "greet" })).rejects.toThrow(/left no result directory/);
    } finally { await h.executor.stop(); }
    const runId = /^evidence\/([^/]+)\//.exec(bucket.puts[0] ?? "")?.[1] ?? "";
    expect(runId).toMatch(/^vr_/);
    const keys = bucket.puts.filter((k) => k.startsWith(`evidence/${runId}/`));
    expect(keys.length).toBeGreaterThan(1);
    expect(keys.at(-1)).toBe(`evidence/${runId}/manifest.json`);
    expect(JSON.parse(bucket.objects.get(`evidence/${runId}/manifest.json`)!.toString())).toMatchObject({ runId, env: { id: st.id } });
    expect(() => readFileSync(join(h.stateDir, "evidence", runId, "manifest.json"))).toThrow();
    // RLY-13: I5 evidence reads the run back from the bucket, for its own environment only.
    const files = await sink.read(st.id, runId);
    expect(files.map((f) => f.path)).toContain("manifest.json");
    await expect(sink.read("env_other", runId)).rejects.toThrow(/forbidden/);
    await expect(sink.read(st.id, "vr_20261029T120000_ffffff")).rejects.toThrow(/not_found/);
  });

  it("ACX-16: results expire evidence_days after they're written, by the bucket's lifecycle rule, encrypted with the stack's KMS key", async () => {
    const { BucketEvidence } = await import("../src/agent/bucket-evidence.js");
    const { SdkS3 } = await import("../src/profile/s3.js");
    const sent: { name: string; input: Record<string, any> }[] = [];
    const s3 = new SdkS3({ bucket: "pixie-env-b", region: "us-east-2", kmsKeyId: "arn:aws:kms:us-east-2:1:key/k" });
    (s3 as unknown as { client: unknown }).client = { send: async (c: { constructor: { name: string }; input: Record<string, any> }) => { sent.push({ name: c.constructor.name, input: c.input }); return {}; } };
    const ev = new BucketEvidence({ store: s3, dir: mkdtempSync(join(tmpdir(), "pixie-ev-")) });
    await ev.retain(30);
    await s3.put(`evidence/${RUN}/manifest.json`, "{}");
    expect(sent[0]).toMatchObject({ name: "PutBucketLifecycleConfigurationCommand", input: { Bucket: "pixie-env-b",
      LifecycleConfiguration: { Rules: [{ Status: "Enabled", Filter: { Prefix: "evidence/" }, Expiration: { Days: 30 } }] } } });
    expect(sent[1]).toMatchObject({ name: "PutObjectCommand", input: { Key: `evidence/${RUN}/manifest.json`, ServerSideEncryption: "aws:kms", SSEKMSKeyId: "arn:aws:kms:us-east-2:1:key/k" } });
  });

  it("RLY-13: read through the relay from the bucket, results are copied to ~/.pixie-env/evidence/<run-id>/", async () => {
    const { BucketEvidence } = await import("../src/agent/bucket-evidence.js");
    const { FakeBucket } = await import("./aws-fakes.js");
    const bucket = new FakeBucket();
    await bucket.put(`evidence/${RUN}/home/trace.zip`, Buffer.from([9, 8, 7]));
    await bucket.put(`evidence/${RUN}/manifest.json`, JSON.stringify({ runId: RUN, env: { id: "env_1" } }));
    const fromBucket = new BucketEvidence({ store: bucket, dir: mkdtempSync(join(tmpdir(), "pixie-exev-")) });
    const evidenceDir = mkdtempSync(join(tmpdir(), "pixie-ev-"));
    const hosted = new HostedProjects({
      workspace: {} as never, control: {} as never, worktrees: {} as never, machineId: "m", evidenceDir, projects: {},
      relay: {
        syncPlan: async () => ({ shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }), sourceKnown: async () => [], pushSource: async () => ({ stored: true }),
        evidence: (envId, _t, runId) => fromBucket.read(envId, runId),
      },
    });
    await hosted.fetchEvidence(RUN, env("env_1"));
    expect([...readFileSync(join(evidenceDir, RUN, "home", "trace.zip"))]).toEqual([9, 8, 7]);
    await expect(hosted.fetchEvidence(RUN, env("env_2"))).rejects.toThrow(/forbidden/);
  });
});
