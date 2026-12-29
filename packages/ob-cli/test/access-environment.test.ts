import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessState, proveAccess, readProofFile, type ProveInput } from "../src/index.js";

let server: ChildProcess;
let url = "";
beforeAll(async () => {
  // A real web server in its own process: the proof runs synchronously, so one in this process could not answer.
  server = spawn(process.execPath, ["-e", `require("node:http").createServer((q, r) => { r.statusCode = q.url === "/healthz" ? 200 : 404; r.end("ok"); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`]);
  const port = await new Promise<string>((resolve) => server.stdout!.once("data", (d: Buffer) => resolve(d.toString().trim())));
  url = `http://127.0.0.1:${port}`;
});
afterAll(() => { server.kill(); });

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ob-env-")); });

const NOW = new Date("2026-11-15T12:00:00Z");
const unit = (run: Record<string, unknown>) => ({ units: { web: { paths: ["web/**"], run } } });
const input = (values: Record<string, unknown>): ProveInput => ({ root, stateDir: join(root, ".state"), values, unconfirmed: new Set(), now: NOW, part: "web" });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("the environment proof", () => {
  it("runs the unit's launch, waits until its ready URL answers, and stops what it launched", () => {
    const values = unit({ launch: "echo $$ > launch.pid; exec sleep 60", ready: { url: `${url}/healthz` } });
    const o = proveAccess("environment", input(values));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    expect(o.detail).toContain(`${url}/healthz answered 200`);
    expect(accessState("environment", values, new Set(), readProofFile(join(root, ".state"), "environment", "web"), NOW, "web")).toBe("proven");
    expect(alive(Number(readFileSync(join(root, "launch.pid"), "utf8")))).toBe(false);
  });

  it("holds the unit's launch lock on this machine while it runs, so two proofs of one unit take turns", () => {
    const lock = join(root, ".state", "access", "launch-web.lock");
    const o = proveAccess("environment", input(unit({ launch: `[ -f '${lock}' ] && touch locked; touch up; exec sleep 60`, ready: { check: "test -f up" } })));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    expect(existsSync(join(root, "locked"))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("passes on any answer below 500, since the unit answered", () => {
    expect(proveAccess("environment", input(unit({ launch: "exec sleep 60", ready: { url: `${url}/missing` } }))).ok).toBe(true);
  });

  it("waits on the ready check instead when the unit has one, and takes a launch that exits 0 having started it", () => {
    const o = proveAccess("environment", input(unit({ launch: "sleep 1; touch up", ready: { check: "test -f up" } })));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    expect(o.detail).toContain("test -f up passed");
  });

  it("fails when the launch exits non-zero before the unit is ready, with its output", () => {
    const o = proveAccess("environment", input(unit({ launch: "echo 'port 3000 is taken' >&2; exit 3", ready: { check: "test -f never" } })));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toMatch(/^the launch exited 3 before the unit was ready/);
    expect(o.detail).toContain("port 3000 is taken");
  });

  it("needs a ready URL or check to tell when the unit is up", () => {
    const o = proveAccess("environment", input(unit({ launch: "exec sleep 60" })));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toMatch(/run\.ready\.url or \.ready\.check/);
  });

  it("counts a changed launch as unproven again", () => {
    const values = unit({ launch: "touch up; exec sleep 60", ready: { check: "test -f up" } });
    proveAccess("environment", input(values));
    const changed = unit({ launch: "make dev", ready: { check: "test -f up" } });
    expect(accessState("environment", changed, new Set(), readProofFile(join(root, ".state"), "environment", "web"), NOW, "web")).toBe("never proven");
  });
});
