import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { commandCenterAt, fakeCommandCenter, profileDirWith } from "./helpers.js";

// Each case runs the ob command itself, bundled once from source, against a fake command center.
let scratch: string;
let ob: string;
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "ob-queue-"));
  ob = join(scratch, "ob.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "../src/bin/ob.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: ob, logLevel: "warning",
    banner: { js: "import { createRequire as __obRequire } from \"node:module\";\nconst require = __obRequire(import.meta.url);" },
  });
}, 60_000);
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

interface Run { child: ChildProcess; done: Promise<{ code: number | null; out: string; err: string }> }

function start(args: string[], env: Record<string, string>, cwd = scratch): Run {
  const child = spawn(process.execPath, [ob, ...args], { cwd, env: { ...process.env, ...env } });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr!.on("data", (d: Buffer) => { err += d.toString(); });
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => child.on("close", (code) => resolve({ code, out, err })));
  return { child, done };
}

const until = async (what: () => Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const sleeper = (): ChildProcess => spawn("sleep", ["60"], { stdio: "ignore" });

describe("ob queue run", () => {
  it("runs requests one at a time in the order they reached the command center, each told where it stands", async () => {
    const cc = await fakeCommandCenter();
    try {
      const log = join(mkdtempSync(join(tmpdir(), "ob-queue-log-")), "log");
      const job = (name: string) => start(["queue", "run", "--label", name, "--", "sh", "-c", `echo start-${name} >> ${log}; sleep 0.5; echo end-${name} >> ${log}`], cc.env);
      const a = job("a");
      await until(async () => (await cc.size()) === 1);
      const b = job("b");
      await until(async () => (await cc.size()) === 2);
      const c = job("c");
      const [ra, rb, rc] = await Promise.all([a.done, b.done, c.done]);
      expect([ra.code, rb.code, rc.code]).toEqual([0, 0, 0]);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start-a", "end-a", "start-b", "end-b", "start-c", "end-c"]);
      expect(ra.err).toContain("approved: running a");
      expect(rb.err).toMatch(/waiting: 1 ahead, a holds it \(pid \d+, \d+ s\)/);
      expect(rc.err).toMatch(/waiting: 2 ahead, a holds it/);
      expect(rc.err).toMatch(/approved after \d+ s: running c/);
      expect(await cc.size()).toBe(0);
    } finally { cc.close(); }
  }, 20_000);

  it("exits with its command's code", async () => {
    const cc = await fakeCommandCenter();
    try {
      expect((await start(["queue", "run", "--", "sh", "-c", "exit 3"], cc.env).done).code).toBe(3);
    } finally { cc.close(); }
  }, 20_000);

  it("runs once a holder whose process has exited leaves the line", async () => {
    const cc = await fakeCommandCenter();
    const holder = sleeper();
    try {
      await cc.hold(holder.pid!);
      const run = start(["queue", "run", "--", "true"], cc.env);
      await until(async () => (await cc.size()) === 2);
      holder.kill("SIGKILL");
      const r = await run.done;
      expect(r.code).toBe(0);
      expect(r.err).toMatch(/waiting: 1 ahead, a held build holds it/);
    } finally { holder.kill(); cc.close(); }
  }, 20_000);

  it("exits 75 when --wait passes first, and leaves the line", async () => {
    const cc = await fakeCommandCenter();
    const holder = sleeper();
    try {
      await cc.hold(holder.pid!, "pnpm test in api");
      const r = await start(["queue", "run", "--wait", "1", "--", "true"], cc.env).done;
      expect(r.code).toBe(75);
      expect(await cc.view()).toMatchObject({ holder: { label: "pnpm test in api" }, waiting: [] });
    } finally { holder.kill(); cc.close(); }
  }, 20_000);

  it("leaves the line after SIGTERM", async () => {
    const cc = await fakeCommandCenter();
    try {
      const run = start(["queue", "run", "--label", "long", "--", "sleep", "60"], cc.env);
      await until(async () => (await cc.size()) === 1);
      await new Promise((r) => setTimeout(r, 300));
      run.child.kill("SIGTERM");
      expect((await run.done).code).not.toBe(0);
      expect(await cc.size()).toBe(0);
    } finally { cc.close(); }
  }, 20_000);

  it("runs the command directly on a machine with no command center set up", async () => {
    const none = mkdtempSync(join(tmpdir(), "ob-queue-none-"));
    const r = await start(["queue", "run", "--", "echo", "hi"], { PIXIE_RELAY_STATE_DIR: none }).done;
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("hi");
  }, 20_000);

  it("fails and says to start the command center when it is set up but doesn't answer", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const address = closed.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise((r) => closed.close(r));
    const r = await start(["queue", "run", "--", "echo", "hi"], commandCenterAt(port)).done;
    expect(r.code).toBe(69);
    expect(r.out).toBe("");
    expect(r.err).toContain("/ob:command-center");
  }, 20_000);
});

describe("ob queue status", () => {
  it("says free, then names the holder and the waiters in order", async () => {
    const cc = await fakeCommandCenter();
    const holder = sleeper();
    try {
      expect((await start(["queue", "status"], cc.env).done).out.trim()).toBe("free");
      await cc.hold(holder.pid!, "evals hello");
      await cc.hold(holder.pid!, "pnpm test");
      const r = await start(["queue", "status"], cc.env).done;
      expect(r.out).toMatch(new RegExp(`held by evals hello \\(pid ${holder.pid}, since .+, from /somewhere\\)`));
      expect(r.out).toContain("waiting: pnpm test");
      const json = await start(["queue", "status", "--json"], cc.env).done;
      expect(JSON.parse(json.out)).toMatchObject({ state: "held", label: "evals hello", pid: holder.pid, waiting: [{ label: "pnpm test" }] });
    } finally { holder.kill(); cc.close(); }
  }, 20_000);
});

describe("ob access prove", () => {
  const oneUnit = (...lines: string[]) => profileDirWith({ "profile.yaml": ["schema_version: 6", "units:", "  app:", "    paths: [\"**\"]", ...lines.map((l) => `    ${l}`), ""].join("\n") });

  function project(profileLines: string[], cc: Record<string, string>): { root: string; ran: () => string[]; env: Record<string, string> } {
    const root = mkdtempSync(join(tmpdir(), "ob-queue-repo-"));
    spawnSync("git", ["init", "-q", root]);
    mkdirSync(join(root, "bin"));
    const ran = () => (existsSync(join(root, "ran.log")) ? readFileSync(join(root, "ran.log"), "utf8").trim().split("\n") : []);
    const profile = oneUnit(...profileLines.map((l) => l.replaceAll("<root>", root)));
    return { root, ran, env: { ...cc, OB_PROFILE_DIR: profile, OB_STATE_HOME: mkdtempSync(join(tmpdir(), "ob-queue-state-")) } };
  }

  it("waits its turn in the command center's queue before it proves environment", async () => {
    const cc = await fakeCommandCenter();
    const holder = sleeper();
    try {
      const p = project(["run:", "  launch: echo launch >> <root>/ran.log; exit 1", "  ready:", "    check: test -f never"], cc.env);
      await cc.hold(holder.pid!);
      const run = start(["access", "prove", "environment"], p.env, p.root);
      await until(async () => (await cc.size()) === 2);
      expect((await cc.view()).waiting[0]!.label).toBe("access environment app");
      await new Promise((r) => setTimeout(r, 500));
      expect(p.ran()).toEqual([]);
      holder.kill("SIGKILL");
      const r = await run.done;
      expect(r.err).toMatch(/waiting: 1 ahead, a held build holds it/);
      expect(p.ran()[0]).toBe("launch");
      expect(await cc.size()).toBe(0);
    } finally { holder.kill(); cc.close(); }
  }, 20_000);

  const noCommandCenter = () => ({ PIXIE_RELAY_STATE_DIR: mkdtempSync(join(tmpdir(), "ob-queue-none-")) });

  it("starts a proof in the background with OB_ACCESS_DETACH=1, and ob access wait reports it running, then proven", async () => {
    const p = project(["run:", "  build: sleep 3"], noCommandCenter());
    const started = Date.now();
    const r = await start(["access", "prove", "build"], { ...p.env, OB_ACCESS_DETACH: "1" }, p.root).done;
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(r.out).toMatch(/pid \d+/);
    const early = await start(["access", "wait", "build", "--timeout", "1"], p.env, p.root).done;
    expect(early.code).toBe(124);
    const late = await start(["access", "wait", "build"], p.env, p.root).done;
    expect(late.code, late.out + late.err).toBe(0);
    expect(late.out).toMatch(/build\s+proven/);
  }, 20_000);

  it("ob access wait reports a detached proof that failed as 1", async () => {
    const p = project(["run:", "  build: exit 1"], noCommandCenter());
    expect((await start(["access", "prove", "build"], { ...p.env, OB_ACCESS_DETACH: "1" }, p.root).done).code).toBe(0);
    expect((await start(["access", "wait", "build"], p.env, p.root).done).code).toBe(1);
  }, 20_000);
});
