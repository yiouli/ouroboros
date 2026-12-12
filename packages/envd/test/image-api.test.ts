/**
 * The image API through envd's socket methods (design §5.2, §5.7): the real API, controller, store and
 * executor, with the local builder's stand-in. Docker builds themselves are in e2e/image-api.e2e.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { BuildRecord, BuildRequest } from "../src/protocol/images.js";
import type { Params } from "../src/protocol/ipc.js";
import type { TokenScope } from "../src/protocol/tokens.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalImageBuilder } from "../src/agent/build/local-builder.js";
import type { JobPayloads } from "../src/protocol/jobs.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";
import { installFakeDocker } from "./fake-docker.js";
import { harness } from "./fakes.js";

const TREE = "a".repeat(40);
const req = (o: Partial<BuildRequest> = {}): Params["image.build"] => ({
  project: "shop", output: { push: { repo: "rbb/case-1", tag: "v1" } }, context: { files: [{ path: "Dockerfile", mode: "100644", sha256: "0".repeat(64), content: "RlJPTSBzY3JhdGNo" }] },
  dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 600, ...o,
});
const rbb: TokenScope = { principal: "tool:rbb", envs: "own", verbs: ["image.resolve", "image.build", "image.wait", "image.status", "image.logs", "image.cancel", "image.list", "builder.status"], images: { prefixes: ["rbb/"] } };

const setup = (o: Parameters<typeof harness>[0] = {}) => {
  const h = harness({ ...o, images: { registry: "localhost:5000", ...o.images } });
  const call = <M extends keyof Params>(scope: TokenScope, m: M, p: Params[M]) => h.api.handle(scope, m, p) as Promise<never>;
  return { ...h, call };
};

describe("the image API's methods (IMG-1)", () => {
  it("builds, waits, reads status, logs and the list, and resolves the pushed tag as present", async () => {
    const h = setup();
    const queued: BuildRecord = await h.call(rbb, "image.build", req());
    expect(queued).toMatchObject({ buildId: expect.stringMatching(/^bld_/), key: "rbb/case-1:v1", state: "queued", joined: false, attempt: 0 });
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }] })).toEqual({ images: [{ repo: "rbb/case-1", tag: "v1", state: "building", buildId: queued.buildId }] });
    expect(await h.executor.drain()).toEqual(["image_build"]);
    const done: BuildRecord = await h.call(rbb, "image.wait", { buildId: queued.buildId, timeoutSeconds: 5 });
    expect(done).toMatchObject({ state: "done", outcome: "built", reason: "built", ref: expect.stringMatching(/^localhost:5000\/rbb\/case-1@sha256:[0-9a-f]{64}$/), attempt: 1, logTail: [`#1 building ${queued.buildId}`], builderVersion: "fake" });
    expect(await h.call(rbb, "image.status", { buildId: queued.buildId })).toMatchObject({ state: "done", outcome: "built" });
    expect(await h.call(rbb, "image.logs", { buildId: queued.buildId })).toMatchObject({ data: expect.stringContaining("building"), done: true });
    expect((await h.call(rbb, "image.list", {}) as BuildRecord[]).map((b) => b.buildId)).toEqual([queued.buildId]);
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }], readFiles: [{ path: "/etc/os-release" }] })).toEqual({
      images: [{ repo: "rbb/case-1", tag: "v1", state: "present", ref: done.ref, manifestDigest: done.manifestDigest, configDigest: done.configDigest, files: { "/etc/os-release": "read /etc/os-release" } }],
    });
    expect(await h.call(rbb, "builder.status", {})).toEqual({ state: "running", running: 0, queued: 0, services: [] });
  });

  it("answers the admin methods: adopt a digest, stop a service, and the local builder has no VM to stop", async () => {
    const h = setup();
    const digest = `sha256:${"e".repeat(64)}`;
    h.imageBuilder.present.add(digest);
    expect(await h.call(h.admin, "admin.imageAdopt", { project: "shop", repo: "rbb/old", tag: "2024", manifestDigest: digest })).toMatchObject({ state: "present", manifestDigest: digest });
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/old", tag: "2024" }] })).toMatchObject({ images: [{ state: "present", ref: `localhost:5000/rbb/old@${digest}` }] });
    expect(await h.call(h.admin, "admin.builderServiceStop", { project: "shop", name: "proxy" })).toEqual({ stopped: true });
    expect(await h.call(h.admin, "admin.builderStop", {})).toEqual({ stopped: false });
    await expect(h.call(rbb, "admin.imageAdopt", { project: "shop", repo: "rbb/old", tag: "x", manifestDigest: digest })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("token scope (IMG-2)", () => {
  it("refuses a repository outside the token's prefixes, for resolve, build and service images", async () => {
    const h = setup();
    await expect(h.call(rbb, "image.build", req({ output: { push: { repo: "pixie/shop-api", tag: "x" } } }))).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/only under rbb\/, not pixie\/shop-api/) });
    await expect(h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "pixie/shop-api", tag: "x" }] })).rejects.toMatchObject({ code: "forbidden" });
    await expect(h.call(rbb, "image.build", req({ services: [{ name: "p", image: "pixie/proxy@sha256:1", port: 80, alias: "p", ready: { http: "/" } }] }))).rejects.toMatchObject({ code: "forbidden" });
    await expect(h.call(rbb, "image.build", req({ output: { load: { ref: "other/x:1" } } }))).rejects.toMatchObject({ code: "forbidden" });
    expect(h.store.listBuilds()).toEqual([]);
  });

  it("keeps the image API from a token with no image prefixes, an agent's included", async () => {
    const h = setup();
    const agent: TokenScope = { principal: "agent:a", envs: "own", verbs: "agent" };
    await expect(h.call(agent, "image.build", req())).rejects.toMatchObject({ code: "forbidden", message: "this token may not call image.build" });
    await expect(h.call({ ...rbb, images: { prefixes: [] } }, "image.resolve", { project: "shop", images: [] })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("reads only the token's own or prefixed builds", async () => {
    const h = setup();
    const b: BuildRecord = await h.call(h.admin, "image.build", req({ output: { push: { repo: "pixie/shop-api", tag: "t" } } }));
    await expect(h.call(rbb, "image.status", { buildId: b.buildId })).rejects.toMatchObject({ code: "forbidden" });
    expect(await h.call(rbb, "image.list", {})).toEqual([]);
  });
});

describe("joining by key (IMG-6)", () => {
  it("joins the same key and request hash with joined: true and one job; refuses the same key with another hash", async () => {
    const h = setup();
    const a: BuildRecord = await h.call(rbb, "image.build", req());
    const b: BuildRecord = await h.call({ ...rbb, principal: "tool:rbb-2" }, "image.build", req({ deadlineSeconds: 30, memoryGb: 2 }));
    expect([b.buildId, b.joined, a.joined]).toEqual([a.buildId, true, false]);
    expect(h.store.getBuild(a.buildId)!.waiters).toEqual(["tool:rbb", "tool:rbb-2"]);
    await expect(h.call(rbb, "image.build", req({ args: { X: "1" } }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/key rbb\/case-1:v1 is building another request/) });
    expect(await h.executor.drain()).toEqual(["image_build"]);
  });

  it("never reuses a failed build: the next request with its key starts a new one", async () => {
    const h = setup();
    h.imageBuilder.next = () => ({ outcome: "failed", reason: "step_failed", exitCode: 2 });
    const a: BuildRecord = await h.call(rbb, "image.build", req());
    await h.executor.drain();
    expect(await h.call(rbb, "image.status", { buildId: a.buildId })).toMatchObject({ outcome: "failed", reason: "step_failed" });
    h.imageBuilder.next = () => ({});
    const b: BuildRecord = await h.call(rbb, "image.build", req());
    expect([b.buildId === a.buildId, b.joined, b.state]).toEqual([false, false, "queued"]);
  });

  it("returns a tag envd recorded and the registry still holds as built/present without building; force builds anyway", async () => {
    const h = setup();
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    const again: BuildRecord = await h.call(rbb, "image.build", req());
    expect(again).toMatchObject({ state: "done", outcome: "built", reason: "present" });
    expect(await h.executor.drain()).toEqual([]);
    expect(await h.call(rbb, "image.build", req({ force: true }))).toMatchObject({ state: "queued" });
  });
});

describe("discard builds (IMG-7)", () => {
  it("need a key the caller chooses, and leave no image", async () => {
    const h = setup();
    await expect(h.call(rbb, "image.build", req({ output: { discard: true } }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/discard build needs a key/) });
    const b: BuildRecord = await h.call(rbb, "image.build", req({ output: { discard: true }, key: "control:case-1" }));
    await h.executor.drain();
    const done: BuildRecord = await h.call(rbb, "image.status", { buildId: b.buildId });
    expect(done).toMatchObject({ key: "control:case-1", outcome: "built", reason: "built" });
    expect(h.imageBuilder.present.size).toBe(0);
  });
});

describe("every build ends with an outcome and a reason (IMG-9)", () => {
  it.each<[string, (h: ReturnType<typeof setup>) => Promise<BuildRecord>, string, string]>([
    ["built", async (h) => { const b: BuildRecord = await h.call(rbb, "image.build", req()); await h.executor.drain(); return h.call(rbb, "image.status", { buildId: b.buildId }); }, "built", "built"],
    ["a cancel while queued", async (h) => { const b: BuildRecord = await h.call(rbb, "image.build", req()); return h.call(rbb, "image.cancel", { buildId: b.buildId }); }, "cancelled", "caller"],
    ["a failed step", async (h) => { h.imageBuilder.next = () => ({ outcome: "failed", reason: "step_failed" }); const b: BuildRecord = await h.call(rbb, "image.build", req()); await h.executor.drain(); return h.call(rbb, "image.status", { buildId: b.buildId }); }, "failed", "step_failed"],
    ["the queue timeout", async (h) => {
      const b: BuildRecord = await h.call(rbb, "image.build", req({ queueTimeoutSeconds: 60, memoryGb: 100 }));
      h.clock.advance(61_000);
      await h.executor.drain();
      return h.call(rbb, "image.status", { buildId: b.buildId });
    }, "infrastructure", "builder_unavailable"],
  ])("%s", async (_n, run, outcome, reason) => {
    const h = setup();
    const r = await run(h);
    expect([r.state, r.outcome, r.reason]).toEqual(["done", outcome, reason]);
    expect(r.endedAt).toBeGreaterThan(0);
  });

  it("a cancel while running stops the build through its job, as cancelled/caller", async () => {
    const h = setup();
    h.imageBuilder.held.add("rbb/case-1:v1");
    const b: BuildRecord = await h.call(rbb, "image.build", req({ key: "rbb/case-1:v1" }));
    const running = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.getBuild(b.buildId)!.state).toBe("running");
    await h.call(rbb, "image.cancel", { buildId: b.buildId });
    await running;
    expect(await h.call(rbb, "image.status", { buildId: b.buildId })).toMatchObject({ state: "done", outcome: "cancelled", reason: "caller" });
  });
});

describe("admission (IMG-5, through the queue)", () => {
  it("holds a build past max_parallel_builds until a slot frees", async () => {
    const h = setup({ images: { maxParallelBuilds: 1 } });
    h.imageBuilder.held.add("k1");
    const a: BuildRecord = await h.call(rbb, "image.build", req({ key: "k1" }));
    const b: BuildRecord = await h.call(rbb, "image.build", req({ key: "k2", output: { push: { repo: "rbb/case-2", tag: "v1" } } }));
    const first = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(await h.executor.runOnce()).toBeNull();
    expect(h.store.getBuild(b.buildId)!.state).toBe("queued");
    h.imageBuilder.release(a.buildId);
    await first;
    h.clock.advance(11_000);
    expect((await h.executor.runOnce())?.kind).toBe("image_build");
    expect(h.store.getBuild(b.buildId)).toMatchObject({ state: "done", outcome: "built" });
  });
});

describe("resolve (IMG-22)", () => {
  it("is absent when nothing recorded the tag, and when the registry no longer holds the recorded digest", async () => {
    const h = setup();
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }] })).toEqual({ images: [{ repo: "rbb/case-1", tag: "v1", state: "absent" }] });
    const b: BuildRecord = await h.call(rbb, "image.build", req());
    await h.executor.drain();
    h.imageBuilder.present.clear();
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }] })).toMatchObject({ images: [{ state: "absent" }] });
    // And so a build of it builds again rather than trusting the record.
    expect(await h.call(rbb, "image.build", req())).toMatchObject({ state: "queued" });
    void b;
  });

  it("trusts only digests envd recorded: one the registry holds that nothing recorded or adopted is absent", async () => {
    const h = setup();
    h.imageBuilder.present.add(`sha256:${"f".repeat(64)}`);
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }] })).toMatchObject({ images: [{ state: "absent" }] });
  });

  it("is absent when the tag now holds another digest than the one envd recorded", async () => {
    const h = setup();
    const b: BuildRecord = await h.call(rbb, "image.build", req());
    await h.executor.drain();
    const recorded = h.store.getBuild(b.buildId)!.manifest_digest!;
    h.imageBuilder.present.delete(recorded);
    h.imageBuilder.present.add(`sha256:${"9".repeat(64)}`);
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }] })).toMatchObject({ images: [{ state: "absent" }] });
  });

  it("caches read-back files by configDigest, so a second resolve doesn't touch the builder", async () => {
    const h = setup();
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    const files = [{ path: "/app/version" }];
    await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }], readFiles: files });
    const calls: unknown[] = [];
    const check = h.imageBuilder.check.bind(h.imageBuilder);
    h.imageBuilder.check = async (i, f) => (calls.push(f), check(i, f));
    expect(await h.call(rbb, "image.resolve", { project: "shop", images: [{ repo: "rbb/case-1", tag: "v1" }], readFiles: files })).toMatchObject({ images: [{ files: { "/app/version": "read /app/version" } }] });
    expect(calls).toEqual([undefined]);
  });
});

describe("networks and hosts (IMG-23)", () => {
  it.each([["host"], ["bridge"], ["container:x"]])("refuses network %s", async (network) => {
    const h = setup();
    await expect(h.call(rbb, "image.build", req({ network: network as never }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/network must be none or egress/) });
  });
  it("hands extraHosts to buildx as --add-host", async () => {
    const restore = installFakeDocker();
    try {
      const root = mkdtempSync(join(tmpdir(), "img-hosts-"));
      const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o), secrets: async () => null, pollMs: 50, registry: "localhost:5000" });
      const h = setup();
      const df = "FROM scratch\n";
      const context = { files: [{ path: "Dockerfile", mode: "100644" as const, sha256: createHash("sha256").update(df).digest("hex"), content: Buffer.from(df).toString("base64") }] };
      const rec: BuildRecord = await h.call(rbb, "image.build", req({ context, network: "egress", extraHosts: { "pkg.internal": "10.0.0.5", "mirror.internal": "10.0.0.6" } }));
      // The request the job carries is the one the local builder runs.
      const payload = h.store.buildJob(rec.buildId)!.payload as JobPayloads["image_build"];
      expect(payload.request.extraHosts).toEqual({ "pkg.internal": "10.0.0.5", "mirror.internal": "10.0.0.6" });
      await b.build(payload, { log: () => {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() });
      const argv = readFileSync(process.env.FAKE_LOG!, "utf8").split("\n").find((l) => l.startsWith("docker buildx build"))!;
      expect(argv).toContain("--add-host pkg.internal:10.0.0.5 --add-host mirror.internal:10.0.0.6");
      expect(argv).toContain("--network default");
    } finally {
      restore();
    }
  }, 20_000);

  it("accepts none and egress, and refuses an extraHosts entry that isn't an address", async () => {
    const h = setup();
    expect(await h.call(rbb, "image.build", req({ network: "egress", extraHosts: { "pkg.internal": "10.0.0.5" } }))).toMatchObject({ state: "queued" });
    await expect(h.call(rbb, "image.build", req({ key: "x", extraHosts: { a: "$(id)" } }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/extraHosts a must map to an address/) });
  });
});

describe("requests that name the operator's secrets and repositories", () => {
  it("mounts only the secrets a token's images.secrets lists, since a build that mounts a secret can print it (design §14.5)", async () => {
    const h = setup();
    const err = await h.call(rbb, "image.build", req({ secrets: [{ id: "stripe", ref: "STRIPE_KEY" }] })).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "forbidden", message: expect.stringMatching(/this token may not mount secret STRIPE_KEY/) });
    await expect(h.call(rbb, "image.build", req({ ssh: [{ id: "default", keyRef: "build_ssh_key" }] }))).rejects.toMatchObject({ code: "forbidden" });
    // Another secret listed doesn't stand for this one.
    await expect(h.call({ ...rbb, images: { prefixes: ["rbb/"], secrets: ["NPM_TOKEN"] } }, "image.build", req({ secrets: [{ id: "stripe", ref: "STRIPE_KEY" }] }))).rejects.toMatchObject({ code: "forbidden" });
  });

  it("accepts only secrets the operator profile holds for the project, and passes refs, never values", async () => {
    const h = setup();
    const rbbS: TokenScope = { ...rbb, images: { prefixes: ["rbb/"], secrets: ["NPM_TOKEN", "STRIPE_KEY"] } };
    await expect(h.call(rbbS, "image.build", req({ secrets: [{ id: "npm", ref: "NPM_TOKEN" }] }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/secret NPM_TOKEN isn't one projects\.shop\.secrets holds/) });
    const b: BuildRecord = await h.call(rbbS, "image.build", req({ secrets: [{ id: "stripe", ref: "STRIPE_KEY" }] }));
    const job = h.store.buildJob(b.buildId)!;
    expect((job.payload as { secrets: Record<string, string> }).secrets).toEqual({ stripe: "env:STRIPE_KEY" });
  });

  it("refuses a git context's localRepo that isn't the project's repository", async () => {
    const h = setup();
    const err = await h.call(rbb, "image.build", req({ context: { git: { tree: TREE, localRepo: "/home/someone/other" } } })).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "forbidden", message: expect.stringMatching(/localRepo isn't project shop's repository/) });
    // The refusal is audited in the control plane, which never stores a path (SEAM-10).
    expect((err as Error).message).not.toContain("/home/someone/other");
    expect(JSON.stringify(h.store.audit({ limit: 20 }))).not.toContain("/home/someone/other");
    expect(await h.call(rbb, "image.build", req({ context: { git: { tree: TREE, localRepo: h.project.repo! } } }))).toMatchObject({ state: "queued" });
  });

  it("audits a build request without its inline file content", async () => {
    const h = setup();
    await h.call(rbb, "image.build", req());
    const row = h.store.audit({ limit: 1 })[0]!;
    expect(row.action).toBe("image.build");
    expect(JSON.stringify(row.detail)).not.toContain("RlJPTSBzY3JhdGNo");
    expect(JSON.stringify(row.detail)).toContain("0".repeat(64));
  });
});

describe("a region's builder VM (design §5.7)", () => {
  const ECR = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
  const vm = (o: { maxParallelBuilds?: number; instanceType?: string } = {}) =>
    setup({ images: { registry: ECR, builders: { "us-west-2": { maxParallelBuilds: o.maxParallelBuilds ?? 4, instanceType: o.instanceType ?? "m7i.4xlarge" } } } });

  it("builds a request that names no region on the registry region's builder VM, and one that names local on the local builder", async () => {
    const h = vm();
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    await h.call(rbb, "image.build", { ...req({ output: { push: { repo: "rbb/case-2", tag: "v1" } }, region: "local" }) });
    await h.executor.drain();
    expect(h.vmBuilder.builds.map((b) => [b.region, b.request.output])).toEqual([["us-west-2", { push: { repo: "rbb/case-1", tag: "v1" } }]]);
    expect(h.imageBuilder.builds.map((b) => b.region)).toEqual(["local"]);
  });

  it("builds on the one builder region's VM when the registry is the one each hosted VM runs, which names no region (GH-1160)", async () => {
    const h = setup({ images: { registry: "127.0.0.1:5000", builders: { "us-west-2": { maxParallelBuilds: 4, instanceType: "m7i.4xlarge" } } } });
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    expect(h.vmBuilder.builds.map((b) => b.region)).toEqual(["us-west-2"]);
    expect(h.imageBuilder.builds).toEqual([]);
  });

  it("keeps building locally when the profile configures no builder for the registry's region", async () => {
    const h = setup({ images: { registry: ECR } });
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    expect(h.imageBuilder.builds.map((b) => b.region)).toEqual(["local"]);
  });

  it("refuses a region with no builder, and load outputs there: a builder VM pushes", async () => {
    const h = vm();
    await expect(h.call(rbb, "image.build", req({ region: "eu-west-1" }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/no builders\.eu-west-1/) });
    await expect(h.call(rbb, "image.build", req({ output: { load: { ref: "rbb/x:1" } } }))).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/load is for the local builder/) });
  });

  it("renews the builder in a scan of its own when no project's EC2 scan covers its region, naming no data volume once builds run on VMs of their own (HOLD-4, HOLD-5, GH-983)", async () => {
    const DAY = 86_400_000;
    // The project runs on local Docker only; nothing else would renew the builder.
    const h = setup({ images: { registry: ECR, builders: { "us-west-2": { maxParallelBuilds: 4, instanceType: "m7i.4xlarge" } } }, builders: { "us-west-2": { holdMs: 30 * DAY } } });
    expect(h.project.runtimes.allowed).toEqual(["local-compose"]);
    await h.call(rbb, "image.build", req());
    await h.executor.drain();
    const admin = { principal: "user:alice", envs: "all" as const, verbs: "admin" as const };
    const reap = h.api.handle(admin, "admin.reap", {}) as Promise<{ scans: unknown[] }>;
    // The handler queues the scan once the store answers; then the executor runs it.
    await new Promise((r) => setTimeout(r, 20));
    await h.executor.drain();
    expect((await reap).scans).toEqual([{ builder: "us-west-2", state: "succeeded", plan: null, error: null }]);
    const job = h.store.db.prepare("SELECT payload_json FROM jobs WHERE kind = 'reap_scan'").all() as { payload_json: string }[];
    expect(job.map((j) => JSON.parse(j.payload_json))).toEqual([{
      runtime: "ec2", project: "", machineId: "m1", scope: { region: "us-west-2" }, renewOnly: true,
      holds: { envs: [], builderRemainingMs: 30 * DAY, builderHoldMs: 30 * DAY },
    }]);
    // It renews by abandon_days (30 here, not the 14-day default), and reaps nothing: no instance is listed, so none can be taken for an orphan.
    expect(h.ec2!.calls.filter((c) => c.method === "renew").map((c) => c.args[0])).toEqual([{ envs: [], builderRemainingMs: 30 * DAY, builderHoldMs: 30 * DAY }]);
    expect(h.ec2!.count("managed")).toBe(0);
    // Where a project's EC2 scan covers the region, that scan renews the builder instead.
    const remote = setup({ remote: true, builders: { "us-west-2": { holdMs: 14 * DAY } } });
    await remote.controller.scheduleReap();
    expect((remote.store.db.prepare("SELECT payload_json FROM jobs WHERE kind = 'reap_scan'").all() as { payload_json: string }[]).map((j) => JSON.parse(j.payload_json).project)).toEqual(["shop"]);
  });

  it("admits builds by the region's slots, each with its own VM's memory less 8 GB (64 GB for an m7i.4xlarge) (GH-983)", async () => {
    const h = vm({ maxParallelBuilds: 2 });
    for (const k of ["a", "b", "c"]) h.vmBuilder.held.add(`rbb/${k}:1`);
    const build = (k: string, memoryGb: number) => h.call(rbb, "image.build", req({ key: `rbb/${k}:1`, output: { push: { repo: `rbb/${k}`, tag: "1" } }, memoryGb })) as Promise<BuildRecord>;
    const state = (b: BuildRecord) => h.store.getBuild(b.buildId)!.state;
    const a = await build("a", 30);
    const runA = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(state(a)).toBe("running");
    // 30 + 30 GB is more than one VM's 56 GB, but b gets a VM of its own, so it starts beside a.
    const b = await build("b", 30);
    const runB = h.executor.runOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(state(b)).toBe("running");
    // Both slots are taken now: even a 1 GB build waits.
    const c = await build("c", 1);
    h.clock.advance(11_000);
    expect(await h.executor.runOnce()).toBeNull();
    expect(state(c)).toBe("queued");
    h.vmBuilder.release(a.buildId);
    h.vmBuilder.release(b.buildId);
    await Promise.all([runA, runB]);
  });

  it("stops its builder for admin.builderStop", async () => {
    const h = vm();
    expect(await h.call(h.admin, "admin.builderStop", {})).toEqual({ stopped: true });
    expect(h.vmBuilder.stops).toBe(1);
  });

  it("adopts a digest only when the tag holds it in the registry, and the next build of that tag finds it present (BLD-16)", async () => {
    const h = vm();
    const digest = `sha256:${"f".repeat(64)}`;
    await expect(h.call(h.admin, "admin.imageAdopt", { project: "shop", repo: "rbb/theirs", tag: "t1", manifestDigest: digest })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/doesn't hold/) });
    h.vmBuilder.present.add(digest);
    expect(await h.call(h.admin, "admin.imageAdopt", { project: "shop", repo: "rbb/theirs", tag: "t1", manifestDigest: digest })).toMatchObject({ state: "present", ref: `${ECR}/rbb/theirs@${digest}` });
    const again = (await h.call(rbb, "image.build", req({ output: { push: { repo: "rbb/theirs", tag: "t1" } } }))) as BuildRecord;
    expect(again).toMatchObject({ state: "done", outcome: "built", reason: "present", manifestDigest: digest });
    expect(h.vmBuilder.builds).toHaveLength(0);
  });
});
