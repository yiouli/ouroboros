// The core drivers a timeline's steps call: each one's actions and observations against a real
// command, a fixture server, a scratch folder, a target's logs, and a browser page given to the
// browser driver in place of Playwright's.
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BrowserDriver, CommandDriver, EvidenceFolder, FileDriver, HttpDriver, LogDriver, runCase, systemClock, TimelineCaseRunner, worktreeTarget,
  type BrowserPage, type CaseDef, type Driver, type RunContext, type RunTarget,
} from "../src/index.js";

let server: Server;
let api = "";
let hits = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (b) => { body += b; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/jobs") { hits++; res.statusCode = 201; res.end(JSON.stringify({ id: `j${hits}`, got: JSON.parse(body || "{}") })); return; }
      if (req.url?.startsWith("/jobs/")) { res.end(JSON.stringify({ id: req.url.slice(6), state: hits > 0 ? "done" : "queued" })); return; }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const a = server.address();
  api = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const scratch = () => mkdtempSync(join(tmpdir(), "drivers-"));
const ctxOf = (out: string, step = "s", capture: string[] = []): RunContext => ({
  timeoutMs: 30_000, signal: new AbortController().signal, clock: systemClock, drivers: new Map(), vars: { out }, outDir: out,
  judge: async () => ({ verdict: "no", why: "" }), teeth: false, step: { id: step, since: Date.now() - 1000, capture: capture as never },
});

describe("the command driver", () => {
  const d = new CommandDriver();
  it("runs an action on the target and returns its exit, output and JSON output", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const o = await d.act({ argv: ["node", "-e", "console.log(JSON.stringify({ id: 7 }))"] }, worktreeTarget({ root }), out, ctxOf(out.dir));
    expect(o).toMatchObject({ ok: true, value: { exit: 0, json: { id: 7 } } });
    expect(o.seen).toContain("exit 0");
  });
  it("observes an exit, a substring of the output and a value of the JSON output, and keeps a log only when the step captures one", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const t = worktreeTarget({ root });
    const argv = ["node", "-e", "console.log(JSON.stringify({ state: 'done' }))"];
    expect((await d.observe({ argv, stdout: "done", stdout_json: { "$.state": "done" } }, t, out, ctxOf(out.dir))).ok).toBe(true);
    expect(out.entries).toEqual([]);
    const no = await d.observe({ argv, stdout_json: { "$.state": "queued" } }, t, out, ctxOf(out.dir, "wait", ["log"]));
    expect(no.ok).toBe(false);
    expect(no.seen).toContain('$.state = "done"');
    expect(out.entries.map((e) => [e.kind, e.path])).toEqual([["log", "command-wait.log"]]);
  });
});

describe("the http driver", () => {
  const d = new HttpDriver();
  const t = (root: string): RunTarget => ({ ...worktreeTarget({ root }), urls: { api } });
  it("sends an action to a route and returns the body for a later step to save from", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const o = await d.act({ route: "api", method: "POST", path: "/jobs", body: { n: 1 } }, t(root), out, ctxOf(out.dir));
    expect(o).toMatchObject({ ok: true, value: { id: expect.stringMatching(/^j\d+$/), got: { n: 1 } } });
  });
  it("observes a status and JSON values, and writes the exchange when the step captures it", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    expect((await d.observe({ route: "api", path: "/jobs/j1", status: 200, json: { "$.state": "done" } }, t(root), out, ctxOf(out.dir, "done", ["exchange"]))).ok).toBe(true);
    const no = await d.observe({ route: "api", path: "/jobs/j1", json: { "$.state": "failed" } }, t(root), out, ctxOf(out.dir, "failed", ["exchange"]));
    expect(no.ok).toBe(false);
    expect(no.seen).toBe('status 200, $.state = "done"');
    const ex = JSON.parse(readFileSync(join(out.dir, "exchange.json"), "utf8"));
    expect(ex.map((x: { id: string }) => x.id)).toEqual(["done", "failed"]);
  });
  it("says which route the target has no address for", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    await expect(d.observe({ route: "web", path: "/" }, t(root), out, ctxOf(out.dir))).rejects.toThrow(/route "web"/);
  });
});

describe("the file driver", () => {
  const d = new FileDriver();
  it("writes and removes a file under the target's root, and observes whether it exists, holds text or a JSON value", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const t = worktreeTarget({ root });
    expect((await d.act({ write: "inbox/a.json", text: '{"to":"ada"}' }, t, out, ctxOf(out.dir))).ok).toBe(true);
    expect((await d.observe({ path: "inbox/a.json", contains: "ada", json: { "$.to": "ada" } }, t, out, ctxOf(out.dir, "has", ["file"]))).ok).toBe(true);
    expect(out.entries.map((e) => e.kind)).toEqual(["file"]);
    expect((await d.observe({ path: "inbox/a.json", json: { "$.to": "bob" } }, t, out, ctxOf(out.dir))).seen).toContain('$.to = "ada"');
    await d.act({ remove: "inbox/a.json" }, t, out, ctxOf(out.dir));
    expect(existsSync(join(root, "inbox/a.json"))).toBe(false);
    expect((await d.observe({ path: "inbox/a.json", exists: false }, t, out, ctxOf(out.dir))).ok).toBe(true);
    expect((await d.observe({ path: "inbox/a.json" }, t, out, ctxOf(out.dir))).seen).toBe("inbox/a.json is missing");
  });
  it("refuses a path outside the target's root", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    await expect(d.act({ write: "../x", text: "" }, worktreeTarget({ root }), out, ctxOf(out.dir))).rejects.toThrow(/inside/);
  });
});

describe("the log driver", () => {
  const d = new LogDriver();
  it("reads a service's log from the step's start and finds a substring or a pattern", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    let asked: [Date, Date] | undefined;
    const t: RunTarget = { ...worktreeTarget({ root }), logs: async (since, until) => { asked = [since, until]; return { api: "started\njob j1 done in 40ms", worker: "idle" }; } };
    const ctx = ctxOf(out.dir, "log", ["log"]);
    expect((await d.observe({ service: "api", contains: "job j1 done" }, t, out, ctx)).ok).toBe(true);
    expect(asked![0].getTime()).toBe(ctx.step!.since);
    expect((await d.observe({ service: "api", matches: "done in \\d+ms" }, t, out, ctx)).ok).toBe(true);
    const no = await d.observe({ service: "worker", contains: "j1" }, t, out, ctx);
    expect(no).toMatchObject({ ok: false, seen: "worker: idle" });
    expect((await d.observe({ service: "mail", contains: "x" }, t, out, ctx)).seen).toBe("no log of mail since the step began; the target has api, worker");
    expect(out.entries.map((e) => e.path)).toEqual(["log-log.txt"]);
  });
  it("says the target logged nothing when the step's window holds no line, with or without a service named", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const t: RunTarget = { ...worktreeTarget({ root }), logs: async () => ({ local: "\n" }) };
    expect((await d.observe({ contains: "done" }, t, out, ctxOf(out.dir))).seen).toBe("the target logged nothing since the step began");
    expect((await d.observe({ service: "local", contains: "done" }, t, out, ctxOf(out.dir))).seen).toBe("local logged nothing since the step began");
  });
  it("has no action", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    await expect(d.act({}, worktreeTarget({ root }), out, ctxOf(out.dir))).rejects.toThrow(/only observes/);
  });
});

/** A page that keeps what was done to it, standing in for Playwright's. */
function fakePage() {
  const done: string[] = [];
  let url = "about:blank";
  let text = "";
  const page: BrowserPage = {
    goto: async (u) => { url = u; done.push(`goto ${u}`); text = "Basket: 0"; },
    click: async (s) => { done.push(`click ${s}`); text = "Basket: 1"; },
    fill: async (s, v) => { done.push(`fill ${s} ${v}`); },
    press: async (s, k) => { done.push(`press ${s} ${k}`); },
    url: () => url,
    visible: async (what) => text.includes(what),
    screenshot: async (path) => { writeFileSync(path, "png"); },
  };
  return { page, done };
}

describe("the browser driver", () => {
  it("keeps one page for the run's steps, opens a path on the target's web route, and observes text and the address", async () => {
    const root = scratch();
    const out = new EvidenceFolder(join(root, "out"));
    const { page, done } = fakePage();
    let closed = 0;
    let opened = 0;
    const d = new BrowserDriver({ open: async () => { opened++; return { page, close: async () => { closed++; } }; } });
    const t: RunTarget = { ...worktreeTarget({ root }), urls: { web: "http://shop.test" } };
    await d.act({ goto: "/basket" }, t, out, ctxOf(out.dir));
    expect((await d.observe({ visible: "Basket: 0" }, t, out, ctxOf(out.dir))).ok).toBe(true);
    await d.act({ click: "Add to basket" }, t, out, ctxOf(out.dir));
    await d.act({ fill: "#qty", text: "2" }, t, out, ctxOf(out.dir));
    await d.act({ press: "Enter", on: "#qty" }, t, out, ctxOf(out.dir));
    const seen = await d.observe({ visible: "Basket: 1" }, t, out, ctxOf(out.dir, "count", ["screenshot"]));
    expect(seen.ok).toBe(true);
    expect(out.entries.map((e) => [e.kind, e.path])).toEqual([["screenshot", "screenshot-count.png"]]);
    expect((await d.observe({ url: "/basket" }, t, out, ctxOf(out.dir))).ok).toBe(true);
    expect((await d.observe({ visible: "Basket: 2" }, t, out, ctxOf(out.dir))).seen).toBe('no "Basket: 2" on http://shop.test/basket');
    expect(done).toEqual(["goto http://shop.test/basket", "click Add to basket", "fill #qty 2", "press #qty Enter"]);
    expect(opened).toBe(1);
    await d.finish!(out);
    expect(closed).toBe(1);
  });
  it("needs chromium", () => expect(new BrowserDriver().tools).toEqual(["chromium"]));
});

describe("a timeline through the core drivers", () => {
  it("starts a job over http, and sees it done over http and in a file a command wrote", async () => {
    const root = scratch();
    const c: CaseDef = {
      schema: "ouroboros/case@1", id: "job-runs", title: "A job sent to the API ends done", component: "x", tier: "system", runner: "timeline",
      steps: [
        { id: "send", do: { http: { route: "api", method: "POST", path: "/jobs", body: { n: 2 } } }, save: { job: "$.id" } },
        { id: "record", do: { command: { argv: ["node", "-e", "require('fs').writeFileSync('job.txt', process.argv[1])", "{job}"] } } },
        { id: "done", expect: { http: { route: "api", path: "/jobs/{job}", json: { "$.state": "done" } } }, within: "5s", capture: ["exchange"] },
        { id: "written", expect: { file: { path: "job.txt", contains: "{job}" } }, within: "5s" },
      ],
    };
    const drivers = new Map<string, Driver>([["http", new HttpDriver()], ["command", new CommandDriver()], ["file", new FileDriver()]]);
    const r = await runCase(c, { ...worktreeTarget({ root }), urls: { api } }, { runners: new Map([["timeline", new TimelineCaseRunner()]]), drivers }, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.evidence.map((e) => [e.kind, e.checks.every((x) => x.ok)])).toEqual([["exchange", true], ["timeline", true]]);
  });
});
