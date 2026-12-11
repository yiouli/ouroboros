/**
 * The image API on the local builder against real Docker (design §15 increment 9). Runs only with
 * PIXIE_ENV_E2E_DOCKER=1. envd runs as its own process (dist/bin/envd.js), so a check can kill it
 * mid-build; every image is a few MB on alpine or distroless, and the registry and the build-time
 * service run with small memory limits.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BuildRecord, BuildRequest, InlineFile } from "../../src/protocol/images.js";
import { EnvdClient, IpcError, type Params } from "../../src/protocol/ipc.js";

const RUN = process.env.PIXIE_ENV_E2E_DOCKER === "1";
const PKG = fileURLToPath(new URL("../..", import.meta.url));
const SERVICE_FIXTURE = join(PKG, "test/fixtures/build-service");
const MIN = 60_000;
const RUN_ID = randomBytes(4).toString("hex");
const SECRET = `pixie-e2e-secret-${randomBytes(8).toString("hex")}`;

const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8" });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const inline = (path: string, content: string): InlineFile => ({ path, mode: "100644", sha256: sha(content), content: Buffer.from(content).toString("base64") });
const dockerfile = (content: string, extra: InlineFile[] = []): BuildRequest["context"] => ({ files: [inline("Dockerfile", content), ...extra] });
const until = async <T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms: number, every = 500): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms`);
    await new Promise((r) => setTimeout(r, every));
  }
};

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe.skipIf(!RUN)("image API on the local builder (PIXIE_ENV_E2E_DOCKER=1)", () => {
  let state: string;
  let repo: string;
  let envd: ChildProcess | null = null;
  let tool: EnvdClient;
  let admin: EnvdClient;
  let toolToken: string;
  let registryPort: number;
  const registryName = `pixie-e2e-registry-${RUN_ID}`;
  const refs: string[] = [];
  const ref = (name: string) => {
    const r = `rbb/e2e-${RUN_ID}-${name}:1`;
    refs.push(r);
    return r;
  };

  const startEnvd = async () => {
    const log = openSync(join(state, "envd.out"), "a");
    envd = spawn(process.execPath, [join(PKG, "dist/bin/envd.js")], { env: { ...process.env, PIXIE_ENV_HOME: state }, stdio: ["ignore", log, log] });
    await until(() => existsSync(join(state, "envd.sock")) && existsSync(join(state, "cli.token")), 30_000);
    admin = await until(() => EnvdClient.connect(join(state, "envd.sock"), readFileSync(join(state, "cli.token"), "utf8").trim(), "cli").catch(() => null), 15_000);
    if (toolToken) tool = await EnvdClient.connect(join(state, "envd.sock"), toolToken, "cli");
  };
  const killEnvd = async () => {
    const p = envd!;
    p.kill("SIGKILL");
    await new Promise((r) => p.once("exit", r));
    envd = null;
  };
  const build = (r: Partial<BuildRequest> & Pick<BuildRequest, "output" | "context">, wait = 0) =>
    tool.call("image.build", { project: "e2e", dockerfile: { path: "Dockerfile" }, network: "none", deadlineSeconds: 300, ...r, waitSeconds: wait } as Params["image.build"]);
  const wait = (buildId: string, s = 300) => tool.call("image.wait", { buildId, timeoutSeconds: s });
  const status = (buildId: string) => tool.call("image.status", { buildId });

  beforeAll(async () => {
    execFileSync("pnpm", ["--filter", "@pixie/envd...", "build"], { cwd: PKG, stdio: "ignore" });
    state = mkdtempSync(join(tmpdir(), "pixie-img-e2e-"));
    repo = realpathSync(mkdtempSync(join(tmpdir(), "pixie-img-repo-")));
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "Dockerfile"), "FROM alpine:3.20\nCOPY . /app\nRUN cat /app/version.txt\n");
    writeFileSync(join(repo, "version.txt"), "committed\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.email=e@x", "-c", "user.name=e", "commit", "-qm", "files"], { cwd: repo });
    registryPort = await freePort();
    expect(docker("run", "--memory", "128m", "-d", "--name", registryName, "-p", `127.0.0.1:${registryPort}:5000`, "registry:2").status).toBe(0);
    // Builds pull their base images into BuildKit, not always into Docker's own store, and some checks tag them.
    expect(docker("pull", "-q", "alpine:3.20").status).toBe(0);
    expect(docker("build", "-q", "-t", "rbb/e2e-svc:1", SERVICE_FIXTURE).status).toBe(0);
    // A second service image with its own digest.
    expect(docker("build", "-q", "--label", `pixie.e2e.version=2-${RUN_ID}`, "-t", "rbb/e2e-svc:2", SERVICE_FIXTURE).status).toBe(0);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pixie-e2e-deploy", "-f", join(state, "deploy_key")]);
    writeFileSync(join(state, "config.yaml"), [
      `gateway: { port: ${await freePort()} }`, `machine_id: img-e2e-${RUN_ID}`,
      `registries: { ecr: { registry: "localhost:${registryPort}", prefixes: [rbb/] } }`,
      "limits: { max_parallel_builds: 3, local: { min_free_mem_gb: 0 } }",
      "projects:", "  e2e:", `    repo: ${repo}`, `    secrets: { NPM_TOKEN: "env:PIXIE_E2E_BUILD_SECRET", UNSET_TOKEN: "env:PIXIE_E2E_UNSET_SECRET" }`, `    build_ssh_key: "file:${join(state, "deploy_key")}"`, "",
    ].join("\n"));
    process.env.PIXIE_E2E_BUILD_SECRET = SECRET;
    delete process.env.PIXIE_E2E_UNSET_SECRET;
    await startEnvd();
    const minted = await admin.call("admin.tokenMint", { scope: {
      principal: "tool:rbb", envs: "own", images: { prefixes: ["rbb/"], secrets: ["NPM_TOKEN", "UNSET_TOKEN", "NOT_IN_PROFILE", "build_ssh_key", "SOMEONE_ELSES"] },
      verbs: ["image.resolve", "image.build", "image.wait", "image.status", "image.logs", "image.cancel", "image.list", "builder.status"],
    }, ttlHours: 4 });
    toolToken = minted.token;
    tool = await EnvdClient.connect(join(state, "envd.sock"), toolToken, "cli");
  }, 10 * MIN);

  afterAll(async () => {
    tool?.close();
    admin?.close();
    envd?.kill("SIGTERM");
    docker("rm", "-f", registryName);
    for (const c of docker("ps", "-aq", "--filter", "label=pixie.service").stdout.split("\n").filter(Boolean)) {
      if (docker("inspect", "-f", '{{index .Config.Labels "pixie.service"}}', c).stdout.startsWith("e2e/")) docker("rm", "-f", c);
    }
    for (const r of [...refs, "rbb/e2e-svc:1", "rbb/e2e-svc:2"]) docker("rmi", "-f", r);
    delete process.env.PIXIE_E2E_BUILD_SECRET;
  }, 5 * MIN);

  it("joins a request with the same key and hash, refuses one with another hash, and streams progress (IMG-6, IMG-20)", async () => {
    const r = { output: { load: { ref: ref("join") } }, context: dockerfile(`FROM alpine:3.20\nRUN sleep 8 && echo joined-build ${RUN_ID}\n`) };
    const a = await build(r);
    const b = await build({ ...r, deadlineSeconds: 200 });
    expect([b.buildId, b.joined, a.joined]).toEqual([a.buildId, true, false]);
    await expect(build({ ...r, context: dockerfile("FROM alpine:3.20\nRUN echo other\n") })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/is building another request/) });
    const frames: string[] = [];
    const done = await tool.call("image.wait", { buildId: a.buildId, timeoutSeconds: 300 }, (p) => frames.push(p.message));
    expect(done).toMatchObject({ state: "done", outcome: "built", reason: "built", manifestDigest: expect.stringMatching(/^sha256:/) });
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((f) => /joined-build|RUN sleep|#\d/.test(f))).toBe(true);
    // The loaded image carries the request's hash as its label.
    // The label is the request hash: the sha256 of the canonical JSON of the request's deciding fields.
    // Written out by hand from design §5.7: the deciding fields, keys sorted, no whitespace, inline files by hash.
    const f = r.context.files![0]!;
    const canonical = `{"args":{},"cache":"use","context":{"files":[{"mode":"${f.mode}","path":"${f.path}","sha256":"${f.sha256}"}]},"dockerfile":{"context":"","path":"Dockerfile"},`
      + `"namedContexts":{},"network":"none","output":{"load":{"ref":"${ref("join")}"}},"requires":[],"services":[],"target":null}`;
    expect(docker("image", "inspect", "-f", '{{.Id}} {{index .Config.Labels "pixie.request-hash"}}', ref("join")).stdout.trim()).toBe(`${done.manifestDigest} ${sha(canonical)}`);
    // A loaded ref is present while it carries this request's hash, and absent once something else holds the ref.
    const [repo, tag] = ref("join").split(":") as [string, string];
    expect(await tool.call("image.resolve", { project: "e2e", images: [{ repo, tag }] })).toEqual({ images: [{ repo, tag, state: "present", ref: ref("join"), manifestDigest: done.manifestDigest, configDigest: done.configDigest }] });
    const page1 = await tool.call("image.logs", { buildId: a.buildId, maxBytes: 64 });
    const page2 = await tool.call("image.logs", { buildId: a.buildId, fromByte: page1.nextByte, maxBytes: 1 << 20 });
    expect([page1.data.length, page2.done]).toEqual([64, true]);
    expect(page1.data + page2.data).toContain("joined-build");
    const gz = await tool.call("image.logs", { buildId: a.buildId, gzip: true });
    expect(execFileSync("gzip", ["-dc"], { input: Buffer.from(gz.data, "base64") }).toString()).toBe(page1.data + page2.data);
    expect(docker("tag", "alpine:3.20", ref("join")).status).toBe(0);
    expect(await tool.call("image.resolve", { project: "e2e", images: [{ repo, tag }] })).toMatchObject({ images: [{ state: "absent" }] });
  }, 10 * MIN);

  it("never reuses a failed build: the next request with its key and hash starts a new one, which runs again (IMG-6)", async () => {
    const r = { output: { load: { ref: ref("fails") } }, context: dockerfile(`FROM alpine:3.20\nRUN echo try-${RUN_ID} && exit 3\n`) };
    const first = await wait((await build(r)).buildId);
    expect([first.outcome, first.reason, first.exitCode]).toEqual(["failed", "step_failed", 3]);
    const again = await build(r);
    expect([again.buildId === first.buildId, again.joined]).toEqual([false, false]);
    const second = await wait(again.buildId);
    expect([second.outcome, second.reason]).toEqual(["failed", "step_failed"]);
    expect((await tool.call("image.logs", { buildId: again.buildId })).data).toContain(`try-${RUN_ID}`);
  }, 5 * MIN);

  it("cancels a running build within 30 s, and no image is left at its ref (IMG-10)", async () => {
    const r = ref("cancel");
    const b = await build({ output: { load: { ref: r } }, context: dockerfile(`FROM alpine:3.20\nRUN echo started ${RUN_ID} && sleep 300\n`) });
    await until(async () => (await tool.call("image.logs", { buildId: b.buildId })).data.includes("started"), 2 * MIN);
    // The runner leads a session of its own (setsid), so it outlives envd.
    const pid = readFileSync(join(state, "builder/local/builds", b.buildId, "pid"), "utf8").trim();
    expect(readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[5]).toBe(pid);
    expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).toContain(join(state, "builder/local/builds", b.buildId, "run.sh"));
    const t0 = Date.now();
    await tool.call("image.cancel", { buildId: b.buildId });
    const done = await until(async () => { const s = await status(b.buildId); return s.state === "done" ? s : null; }, 30_000);
    expect(Date.now() - t0).toBeLessThanOrEqual(30_000);
    expect([done.outcome, done.reason]).toEqual(["cancelled", "caller"]);
    expect(docker("image", "inspect", r).status).not.toBe(0);
  }, 5 * MIN);

  it("ends a build past deadlineSeconds as failed/deadline (IMG-11)", async () => {
    const b = await build({ output: { load: { ref: ref("deadline") } }, context: dockerfile(`FROM alpine:3.20\nRUN sleep 300 # ${RUN_ID}\n`), deadlineSeconds: 8 });
    const done = await wait(b.buildId, 120);
    expect([done.outcome, done.reason]).toEqual(["failed", "deadline"]);
    expect(done.endedAt! - done.startedAt!).toBeLessThan(60_000);
  }, 5 * MIN);

  it("with envd killed mid-build, the builds go on; the restarted envd reattaches to one still running and reads the result of one that ended, starting nothing twice (IMG-12)", async () => {
    const running = ref("survive-running");
    const ended = ref("survive-ended");
    const a = await build({ output: { load: { ref: running } }, context: dockerfile(`FROM alpine:3.20\nRUN echo survive-start ${RUN_ID} && sleep 120 && echo survive-end\n`) });
    const b = await build({ output: { load: { ref: ended } }, context: dockerfile(`FROM alpine:3.20\nRUN echo quick-start ${RUN_ID} && sleep 3 && echo quick-end\n`) });
    for (const x of [a, b]) await until(async () => (await tool.call("image.logs", { buildId: x.buildId })).data.includes("start"), 2 * MIN);
    const killedAt = Date.now();
    await killEnvd();
    // The quick build ends while envd is away and leaves its image; the long one is still running when envd is back.
    await until(() => docker("image", "inspect", ended).status === 0, 2 * MIN, 1_000);
    expect(docker("image", "inspect", running).status).not.toBe(0);
    await startEnvd();
    // The long build's job comes back once its lease expires; it must reattach, never start a second runner.
    await until(async () => (await status(a.buildId)).attempt === 2, 4 * MIN, 1_000);
    await new Promise((r) => setTimeout(r, 3_000));
    const runners = spawnSync("pgrep", ["-fc", join(state, "builder/local/builds", a.buildId, "run.sh")], { encoding: "utf8" }).stdout.trim();
    expect([runners, (await status(a.buildId)).state]).toEqual(["1", "running"]);
    const [da, db] = await Promise.all([wait(a.buildId, 300), wait(b.buildId, 300)]);
    expect(da).toMatchObject({ state: "done", outcome: "built", manifestDigest: docker("image", "inspect", "-f", "{{.Id}}", running).stdout.trim(), attempt: 2 });
    expect(db).toMatchObject({ state: "done", outcome: "built", manifestDigest: docker("image", "inspect", "-f", "{{.Id}}", ended).stdout.trim(), attempt: 2 });
    // Both are the runs that started before envd died: a second start would begin after it.
    expect([da.startedAt! < killedAt, db.startedAt! < killedAt]).toEqual([true, true]);
    for (const x of [a, b]) expect((await tool.call("image.logs", { buildId: x.buildId })).data.match(/pixie: docker buildx build/g)).toHaveLength(1);
  }, 10 * MIN);

  it("gives two concurrent builds their own service tokens, inputs and reports (IMG-13, IMG-18)", async () => {
    const service = (c: string) => ({ name: "proxy", image: "rbb/e2e-svc:1", port: 8080, alias: "pkgproxy", ready: { http: "/healthz" }, inputs: { case: c }, report: "report" });
    const df = (n: string) => dockerfile(`FROM alpine:3.20\nARG SVC\nRUN wget -q -O - "$SVC/pkg-${n}" && wget -q -O - "$SVC/pkg-${n}-again"\n`);
    const [a, b] = await Promise.all(["a", "b"].map((n) => build({ output: { load: { ref: ref(`svc-${n}`) } }, context: df(n), network: "egress", services: [service(`case-${n}`)], args: { SVC: "{{services.proxy.url}}" } })));
    const [da, db] = await Promise.all([wait(a!.buildId), wait(b!.buildId)]);
    expect([da.outcome, db.outcome]).toEqual(["built", "built"]);
    const lines = (rec: BuildRecord) => rec.services!.proxy!.report!.trim().split("\n").map((l) => l.split(" "));
    const [la, lb] = [lines(da), lines(db)];
    expect(la.map(([c, , p]) => [c, p])).toEqual([["case-a", "/pkg-a"], ["case-a", "/pkg-a-again"]]);
    expect(lb.map(([c, , p]) => [c, p])).toEqual([["case-b", "/pkg-b"], ["case-b", "/pkg-b-again"]]);
    // Each build had one 128-bit token of its own.
    const [ta, tb] = [la[0]![1]!, lb[0]![1]!];
    expect([ta, tb].every((t) => /^[0-9a-f]{32}$/.test(t))).toBe(true);
    expect([la[1]![1], lb[1]![1], ta === tb]).toEqual([ta, tb, false]);
    const ctr = docker("ps", "-q", "--filter", "label=pixie.service=e2e/proxy").stdout.trim().split("\n");
    expect(ctr).toHaveLength(1);
    const insp = JSON.parse(docker("inspect", ctr[0]!).stdout)[0];
    expect([insp.HostConfig.RestartPolicy.Name, insp.Mounts.map((m: { Destination: string }) => m.Destination)]).toEqual(["unless-stopped", ["/data"]]);
    // A token that ended, or never existed, gets 403.
    const port = docker("port", ctr[0]!, "8080/tcp").stdout.trim().split(":").pop();
    const gw = docker("network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}").stdout.trim();
    expect(execFileSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", `http://${gw}:${port}/t/${"0".repeat(32)}/pkg`]).toString()).toBe("403");
    // A token that ended gets 403 too.
    expect(execFileSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", `http://${gw}:${port}/t/${ta}/pkg`]).toString()).toBe("403");
    // A new image replaces the container, but only once no build uses the old one.
    const svcImages = () => docker("ps", "-a", "--filter", "label=pixie.service=e2e/proxy", "--format", '{{.Label "pixie.service-image"}}').stdout.trim().split("\n").sort();
    expect(docker("image", "inspect", "-f", "{{.Id}}", "rbb/e2e-svc:2").stdout).not.toBe(docker("image", "inspect", "-f", "{{.Id}}", "rbb/e2e-svc:1").stdout);
    const slow = await build({ output: { load: { ref: ref("svc-slow") } }, network: "egress", services: [service("case-slow")], args: { SVC: "{{services.proxy.url}}" },
      context: dockerfile(`FROM alpine:3.20\nARG SVC\nRUN wget -q -O - "$SVC/pkg-slow" && sleep 20 # ${RUN_ID}\n`) });
    await until(async () => (await tool.call("image.logs", { buildId: slow.buildId })).data.includes("RUN wget"), 2 * MIN);
    const c = await wait((await build({ output: { load: { ref: ref("svc-c") } }, context: df("c"), network: "egress", services: [{ ...service("case-c"), image: "rbb/e2e-svc:2" }], args: { SVC: "{{services.proxy.url}}" } })).buildId);
    expect(c.outcome).toBe("built");
    expect([(await status(slow.buildId)).state, svcImages()]).toEqual(["running", ["rbb/e2e-svc:1", "rbb/e2e-svc:2"]]);
    expect((await wait(slow.buildId)).outcome).toBe("built");
    expect(svcImages()).toEqual(["rbb/e2e-svc:2"]);
  }, 10 * MIN);

  it("admits no build whose service fails its ready check: it ends as infrastructure/service_unavailable (IMG-18)", async () => {
    const b = await build({ output: { load: { ref: ref("svc-down") } }, network: "egress", context: dockerfile(`FROM alpine:3.20\nRUN echo never-${RUN_ID}\n`),
      services: [{ name: "down", image: "rbb/e2e-svc:1", port: 8080, alias: "down", ready: { http: "/not-ready" } }] });
    const done = await wait(b.buildId, 300);
    expect([done.outcome, done.reason, done.detail]).toEqual(["infrastructure", "service_unavailable", expect.stringMatching(/down failed its ready check \/not-ready: HTTP 404/)]);
    expect((await tool.call("image.logs", { buildId: b.buildId })).data).not.toContain("docker buildx build");
  }, 5 * MIN);

  it("reads files back from a distroless image without running it (IMG-14)", async () => {
    const b = await build({ output: { load: { ref: ref("distroless") } }, network: "egress",
      context: dockerfile("FROM gcr.io/distroless/static-debian12\nCOPY marker /app/marker\n", [inline("marker", "from-the-build\n")]),
      readFiles: [{ path: "/app/marker" }, { path: "/etc/os-release", maxBytes: 64 }, { path: "/no/such/file" }] });
    const done = await wait(b.buildId);
    expect(done.outcome).toBe("built");
    expect(done.files!["/app/marker"]).toBe("from-the-build\n");
    expect(done.files!["/etc/os-release"]).toMatch(/Debian/);
    expect(done.files!["/etc/os-release"]!.length).toBeLessThanOrEqual(64);
    expect(done.files!["/no/such/file"]).toBeNull();
    // Nothing from the image ran: docker created a container to copy from, and never started one.
    const events = (since: number) => docker("events", "--since", String(Math.floor(since / 1000)), "--until", String(Math.ceil(Date.now() / 1000) + 1),
      "--filter", "type=container", "--filter", `image=${ref("distroless")}`, "--format", "{{.Action}}").stdout.split("\n").filter(Boolean);
    expect(events(done.queuedAt)).toContain("create");
    expect(events(done.queuedAt).filter((a) => a === "start")).toEqual([]);
    // Read-back files are cached by configDigest: resolving them again touches no container.
    const [repo, tag] = ref("distroless").split(":") as [string, string];
    const t1 = Date.now();
    await new Promise((r) => setTimeout(r, 1_100));
    expect(await tool.call("image.resolve", { project: "e2e", images: [{ repo, tag }], readFiles: [{ path: "/app/marker" }] })).toMatchObject({ images: [{ state: "present", configDigest: done.configDigest, files: { "/app/marker": "from-the-build\n" } }] });
    expect(events(t1)).toEqual([]);
  }, 10 * MIN);

  it("leaves no image for a discard build (IMG-7)", async () => {
    const labelled = () => docker("images", "-aq", "--no-trunc", "--filter", "label=pixie.request-hash").stdout.split("\n").filter(Boolean).sort();
    const before = labelled();
    const r = { key: `control-${RUN_ID}`, output: { discard: true as const }, context: dockerfile(`FROM alpine:3.20\nRUN echo discard-${RUN_ID} && sleep 4\n`) };
    const b = await build(r);
    // The caller's key names the build: a second request with it joins.
    const j = await build(r);
    expect([b.key, j.key, j.buildId, j.joined]).toEqual([`control-${RUN_ID}`, `control-${RUN_ID}`, b.buildId, true]);
    const done = await wait(b.buildId);
    expect([done.key, done.outcome, done.ref, done.manifestDigest]).toEqual([`control-${RUN_ID}`, "built", undefined, undefined]);
    expect(labelled()).toEqual(before);
    expect(readFileSync(join(state, "builder/local/builds", b.buildId, "log"), "utf8")).toContain(`discard-${RUN_ID}`);
  }, 5 * MIN);

  it("leaves no trace of a build secret in docker history, and removes it when the build ends (IMG-15)", async () => {
    const r = ref("secret");
    const b = await build({ output: { load: { ref: r } }, secrets: [{ id: "npm", ref: "NPM_TOKEN" }],
      context: dockerfile(`FROM alpine:3.20\nRUN --mount=type=secret,id=npm test "$(cat /run/secrets/npm)" != '' && echo secret-ok && sleep 4 # ${RUN_ID}\n`) });
    // While it runs, the secret sits in a private directory only this user can read.
    const runSh = join(state, "builder/local/builds", b.buildId, "run.sh");
    await until(() => existsSync(runSh), 60_000, 200);
    const secretsDir = /src=(\/[^,'"\s]+)\/secret-npm/.exec(readFileSync(runSh, "utf8"))![1]!;
    expect([statSync(secretsDir).mode & 0o777, statSync(join(secretsDir, "secret-npm")).mode & 0o777, statSync(secretsDir).uid]).toEqual([0o700, 0o600, process.getuid!()]);
    const done = await wait(b.buildId);
    expect(done.outcome).toBe("built");
    expect(docker("history", "--no-trunc", r).stdout).not.toContain(SECRET);
    expect(docker("image", "inspect", r).stdout).not.toContain(SECRET);
    expect(readFileSync(join(state, "builder/local/builds", b.buildId, "log"), "utf8")).toContain("secret-ok");
    expect(readFileSync(join(state, "builder/local/builds", b.buildId, "run.sh"), "utf8")).not.toContain(SECRET);
    const dir = /src=(\/[^,'"\s]+)\/secret-npm/.exec(readFileSync(join(state, "builder/local/builds", b.buildId, "run.sh"), "utf8"))![1]!;
    expect(existsSync(dir)).toBe(false);
  }, 5 * MIN);

  it("removes the secrets it wrote when a build ends before its runner starts (IMG-15)", async () => {
    const secretDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("pixie-build-secrets-"));
    const before = secretDirs();
    // The profile names UNSET_TOKEN, but its variable has no value: the build ends after NPM_TOKEN resolved.
    const unset = await build({ output: { load: { ref: ref("unset") } }, secrets: [{ id: "npm", ref: "NPM_TOKEN" }, { id: "unset", ref: "UNSET_TOKEN" }],
      context: dockerfile(`FROM alpine:3.20\nRUN --mount=type=secret,id=npm true # unset-${RUN_ID}\n`) });
    expect(await wait(unset.buildId)).toMatchObject({ state: "done", outcome: "infrastructure", detail: expect.stringMatching(/secret UNSET_TOKEN has no value in the operator profile/) });
    const unlisted = await build({ output: { load: { ref: ref("unlisted") } }, secrets: [{ id: "npm", ref: "NPM_TOKEN" }], args: { PROXY: "{{services.nope.url}}" },
      context: dockerfile(`FROM alpine:3.20\nRUN --mount=type=secret,id=npm true # unlisted-${RUN_ID}\n`) });
    expect(await wait(unlisted.buildId)).toMatchObject({ state: "done", outcome: "infrastructure", reason: "service_unavailable" });
    expect(secretDirs().filter((n) => !before.includes(n))).toEqual([]);
    for (const b of [unset, unlisted]) expect(existsSync(join(state, "builder/local/builds", b.buildId, "run.sh"))).toBe(false);
  }, 5 * MIN);

  it("stops a build whose runner is killed outright, and removes its secrets (IMG-15)", async () => {
    const r = ref("killed");
    const b = await build({ output: { load: { ref: r } }, secrets: [{ id: "npm", ref: "NPM_TOKEN" }],
      context: dockerfile(`FROM alpine:3.20\nRUN --mount=type=secret,id=npm sleep 8 && echo killed-${RUN_ID} > /done\n`) });
    const dir = join(state, "builder/local/builds", b.buildId);
    await until(() => existsSync(join(dir, "log")) && / 2\/2\] RUN /.test(readFileSync(join(dir, "log"), "utf8")), 120_000, 200);
    const secretsDir = readFileSync(join(dir, "secrets-dir"), "utf8");
    expect(existsSync(join(secretsDir, "secret-npm"))).toBe(true);
    // Like an OOM kill of the runner: its trap never runs.
    process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), "SIGKILL");
    expect(await wait(b.buildId)).toMatchObject({ state: "done", outcome: "infrastructure", reason: "host_lost" });
    expect(existsSync(secretsDir)).toBe(false);
    // Past the time the build needed, buildx loaded nothing.
    await new Promise((res) => setTimeout(res, 12_000));
    expect(docker("image", "inspect", r).status).not.toBe(0);
  }, 5 * MIN);

  it("serves a build's ssh mount only from the operator's deploy key, and refuses a key the profile doesn't hold (IMG-15)", async () => {
    const pub = readFileSync(join(state, "deploy_key.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
    const b = await build({ output: { load: { ref: ref("ssh") } }, network: "egress", ssh: [{ id: "default", keyRef: "build_ssh_key" }], readFiles: [{ path: "/keys" }],
      context: dockerfile(`FROM alpine:3.20\nRUN apk add -q --no-cache openssh-client\nRUN --mount=type=ssh ssh-add -L > /keys && sleep 4 # ${RUN_ID}\n`) });
    // The key sits in the build's private directory while it runs, and is gone when it ends.
    const runSh = join(state, "builder/local/builds", b.buildId, "run.sh");
    await until(() => existsSync(runSh), 60_000, 200);
    const keyFile = /'(\/[^']+\/key-default)'/.exec(readFileSync(runSh, "utf8"))![1]!;
    const keyDir = keyFile.slice(0, keyFile.lastIndexOf("/"));
    expect([statSync(keyDir).mode & 0o777, statSync(keyFile).mode & 0o777, statSync(keyDir).uid]).toEqual([0o700, 0o600, process.getuid!()]);
    const done = await wait(b.buildId);
    expect(existsSync(keyDir)).toBe(false);
    expect(done.outcome).toBe("built");
    expect(done.files!["/keys"]!.trim()).toBe(`${pub} pixie-e2e-deploy`);
    expect(readFileSync(join(state, "builder/local/builds", b.buildId, "run.sh"), "utf8")).not.toContain("PRIVATE KEY");
    await expect(build({ output: { load: { ref: ref("ssh2") } }, context: dockerfile("FROM alpine:3.20\n"), ssh: [{ id: "default", keyRef: "SOMEONE_ELSES" }] }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/deploy key SOMEONE_ELSES isn't held by the operator profile/) });
  }, 10 * MIN);

  it("builds a git context of a dirty worktree, pushes it, and resolves the tag as present at its digest (IMG-16, IMG-19, IMG-22)", async () => {
    writeFileSync(join(repo, "version.txt"), `dirty-${RUN_ID}\n`);
    const idx = join(mkdtempSync(join(tmpdir(), "idx-")), "index");
    writeFileSync(idx, readFileSync(join(repo, ".git/index")));
    execFileSync("git", ["add", "-A"], { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: idx } });
    const tree = execFileSync("git", ["write-tree"], { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: idx } }).toString().trim();
    const tag = `t-${RUN_ID}`;
    const b = await build({ output: { push: { repo: "rbb/e2e-pushed", tag } }, context: { git: { tree, localRepo: repo } }, readFiles: [{ path: "/app/version.txt" }] });
    refs.push(`localhost:${registryPort}/rbb/e2e-pushed:${tag}`);
    const done = await wait(b.buildId);
    expect(done).toMatchObject({ outcome: "built", ref: expect.stringMatching(new RegExp(`^localhost:${registryPort}/rbb/e2e-pushed@sha256:`)), files: { "/app/version.txt": `dirty-${RUN_ID}\n` } });
    const inRegistry = JSON.parse(docker("buildx", "imagetools", "inspect", `localhost:${registryPort}/rbb/e2e-pushed:${tag}`, "--format", "{{json .Manifest}}").stdout).digest;
    expect(inRegistry).toBe(done.manifestDigest);
    expect(await tool.call("image.resolve", { project: "e2e", images: [{ repo: "rbb/e2e-pushed", tag }, { repo: "rbb/e2e-pushed", tag: "never" }] })).toEqual({ images: [
      { repo: "rbb/e2e-pushed", tag, state: "present", ref: done.ref, manifestDigest: done.manifestDigest, configDigest: done.configDigest },
      { repo: "rbb/e2e-pushed", tag: "never", state: "absent" },
    ] });
    // A tag pushed by someone else isn't trusted.
    expect(docker("tag", "alpine:3.20", `localhost:${registryPort}/rbb/e2e-foreign:x`).status).toBe(0);
    expect(docker("push", "-q", `localhost:${registryPort}/rbb/e2e-foreign:x`).status).toBe(0);
    refs.push(`localhost:${registryPort}/rbb/e2e-foreign:x`);
    expect(await tool.call("image.resolve", { project: "e2e", images: [{ repo: "rbb/e2e-foreign", tag: "x" }] })).toMatchObject({ images: [{ state: "absent" }] });
  }, 10 * MIN);

  it("ends a push the registry never answers as infrastructure/push_failed (IMG-8)", async () => {
    expect(docker("stop", registryName).status).toBe(0);
    try {
      const b = await build({ output: { push: { repo: "rbb/e2e-unpushed", tag: `t-${RUN_ID}` } }, context: dockerfile(`FROM alpine:3.20\nRUN echo push-${RUN_ID}\n`) });
      // buildx tags the image locally before the push fails.
      refs.push(`localhost:${registryPort}/rbb/e2e-unpushed:t-${RUN_ID}`);
      const done = await wait(b.buildId);
      expect([done.outcome, done.reason, done.detail]).toEqual(["infrastructure", "push_failed", expect.stringMatching(/connection refused/)]);
    } finally {
      expect(docker("start", registryName).status).toBe(0);
    }
  }, 5 * MIN);

  it("refuses host networking and an unknown secret before any build starts (IMG-23, IMG-15)", async () => {
    await expect(build({ output: { load: { ref: ref("host") } }, context: dockerfile("FROM alpine:3.20\n"), network: "host" as never })).rejects.toBeInstanceOf(IpcError);
    await expect(build({ output: { load: { ref: ref("nosecret") } }, context: dockerfile("FROM alpine:3.20\n"), secrets: [{ id: "x", ref: "NOT_IN_PROFILE" }] }))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/NOT_IN_PROFILE/) });
  });
});
