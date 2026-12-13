/**
 * The image API on the builder VM (design §5.7 The runner, The registry, §12.2): the runner as the VM
 * runs it, for real with a stand-in docker, and the builder's steps against a scripted SSH connection:
 * the idle timer gates every build, each build runs as pixie-build-<id> in a slice of its own with its
 * MemoryMax and a private runtime directory, repositories are made IMMUTABLE first, and a tag someone
 * else pushed fails the build with a conflict that names it.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runnerScript, type RunPlan } from "../src/agent/build/runner.js";
import { START_IN_SLOT, VmBuilderHost, VmImageBuilder } from "../src/agent/build/vm-builder.js";
import { REFRESH_MS, REGISTRY_CREDS, type RegistryGrant } from "../src/runtime/ec2/registry-access.js";
import type { BuilderHandle, BuildRequest, RunnerResult } from "../src/protocol/images.js";
import type { JobPayloads } from "../src/protocol/jobs.js";
import type { ExecResult } from "../src/protocol/types.js";
import type { BuilderVm } from "../src/runtime/ec2/builder.js";
import type { S3Images } from "../src/runtime/ec2/s3-images.js";
import type { StepContext } from "../src/runtime/types.js";
import { installFakeDocker } from "./fake-docker.js";

const REGISTRY = "127.0.0.1:5000";
let restore: () => void;
beforeAll(() => {
  restore = installFakeDocker();
});
afterAll(() => restore());

const until = async (fn: () => unknown, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe("the runner on the builder VM (BLD-4)", () => {
  const SLOT = "/pixie.slice/pixie-build.slice/pixie-build-slot1.slice";
  /** The directories systemd and envd would make: the build's, the staging one with a secret, the unit's runtime one, its slot's cgroup. */
  const box = () => {
    const d = mkdtempSync(join(tmpdir(), "vm-runner-"));
    for (const x of ["build/context", "stage", "runtime", `cg${SLOT}`]) mkdirSync(join(d, x), { recursive: true });
    writeFileSync(join(d, "stage/secret-tok"), "s3cret");
    writeFileSync(join(d, "self-cgroup"), `0::${SLOT}/pixie-build-bld_1.service\n`);
    // A kill an earlier build in this slot took.
    oomKills(d, 3);
    return d;
  };
  const oomKills = (d: string, n: number) => writeFileSync(join(d, `cg${SLOT}/memory.events`), `low 0\nhigh 0\nmax 4\noom ${n}\noom_kill ${n}\n`);
  const plan = (d: string): RunPlan => ({
    dir: join(d, "build"), deadlineSeconds: 60, requires: [], imageRef: `${REGISTRY}/rbb/x:1`, readFiles: [], secretsDir: join(d, "runtime"), ssh: [],
    buildArgs: ["--progress=plain", "--secret", `id=tok,src=${join(d, "runtime/secret-tok")}`, "--load", "-t", `${REGISTRY}/rbb/x:1`, join(d, "build/context")],
    vm: { stageDir: join(d, "stage"), push: { ref: `${REGISTRY}/rbb/x:1`, repo: `${REGISTRY}/rbb/x` } },
  });
  const runIt = (d: string, env: Record<string, string> = {}) => {
    writeFileSync(join(d, "build/run.sh"), runnerScript(plan(d)));
    const p = spawn("bash", [join(d, "build/run.sh")], { stdio: "ignore", env: { ...process.env, PIXIE_SELF_CGROUP: join(d, "self-cgroup"), PIXIE_CGROUP_ROOT: join(d, "cg"), PIXIE_BUILDER_ROOT: d, ...env } });
    return p;
  };
  const result = (d: string) => (existsSync(join(d, "build/result.json")) ? JSON.parse(readFileSync(join(d, "build/result.json"), "utf8")) as RunnerResult : null);

  it("moves the staged secrets into its private runtime directory, pushes, reads the digest from RepoDigests, and counts the slot's OOM kills during the build", async () => {
    const d = box();
    writeFileSync(join(d, "peak"), "2147483648 10737418240\n");
    runIt(d, { FAKE_REPO_DIGEST: `${REGISTRY}/rbb/x@sha256:pushed`, FAKE_SLEEP: "1", PIXIE_PEAK_FILE: join(d, "peak") });
    await until(() => existsSync(join(d, "build/log")) && readFileSync(join(d, "build/log"), "utf8").includes("docker buildx build"));
    oomKills(d, 4);
    const r = (await until(() => result(d))) as RunnerResult;
    expect(r).toMatchObject({ status: "ok", exitCode: 0, manifestDigest: "sha256:pushed", configDigest: "sha256:img1", ref: `${REGISTRY}/rbb/x:1`, oomKill: 1 });
    // What the VM used, as its peak timer kept it, for the service's builder claim.
    expect(r).toMatchObject({ memPeak: 2147483648, diskUsed: 10737418240 });
    expect(existsSync(join(d, "stage"))).toBe(false);
    // Emptied when the runner ends; systemd removes the directory itself when the unit stops.
    expect(readdirSync(join(d, "runtime"))).toEqual([]);
    const log = readFileSync(process.env.FAKE_LOG!, "utf8");
    expect(log).toMatch(new RegExp(`docker buildx build .*--secret id=tok,src=${join(d, "runtime/secret-tok")}`));
    // RUN steps go under the slot's slice, the cgroup parent every build in the slot shares.
    expect(log).toContain(`docker buildx build --metadata-file ${join(d, "build/meta.json")} --cgroup-parent ${SLOT} `);
    // buildx found the secret where the unit's runtime directory holds it.
    expect(log).toContain(`secret ${join(d, "runtime/secret-tok")} present`);
    expect(log).toContain(`docker push ${REGISTRY}/rbb/x:1`);
    // The builder keeps no image past its build: the pushed copy is removed when the runner ends (GH-978).
    expect(log).toContain(`docker image rm ${REGISTRY}/rbb/x:1`);
  });

  it("refuses to build outside a build slot", async () => {
    const d = box();
    writeFileSync(join(d, "self-cgroup"), "0::/system.slice/pixie-build-bld_1.service\n");
    runIt(d);
    expect(await until(() => result(d))).toMatchObject({ status: "ok", exitCode: 1 });
    expect(readFileSync(join(d, "build/log"), "utf8")).toMatch(/isn't in a build slot/);
  });

  it("ends as push when docker push fails", async () => {
    const d = box();
    runIt(d, { FAKE_PUSH_EXIT: "1", FAKE_PUSH_OUT: "tag invalid: The image tag '1' already exists in the 'rbb/x' repository and cannot be overwritten because the repository is immutable." });
    expect(await until(() => result(d))).toMatchObject({ status: "push", exitCode: 1 });
    expect(readFileSync(join(d, "build/log"), "utf8")).toMatch(/already exists in the 'rbb\/x' repository/);
  });

  it("stopped by builder.sh floor, ends as memory_floor; cancelled, never pushes", async () => {
    const d = box();
    const floor = runIt(d, { FAKE_SLEEP: "20" });
    await until(() => existsSync(join(d, "build/log")) && readFileSync(join(d, "build/log"), "utf8").includes("docker buildx build"));
    writeFileSync(join(d, "build/floor"), "");
    floor.kill("SIGTERM");
    expect(await until(() => result(d))).toMatchObject({ status: "memory_floor" });

    const c = box();
    writeFileSync(process.env.FAKE_LOG!, "");
    const cancel = runIt(c, { FAKE_SLEEP: "20" });
    await until(() => existsSync(join(c, "build/log")) && readFileSync(join(c, "build/log"), "utf8").includes("docker buildx build"));
    cancel.kill("SIGTERM");
    expect(await until(() => result(c))).toMatchObject({ status: "cancelled" });
    expect(readFileSync(process.env.FAKE_LOG!, "utf8")).not.toContain("docker push");
  });
});

describe("build slots (BLD-4, BLD-9)", () => {
  /** START_IN_SLOT for real, with systemctl and systemd-run replaced by recorders; `running` maps live units to their slices. */
  const start = (running: Record<string, string>, o: { failLimit?: boolean } = {}) => {
    const d = mkdtempSync(join(tmpdir(), "slots-"));
    mkdirSync(join(d, "bin"));
    writeFileSync(join(d, "units"), Object.keys(running).map((u) => `${u} loaded active running build`).join("\n"));
    for (const [u, sl] of Object.entries(running)) writeFileSync(join(d, `slice-${u}`), `${sl}\n`);
    const fake = (name: string, body: string) => writeFileSync(join(d, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    fake("systemctl", `case "$1" in
  list-units) cat "$BOX/units" ;;
  show) cat "$BOX/slice-\${@: -1}" ;;
  set-property) echo "systemctl $*" >> "$BOX/calls"; ${o.failLimit ? "exit 1" : "true"} ;;
  *) echo "systemctl $*" >> "$BOX/calls" ;;
esac`);
    fake("systemd-run", `echo "systemd-run $*" >> "$BOX/calls"`);
    const r = spawnSync("sh", ["-c", START_IN_SLOT, "sh", "4G", "--unit=pixie-build-bld_new", "/bin/bash", "run.sh"], {
      encoding: "utf8", env: { ...process.env, PATH: `${join(d, "bin")}:${process.env.PATH}`, BOX: d, PIXIE_BUILDER_ROOT: d, UNIT: "pixie-build-bld_new.service" },
    });
    return { code: r.status, calls: readFileSync(join(d, "calls"), "utf8").trim().split("\n") };
  };

  it("start a build in the lowest slot no running build holds, and limit that slot to the build's memory", () => {
    expect(start({}).calls).toEqual([
      "systemd-run --slice=pixie-build-slot0.slice --unit=pixie-build-bld_new /bin/bash run.sh",
      "systemctl set-property --runtime pixie-build-slot0.slice MemoryMax=4G MemorySwapMax=0",
    ]);
    expect(start({ "pixie-build-bld_a.service": "pixie-build-slot0.slice", "pixie-build-bld_b.service": "pixie-build-slot2.slice" }).calls[0])
      .toBe("systemd-run --slice=pixie-build-slot1.slice --unit=pixie-build-bld_new /bin/bash run.sh");
    // A build after one that ended reuses its slot, and with it the cache its RUN steps keyed on that slot.
    expect(start({ "pixie-build-bld_b.service": "pixie-build-slot1.slice" }).calls[0]).toMatch(/--slice=pixie-build-slot0\.slice /);
  });

  it("stop the unit when its slot can't be limited", () => {
    const r = start({}, { failLimit: true });
    expect(r.code).toBe(3);
    expect(r.calls.at(-1)).toBe("systemctl stop pixie-build-bld_new.service");
  });
});

/** An SSH connection to a builder whose runner ends as `result` once it is started. */
class FakeBuilder {
  calls: string[][] = [];
  files = new Map<string, string>();
  armed = true;
  started = false;
  result: RunnerResult | null = null;
  log = "";
  /** The builder's Docker image store, as \`docker info\` reports it. */
  store: "containerd" | "classic" = "containerd";
  /** How full the VM's disk is, as df reports it. */
  diskPct = 12;
  onStart: () => RunnerResult | null = () => ({ status: "ok", exitCode: 0, manifestDigest: "sha256:pushed", configDigest: "sha256:cfg", builderVersion: "v", startedAt: 1, endedAt: 2 });

  async run(argv: string[]): Promise<ExecResult> {
    this.calls.push(argv);
    const out = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "", truncated: false });
    if (argv[0] === "systemctl" && argv[1] === "is-active") return argv.includes("--quiet") ? out("", this.armed ? 0 : 3) : out(this.started && !this.result ? "active" : "inactive");
    if (argv[0] === "sh" && argv[2]?.startsWith("df ")) return out(String(this.diskPct));
    if (argv[0] === "docker" && argv[1] === "info") return out(this.store === "containerd" ? '[["driver-type","io.containerd.snapshotter.v1"]]' : '[["Backing Filesystem","extfs"]]');
    if (argv[0] === "cat" && argv[1]!.endsWith("result.json")) return this.result ? out(JSON.stringify(this.result)) : out("", 1);
    if (argv.includes(START_IN_SLOT)) {
      this.started = true;
      this.result = this.onStart();
      return out("");
    }
    if (argv[0] === "bash" && argv[2]?.includes("stat -c %s")) {
      if (!argv[4]!.endsWith("/log") || !this.log) return out("", 3);
      return out(`${this.log.length}\n${Buffer.from(this.log).toString("base64")}`);
    }
    return out("");
  }
  async writeFile(path: string, content: string) {
    this.files.set(path, content);
  }
  pipeCommand() {
    return ["true"];
  }
}

const GRANT: RegistryGrant = { bucket: "b", region: "us-east-2", folder: "org_a", creds: { accessKeyId: "AKIA-1", secretAccessKey: "s", sessionToken: "t", expiresAt: 1_800_000_000_000 } };
const handle = (n: number): BuilderHandle => ({ region: "us-east-2", instanceId: `i-${n}`, volumeId: "", az: "us-east-2a", instanceType: "m7i.4xlarge", sshDir: `/tmp/x/i-${n}` });
const ctx: StepContext = { log() {}, signal: new AbortController().signal, heartbeat: async () => {}, plugins: {} as never, now: () => Date.now() };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const request = (o: Partial<BuildRequest> = {}): BuildRequest => ({
  project: "shop", output: { push: { repo: "rbb/x", tag: "t1" } }, network: "egress", deadlineSeconds: 600, memoryGb: 4,
  context: { files: [{ path: "Dockerfile", mode: "100644", sha256: sha("FROM alpine\n"), content: Buffer.from("FROM alpine\n").toString("base64") }] },
  dockerfile: { path: "Dockerfile" }, secrets: [{ id: "tok", ref: "NPM_TOKEN" }], ...o,
});
const payload = (req: BuildRequest): JobPayloads["image_build"] => ({ buildId: "bld_1", requestHash: "h1", region: "us-east-2", request: req, secrets: { tok: "env:NPM" }, sshKeys: {} });

function setup(o: { held?: string; digest?: string | null; store?: "containerd" | "classic"; found?: boolean; diskPct?: number } = {}) {
  const t = new FakeBuilder();
  if (o.store) t.store = o.store;
  if (o.diskPct !== undefined) t.diskPct = o.diskPct;
  const caches: [string, number][] = [];
  /** The builds VMs were launched for, and the VMs terminated, in order. */
  const launched: { id: string; deadlineSeconds: number }[] = [];
  const terminated: string[] = [];
  let n = 0;
  const vm = {
    launch: async (_p: unknown, b: { id: string; deadlineSeconds: number }) => (launched.push(b), handle(++n)),
    find: async () => (o.found ? handle(99) : null),
    terminate: async (h: BuilderHandle) => { terminated.push(h.instanceId); },
    list: async () => [], terminateAll: async () => 0, idleArmed: async () => t.armed, transport: async () => t,
  } as unknown as BuilderVm;
  /** The registry bucket: the tag holds `held` before a build starts, and `digest`, by default the build's, after. */
  const images = {
    keepCache: async (r: string, days: number) => { caches.push([r, days]); },
    tagDigest: async () => (t.started ? o.digest ?? "sha256:pushed" : o.held ?? null),
  } as unknown as S3Images;
  const params = { region: "us-east-2", instance_type: "m7i.4xlarge", root_gb: 60, abandon_days: 14, subnets: ["s"], security_group: "sg", instance_profile: "p", ami: "ami", max_parallel_builds: 2, pool_size: 0 };
  const recordsDir = mkdtempSync(join(tmpdir(), "records-"));
  const b = new VmImageBuilder({
    vm, params, recordsDir, secrets: async () => "s3cret", registry: REGISTRY, images, pollMs: 1,
    registryGrant: async () => GRANT,
  });
  return { t, b, caches, launched, terminated, recordsDir };
}

describe("a VM per build (GH-983)", () => {
  it("runs each build on a VM launched for it, and terminates that VM however the build ends", async () => {
    const { t, b, launched, terminated } = setup();
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "built" });
    t.onStart = () => ({ status: "ok", exitCode: 1, builderVersion: "v", startedAt: 1, endedAt: 2 });
    t.started = false;
    t.result = null;
    expect(await b.build({ ...payload(request()), buildId: "bld_2" }, ctx)).toMatchObject({ outcome: "failed" });
    expect(launched).toEqual([{ id: "bld_1", deadlineSeconds: 600 }, { id: "bld_2", deadlineSeconds: 600 }]);
    expect(terminated).toEqual(["i-1", "i-2"]);
  });

  it("terminates the VM of a build refused before it starts", async () => {
    const { t, b, terminated } = setup({ held: "sha256:theirs" });
    expect(await b.build(payload(request()), ctx)).toMatchObject({ reason: "push_failed" });
    expect(terminated).toEqual(["i-1"]);
    expect(t.calls.some((c) => c.includes(START_IN_SLOT))).toBe(false);
  });

  it("goes back to a build's own VM after envd restarts, instead of launching another", async () => {
    const { b, launched, terminated } = setup({ found: true });
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "built" });
    expect(launched).toEqual([]);
    expect(terminated).toEqual(["i-99"]);
  });

  it("leaves the registry of a build it goes back to running, and gives it fresh credentials, even when the tag is pushed (GH-1160)", async () => {
    const { t, b } = setup({ found: true, held: "sha256:pushed" });
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "built" });
    expect(t.calls.some((c) => c[0] === "sh" && c[2]?.includes("--name pixie-registry"))).toBe(false);
    expect(t.calls.some((c) => c[0] === "sh" && c[2]?.includes(`mv ${REGISTRY_CREDS}.new ${REGISTRY_CREDS}`))).toBe(true);
  });

  it("refuses a build as disk_full when the VM's disk is too full, before anything runs", async () => {
    const { t, b, terminated } = setup({ diskPct: 96 });
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "infrastructure", reason: "disk_full", detail: expect.stringMatching(/96% full/) });
    expect(t.calls.some((c) => c.includes(START_IN_SLOT))).toBe(false);
    expect(terminated).toEqual(["i-1"]);
  });

  it("keeps the build's log and record beside envd's, so both read once the VM is gone", async () => {
    const { t, b } = setup();
    t.log = "#1 done\n";
    await b.build(payload(request()), ctx);
    expect(await b.log("bld_1", {})).toMatchObject({ data: "#1 done\n", done: true });
    expect(await b.content("bld_1")).toMatchObject({ logBytes: 8 });
  });
});

describe("the organization's build cache in the registry (GH-983)", () => {
  const CACHE = `type=registry,ref=${REGISTRY}/rbb/x-cache:buildcache`;

  it("imports from and exports to the image's own cache repository beside it, through the builder's registry", async () => {
    const { t, b, caches } = setup();
    const p = payload(request());
    p.builderParams = { keep_hours: 168 };
    expect(await b.build(p, ctx)).toMatchObject({ outcome: "built" });
    const script = t.files.get("/var/lib/pixie-builder/builds/bld_1/run.sh")!;
    expect(script).toContain(`'--cache-from' '${CACHE}'`);
    expect(script).toContain(`'--cache-to' '${CACHE},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true'`);
    // The cache repository sits beside the image's, in the organization's folder, kept the plan's keep_hours in days.
    expect(caches).toEqual([["rbb/x", 7]]);
  });

  it("keeps the cache a day when the plan keeps it under a day, and 7 days when the job names no plan", async () => {
    const a = setup();
    const p = payload(request());
    p.builderParams = { keep_hours: 1 };
    await a.b.build(p, ctx);
    expect(a.caches).toEqual([["rbb/x", 1]]);
    const c = setup();
    await c.b.build(payload(request()), ctx);
    expect(c.caches).toEqual([["rbb/x", 7]]);
  });

  it("still exports but never imports the cache for a no-cache build", async () => {
    const { t, b } = setup();
    await b.build(payload(request({ cache: "no-cache" })), ctx);
    const script = t.files.get("/var/lib/pixie-builder/builds/bld_1/run.sh")!;
    expect(script).not.toContain("--cache-from");
    expect(script).toContain(`'--cache-to' '${CACHE},`);
  });

  it("is left out on a builder still on Docker's classic image store, which can't export a registry cache", async () => {
    const { t, b, caches } = setup({ store: "classic" });
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "built" });
    const script = t.files.get("/var/lib/pixie-builder/builds/bld_1/run.sh")!;
    expect(script).not.toContain("--cache-from");
    expect(script).not.toContain("--cache-to");
    expect(caches).toEqual([]);
  });
});

describe("builds on the builder VM", () => {
  it("are admitted only with the builder's idle timer armed (BLD-12)", async () => {
    const { t, b } = setup();
    t.armed = false;
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "infrastructure", reason: "builder_unavailable", detail: expect.stringMatching(/idle timer isn't armed/) });
    expect(t.calls.some((c) => c.includes(START_IN_SLOT))).toBe(false);
  });

  it("run as pixie-build-<id> in a build slot limited to the build's MemoryMax, with a private runtime directory for secrets (BLD-4)", async () => {
    const { t, b } = setup();
    const ended = await b.build(payload(request()), ctx);
    expect(ended).toMatchObject({ outcome: "built", reason: "built", manifestDigest: "sha256:pushed", ref: `${REGISTRY}/rbb/x@sha256:pushed` });
    const run = t.calls.find((c) => c.includes(START_IN_SLOT))!;
    // START_IN_SLOT's first argument is the slot's memory limit; the rest go to systemd-run.
    expect(run.slice(run.indexOf(START_IN_SLOT) + 1, run.indexOf(START_IN_SLOT) + 3)).toEqual(["sh", "4G"]);
    expect(run).toEqual(expect.arrayContaining(["--unit=pixie-build-bld_1", "--uid=ubuntu", "MemoryMax=4G", "RuntimeDirectory=pixie-build-bld_1", "RuntimeDirectoryMode=0700", "KillMode=mixed", "OOMPolicy=continue"]));
    // The secret waits in the staging directory; buildx reads it from the unit's runtime directory.
    expect(t.files.get("/run/pixie-stage/bld_1/secret-tok")).toBe("s3cret");
    const script = t.files.get("/var/lib/pixie-builder/builds/bld_1/run.sh")!;
    expect(script).toContain("'--secret' 'id=tok,src=/run/pixie-build-bld_1/secret-tok'");
    expect(script).toContain(`--cgroup-parent "$SLICE"`);
    // Loaded with zstd layers, which docker push sends as they are: an environment's VM unpacks them for less CPU than gzip.
    expect(script).toContain(`'--output' 'type=docker,name=${REGISTRY}/rbb/x:t1,compression=zstd,force-compression=true,oci-mediatypes=true'`);
    expect(script).not.toContain("'--load'");
    expect(script).not.toContain("s3cret");
    // The builder's registry runs, from settings written for this build, before the runner starts.
    const creds = t.calls.findIndex((c) => c[0] === "sh" && c[2]?.includes(`mv ${REGISTRY_CREDS}.new ${REGISTRY_CREDS}`));
    const registry = t.calls.findIndex((c) => c[0] === "sh" && c[2]?.includes("--name pixie-registry"));
    expect(creds).toBeGreaterThanOrEqual(0);
    expect(creds).toBeLessThan(registry);
    expect(registry).toBeLessThan(t.calls.findIndex((c) => c.includes(START_IN_SLOT)));
    expect(t.calls.findIndex((c) => c[0] === "touch")).toBeLessThan(t.calls.findIndex((c) => c.includes(START_IN_SLOT)));
    // Staged secrets of a runner that is gone are removed.
    expect(t.calls).toContainEqual(expect.arrayContaining(["sh", "pixie-build-bld_1.service", "/run/pixie-stage/bld_1"]));
  });

  it("fail with a conflict naming the tag and the digest that holds it, before anything runs, when the tag already holds an image (BLD-16)", async () => {
    const { t, b } = setup({ held: "sha256:theirs" });
    const ended = await b.build(payload(request()), ctx);
    expect(ended).toMatchObject({ outcome: "infrastructure", reason: "push_failed" });
    expect(ended.detail).toMatch(/^conflict: tag rbb\/x:t1 already holds sha256:theirs, which envd didn't record as built; .*admin\.imageAdopt/);
    expect(t.calls.some((c) => c.includes(START_IN_SLOT))).toBe(false);
  });

  it("fail with the same conflict when another push took the tag while the build ran (BLD-16)", async () => {
    const { t, b } = setup({ digest: "sha256:theirs" });
    t.onStart = () => ({ status: "push", exitCode: 1, builderVersion: "v", startedAt: 1, endedAt: 2 });
    t.log = "pixie: docker push x\ntag invalid: The image tag 't1' already exists in the 'rbb/x' repository and cannot be overwritten because the repository is immutable.\n";
    const ended = await b.build(payload(request()), ctx);
    expect(ended).toMatchObject({ outcome: "infrastructure", reason: "push_failed" });
    expect(ended.detail).toMatch(/^conflict: tag rbb\/x:t1 already holds sha256:theirs, which envd didn't record as built; .*admin\.imageAdopt/);
  });

  it("end oom_killed when the unit stopped after its slice counted an OOM kill, unless envd asked it to stop (BLD-7)", async () => {
    const stopped = (): RunnerResult => ({ status: "cancelled", exitCode: 130, oomKill: 1, builderVersion: "v", startedAt: 1, endedAt: 2 });
    const a = setup();
    a.t.onStart = stopped;
    a.t.log = "#5 [2/2] RUN head -c 3000m /dev/zero | tail\npixie: cancelled\n";
    expect(await a.b.build(payload(request()), ctx)).toMatchObject({ outcome: "failed", reason: "oom_killed", exitCode: 137 });
    const c = setup();
    c.t.onStart = stopped;
    const abort = new AbortController();
    abort.abort();
    expect(await c.b.build(payload(request()), { ...ctx, signal: abort.signal })).toMatchObject({ outcome: "cancelled", reason: "caller" });
  });

  it("end as an infrastructure failure, never cancelled/caller, when the builder's no-contact stop ends them", async () => {
    // The builder shut down after 30 minutes without contact: systemd stopped the unit, and the runner wrote cancelled.
    const { t, b } = setup();
    t.onStart = () => ({ status: "cancelled", exitCode: 130, oomKill: 0, builderVersion: "v", startedAt: 1, endedAt: 2 });
    t.log = "#5 [2/2] RUN sleep 3000\npixie: cancelled\n";
    expect(await b.build(payload(request()), ctx)).toMatchObject({ outcome: "infrastructure", reason: "host_lost", detail: expect.stringMatching(/stopped without a cancel from envd/) });
  });


  it("are found present from the registry bucket alone: resolving launches no builder", async () => {
    const { t, b, launched } = setup({ held: "sha256:pushed" });
    expect(await b.check([{ output: { push: { repo: "rbb/x", tag: "t1" } }, manifestDigest: "sha256:pushed", requestHash: "h" }])).toEqual([{ present: true }]);
    expect(await b.check([{ output: { push: { repo: "rbb/x", tag: "t1" } }, manifestDigest: "sha256:other", requestHash: "h" }])).toEqual([{ present: false }]);
    expect(launched).toEqual([]);
    expect(t.calls).toEqual([]);
  });
});

describe("waiting on a build (BLD-12)", () => {
  it("touches last-contact at most once a minute", async () => {
    const t = new FakeBuilder();
    const h = new VmBuilderHost(t as never, { tagDigest: async () => null } as unknown as S3Images);
    await h.waiting();
    await h.waiting();
    expect(t.calls).toEqual([["touch", "/var/lib/pixie-builder/last-contact"]]);
  });

  it("gives the builder's registry fresh credentials every 20 minutes for as long as a build runs, since a build may outlast them (GH-1160)", async () => {
    const { t, b } = setup();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      t.onStart = () => null;
      const writes = () => t.calls.filter((c) => c[0] === "sh" && c[2]?.includes(`mv ${REGISTRY_CREDS}.new ${REGISTRY_CREDS}`)).length;
      const polls = () => t.calls.filter((c) => c[1] === "is-active" && !c.includes("--quiet")).length;
      const ended = b.build(payload(request()), ctx);
      await until(() => t.started && polls() > 0);
      // Written once before the registry started; polling within REFRESH_MS writes nothing more.
      expect(writes()).toBe(1);
      const seen = polls();
      await until(() => polls() > seen + 3);
      expect(writes()).toBe(1);
      now += REFRESH_MS;
      await until(() => writes() === 2);
      now += REFRESH_MS;
      await until(() => writes() === 3);
      t.result = { status: "ok", exitCode: 0, manifestDigest: "sha256:pushed", configDigest: "sha256:cfg", builderVersion: "v", startedAt: 1, endedAt: 2 };
      expect(await ended).toMatchObject({ outcome: "built" });
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps touching last-contact each minute for as long as a build runs", async () => {
    const { t, b } = setup();
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      t.onStart = () => null;
      const contacts = () => t.calls.filter((c) => c[0] === "touch" && c.at(-1) === "/var/lib/pixie-builder/last-contact").length;
      const polls = () => t.calls.filter((c) => c[1] === "is-active" && !c.includes("--quiet")).length;
      const ended = b.build(payload(request()), ctx);
      await until(() => t.started && polls() > 0);
      // Queuing the build counted as contact; within the minute, polling touches nothing more.
      const first = contacts();
      const seen = polls();
      await until(() => polls() > seen + 3);
      expect(contacts()).toBe(first);
      now += 61_000;
      await until(() => contacts() === first + 1);
      now += 61_000;
      await until(() => contacts() === first + 2);
      t.result = { status: "ok", exitCode: 0, manifestDigest: "sha256:pushed", configDigest: "sha256:cfg", builderVersion: "v", startedAt: 1, endedAt: 2 };
      expect(await ended).toMatchObject({ outcome: "built" });
    } finally {
      clock.mockRestore();
    }
  });
});
