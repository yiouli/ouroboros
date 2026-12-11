/**
 * The local builder's records (design §4.4, §8.6): a build's content fields go to
 * builds/<id>/record.json, which I5 buildContent returns and the image API merges over the store's
 * row, and a build's directories are removed after 14 days. Uses the stand-in docker.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILD_RETENTION_MS, LocalImageBuilder } from "../src/agent/build/local-builder.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";
import type { JobPayloads } from "../src/protocol/jobs.js";
import { installFakeDocker } from "./fake-docker.js";
import { ImageService } from "../src/control/images.js";
import { SqliteStore, sqliteStore } from "../src/control/store-sqlite.js";

let restore: () => void;
beforeAll(() => {
  restore = installFakeDocker();
});
afterAll(() => restore());

const ctx = () => ({ log: () => {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() });
const payload = (buildId: string): JobPayloads["image_build"] => ({
  buildId, requestHash: "h".repeat(64), region: "local", secrets: {}, sshKeys: {},
  request: { project: "shop", output: { load: { ref: "rbb/x:1" } }, context: { files: [] }, dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 60 },
});

describe("the local builder's records (IMG-21)", () => {
  it("keeps a build's content fields in builds/<id>/record.json, which buildContent returns", async () => {
    process.env.FAKE_EXIT = "1";
    const root = mkdtempSync(join(tmpdir(), "lb-"));
    const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o), secrets: async () => null, pollMs: 50, cgroupParent: "/docker.slice/capped.slice" });
    const ended = await b.build(payload("bld_1"), ctx());
    expect(readFileSync(process.env.FAKE_LOG!, "utf8")).toMatch(/docker buildx build .*--cgroup-parent \/docker\.slice\/capped\.slice/);
    expect(ended).toMatchObject({ outcome: "failed", reason: "step_failed", exitCode: 2, failedStep: "[2/2] RUN make" });
    const record = JSON.parse(readFileSync(join(root, "builds/bld_1/record.json"), "utf8"));
    expect(record).toMatchObject({ exitCode: 2, failedStep: "[2/2] RUN make", builderVersion: expect.stringMatching(/pixie-build-run\/1/), logBytes: expect.any(Number) });
    expect(record.logTail.at(-1)).toMatch(/#5 ERROR: .*exit code: 2/);
    expect(await b.content("bld_1")).toEqual(record);
    expect(JSON.parse(readFileSync(join(root, "builds/bld_1/request.json"), "utf8"))).toMatchObject({ output: { load: { ref: "rbb/x:1" } } });
    // The context goes when the build ends; the log stays.
    expect(existsSync(join(root, "builder/builds/bld_1/context"))).toBe(false);
    expect(existsSync(join(root, "builder/builds/bld_1/log"))).toBe(true);
  }, 20_000);

  it("has the image API merge record.json over the store's row: a build's record carries the content fields", async () => {
    process.env.FAKE_EXIT = "1";
    const root = mkdtempSync(join(tmpdir(), "lb-"));
    const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o), secrets: async () => null, pollMs: 50 });
    const ended = await b.build(payload("bld_m"), ctx());
    const store = new SqliteStore(":memory:");
    store.insertOrJoinBuild({ id: "bld_m", key: "rbb/x:1", request_hash: "h", project: "shop", principal: "tool:rbb", builder_region: "local", repo: "rbb/x", tag: "1",
      deadline_s: 60, memory_gb: null, request: null, queued_at: 1, waiters: [], state: "done", outcome: ended.outcome, reason: ended.reason, ended_at: 2 });
    const images = new ImageService({ store: sqliteStore(store), clock: { now: () => 3, sleep: async () => {} }, config: { prefixes: ["rbb/"], maxParallelBuilds: 2, projects: () => [] }, rpc: {
      buildContent: (id) => b.content(id), buildLog: (id, r) => b.log(id, r), imageCheck: async () => [], builderStatus: (_r, c) => b.status(c), builderStop: async () => false, builderServiceStop: async () => false } });
    const rec = await images.status({ principal: "tool:rbb", envs: "own", verbs: ["image.status"], images: { prefixes: ["rbb/"] } }, "bld_m");
    // From the store: the outcome. From record.json, through buildContent: the exit code, the step, the log.
    expect(rec).toMatchObject({ buildId: "bld_m", state: "done", outcome: "failed", reason: "step_failed", exitCode: 2, failedStep: "[2/2] RUN make", builderVersion: expect.stringMatching(/pixie-build-run/) });
    expect(rec.logTail.at(-1)).toMatch(/exit code: 2/);
  }, 20_000);

  it("removes builds/<id>/ and its log after 14 days, and keeps younger ones", async () => {
    expect(BUILD_RETENTION_MS).toBe(14 * 86_400_000);
    process.env.FAKE_EXIT = "0";
    const root = mkdtempSync(join(tmpdir(), "lb-"));
    const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o), secrets: async () => null, pollMs: 50 });
    expect(await b.build(payload("bld_old"), ctx())).toMatchObject({ outcome: "built", manifestDigest: "sha256:img1" });
    await b.build(payload("bld_new"), ctx());
    const now = Date.now();
    const old = (now - 14 * 86_400_000 - 60_000) / 1000;
    const young = (now - 13 * 86_400_000) / 1000;
    for (const d of ["builder/builds/bld_new", "builds/bld_new"]) utimesSync(join(root, d), young, young);
    for (const d of ["builder/builds/bld_old", "builds/bld_old"]) utimesSync(join(root, d), old, old);
    expect(await b.prune(now)).toEqual(["bld_old"]);
    expect([existsSync(join(root, "builder/builds/bld_old")), existsSync(join(root, "builds/bld_old")), existsSync(join(root, "builds/bld_new"))]).toEqual([false, false, true]);
  }, 20_000);
});

describe("a build refused before its runner starts (IMG-15)", () => {
  // A secret that resolves, written first, then something that refuses the build: no secrets directory may outlive it.
  const refused = async (id: string, extra: Partial<JobPayloads["image_build"]["request"]>, sshKeys: Record<string, string> = {}) => {
    process.env.FAKE_EXIT = "0";
    const root = mkdtempSync(join(tmpdir(), "lb-"));
    const tmp = mkdtempSync(join(tmpdir(), "lb-tmp-"));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o),
        secrets: async (ref) => (ref === "env:GOOD" ? "good-value" : null), pollMs: 50 });
      const p = payload(id);
      p.request = { ...p.request, secrets: [{ id: "good", ref: "GOOD" }], ...extra };
      p.secrets = { good: "env:GOOD", missing: "env:MISSING" };
      p.sshKeys = sshKeys;
      const ended = await b.build(p, ctx()).catch((e: Error) => e);
      return { ended, left: readdirSync(tmp).filter((n) => n.startsWith("pixie-build-secrets-")), buildx: existsSync(process.env.FAKE_LOG!) && readFileSync(process.env.FAKE_LOG!, "utf8").includes(join(root, "builder/builds", id)) };
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  };

  it("leaves no secrets directory when a later secret has no value in the operator profile", async () => {
    const r = await refused("bld_s1", { secrets: [{ id: "good", ref: "GOOD" }, { id: "missing", ref: "MISSING" }] });
    expect(r.ended).toMatchObject({ message: "secret MISSING has no value in the operator profile" });
    expect(r).toMatchObject({ left: [], buildx: false });
  }, 20_000);

  it("leaves no secrets directory when a deploy key has no value in the operator profile", async () => {
    const r = await refused("bld_s2", { ssh: [{ id: "default", keyRef: "KEY" }] }, { default: "env:KEY" });
    expect(r.ended).toMatchObject({ message: "deploy key KEY has no value in the operator profile" });
    expect(r).toMatchObject({ left: [], buildx: false });
  }, 20_000);

  it("leaves no secrets directory when an arg names a build-time service the request doesn't list", async () => {
    const r = await refused("bld_s3", { args: { PROXY: "{{services.nope.url}}" } });
    expect(r.ended).toMatchObject({ outcome: "infrastructure", reason: "service_unavailable" });
    expect(r).toMatchObject({ left: [], buildx: false });
  }, 20_000);
});

describe("a runner killed before its cleanup (IMG-15)", () => {
  /** Live processes of a session, from /proc. */
  const sessionOf = (sid: number) => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).filter((n) => {
    try {
      const st = readFileSync(`/proc/${n}/stat`, "utf8");
      const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
      return Number(f[3]) === sid && f[0] !== "Z";
    } catch {
      return false;
    }
  });

  it("ends the build as host_lost, stops the buildx it left running and removes its secrets", async () => {
    process.env.FAKE_EXIT = "0";
    process.env.FAKE_SLEEP = "30";
    const root = mkdtempSync(join(tmpdir(), "lb-"));
    const b = new LocalImageBuilder({ root: join(root, "builder"), recordsDir: join(root, "builds"), run: (a, o) => new LocalTransport().run(a, o),
      secrets: async () => "good-value", pollMs: 50 });
    const p = payload("bld_k");
    p.request = { ...p.request, secrets: [{ id: "good", ref: "GOOD" }] };
    p.secrets = { good: "env:GOOD" };
    const dir = join(root, "builder/builds/bld_k");
    const ended = b.build(p, ctx());
    try {
      for (let i = 0; i < 200 && !(existsSync(process.env.FAKE_LOG!) && readFileSync(process.env.FAKE_LOG!, "utf8").includes(join(dir, "meta.json"))); i++) await new Promise((r) => setTimeout(r, 25));
      const sid = Number(readFileSync(join(dir, "pid"), "utf8"));
      const secretsDir = readFileSync(join(dir, "secrets-dir"), "utf8");
      expect([existsSync(join(secretsDir, "secret-good")), sessionOf(sid).length > 1]).toEqual([true, true]);
      // Like an OOM kill: no trap runs.
      process.kill(sid, "SIGKILL");
      expect(await ended).toMatchObject({ outcome: "infrastructure", reason: "host_lost" });
      expect([existsSync(secretsDir), sessionOf(sid)]).toEqual([false, []]);
    } finally {
      delete process.env.FAKE_SLEEP;
    }
  }, 30_000);
});
