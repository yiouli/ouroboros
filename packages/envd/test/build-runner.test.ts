/**
 * The build runner (design §5.7 The runner), with a stand-in `docker` on PATH so its control flow is
 * deterministic: result.json on success and failure, the deadline, a cancel that interrupts buildx,
 * read-back, and a runner that keeps going after the process that started it is gone.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installFakeDocker } from "./fake-docker.js";
import { cancelRunner, readBack, readResult, runnerPid, runnerScript, shq, startRunner, type RunPlan } from "../src/agent/build/runner.js";

let restore: () => void;

const plan = (dir: string, o: Partial<RunPlan> = {}): RunPlan => ({
  dir, deadlineSeconds: 60, requires: [], buildArgs: ["--progress=plain", "-t", "rbb/x:1", "--load", join(dir, "context")],
  imageRef: "rbb/x:1", readFiles: [], secretsDir: null, ssh: [], ...o,
});
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "runner-"));
  mkdirSync(join(d, "context"));
  return d;
};
const until = async (fn: () => Promise<unknown> | unknown, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

beforeAll(() => {
  restore = installFakeDocker();
});
afterAll(() => restore());

describe("runnerScript", () => {
  it("quotes every value, so a hostile arg is passed, never run", () => {
    const s = runnerScript(plan("/b/1", { buildArgs: ["--build-arg", "X=$(touch /tmp/pwned)'; rm -rf /", "/b/1/context"] }));
    expect(s).toContain(shq("X=$(touch /tmp/pwned)'; rm -rf /"));
    expect(shq("a'b")).toBe(`'a'\\''b'`);
  });
});

describe("the runner", () => {
  it("writes result.json with the digests on success, and reads files back from the image", async () => {
    process.env.FAKE_SLEEP = "0";
    process.env.FAKE_EXIT = "0";
    const dir = fresh();
    await startRunner(plan(dir, { readFiles: [{ path: "/etc/os-release" }, { path: "/nope" }] }));
    const r = await until(() => readResult(dir));
    expect(r).toMatchObject({ status: "ok", exitCode: 0, manifestDigest: "sha256:m1", configDigest: "sha256:c1", ref: "rbb/x:1", builderVersion: expect.stringMatching(/docker 29\.0\.0; buildx 0\.30\.1; pixie-build-run\/1/) });
    expect(await readBack(dir, [{ path: "/etc/os-release" }, { path: "/nope" }])).toEqual({ "/etc/os-release": "ID=distroless\n", "/nope": null });
    expect(readFileSync(join(dir, "log"), "utf8")).toMatch(/docker buildx build, deadline \d+s/);
  });

  it("ends with buildx's exit code when a step fails", async () => {
    process.env.FAKE_EXIT = "1";
    const dir = fresh();
    await startRunner(plan(dir));
    expect(await until(() => readResult(dir))).toMatchObject({ status: "ok", exitCode: 1 });
    expect(readFileSync(join(dir, "log"), "utf8")).toMatch(/#5 ERROR: .*exit code: 2/);
  });

  it("stops buildx at the deadline and ends as deadline (IMG-11)", async () => {
    process.env.FAKE_SLEEP = "30";
    process.env.FAKE_EXIT = "0";
    const dir = fresh();
    const t0 = Date.now();
    await startRunner(plan(dir, { deadlineSeconds: 2 }));
    expect(await until(() => readResult(dir))).toMatchObject({ status: "deadline", exitCode: 124 });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("buildx got SIGINT");
  }, 20_000);

  it("on SIGTERM, interrupts buildx and ends as cancelled within 10 s, with no digest (IMG-10)", async () => {
    process.env.FAKE_SLEEP = "30";
    const dir = fresh();
    await startRunner(plan(dir));
    await until(() => readFileSync(join(dir, "log"), "utf8").includes("deadline"));
    const t0 = Date.now();
    expect(cancelRunner(dir)).toBe(true);
    const r = await until(() => readResult(dir));
    expect(r).toMatchObject({ status: "cancelled" });
    expect(r).not.toHaveProperty("manifestDigest");
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("pixie: cancelled");
    await until(() => runnerPid(dir) === null);
  }, 20_000);

  it("runs in a session of its own: it has its own pid, which a later process can find by its directory (IMG-12)", async () => {
    process.env.FAKE_SLEEP = "2";
    const dir = fresh();
    await startRunner(plan(dir));
    const pid = runnerPid(dir)!;
    expect(pid).toBeGreaterThan(0);
    expect(readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[5]).toBe(String(pid)); // session id = its own pid
    expect(await until(() => readResult(dir))).toMatchObject({ status: "ok", exitCode: 0 });
    await until(() => runnerPid(dir) === null);
  }, 20_000);

  it("removes its secrets directory when it ends", async () => {
    process.env.FAKE_SLEEP = "0";
    const dir = fresh();
    const secrets = mkdtempSync(join(tmpdir(), "secrets-"));
    writeFileSync(join(secrets, "token"), "s3cret");
    await startRunner(plan(dir, { secretsDir: secrets, buildArgs: ["--secret", `id=token,src=${secrets}/token`, join(dir, "context")] }));
    await until(() => readResult(dir));
    expect(() => readFileSync(join(secrets, "token"))).toThrow(/ENOENT/);
  });
});
