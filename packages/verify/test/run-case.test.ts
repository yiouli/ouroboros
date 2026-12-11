// runCase: a command case and an http case against a fixture server, each passing and failing at
// the step that didn't hold, and the runs that say nothing about the product given `error`: a
// target that never becomes ready, a command past its timeout, and a runner no registry holds.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreRegistry, processTarget, runCase, urlRunTarget, worktreeTarget, type CaseDef } from "../src/index.js";

let server: Server;
let api = "";
let orders = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (b) => { body += b; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/orders") { orders++; res.statusCode = 201; res.end(JSON.stringify({ id: String(orders), qty: JSON.parse(body).qty })); return; }
      const m = /^\/orders\/(\d+)$/.exec(req.url ?? "");
      if (req.method === "GET" && m) { res.end(JSON.stringify({ id: m[1], total: 43.2 })); return; }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const a = server.address();
  api = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const scratch = () => mkdtempSync(join(tmpdir(), "run-case-"));
const kase = (over: Partial<CaseDef>): CaseDef => ({ schema: "ouroboros/case@1", id: "c", title: "t", component: "x", tier: "interface", runner: "command", ...over });
const reg = coreRegistry();

describe("runCase with the command runner", () => {
  it("passes when the command ends as its block expects, with a log the run's own spawn wrote", async () => {
    const root = scratch();
    const c = kase({ run: { argv: ["node", "-e", "console.log('Hello, Ada')"], expect: { stdout: "Hello, Ada" } } });
    const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.failedStep).toBeUndefined();
    expect(r.evidence).toEqual([{ kind: "log", path: "log.txt", publish: true, checks: [{ name: "spawned", ok: true }, { name: "redacted", ok: true, detail: expect.any(String) }] }]);
    expect(readFileSync(join(root, "out", "log.txt"), "utf8")).toContain("Hello, Ada");
    expect(statSync(join(root, "out", "log.txt")).mode & 0o777).toBe(0o600);
  });

  it("fails at the expectation that didn't hold, with what it expected and what it saw", async () => {
    const root = scratch();
    const c = kase({ run: { argv: ["node", "-e", "console.log('Hello, world')"], expect: { stdout: "Hello, Ada" } } });
    const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("stdout");
    const step = r.steps.find((s) => s.id === "stdout")!;
    expect(step).toMatchObject({ role: "expectation", status: "failed", expected: "stdout holds Hello, Ada", seen: 'stdout "Hello, world"' });
  });

  it("gives error, never fail, when the command runs past its timeout", async () => {
    const root = scratch();
    const c = kase({ run: { argv: ["node", "-e", "setTimeout(() => {}, 20000)"], timeout: "300ms" } });
    const t0 = Date.now();
    const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.void).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("turns a pass into an error when the log still holds a secret after redaction, and never publishes it", async () => {
    const root = scratch();
    const c = kase({ run: { argv: ["node", "-e", "console.log('-----BEGIN RSA PRIVATE KEY-----')"] } });
    const redact = (text: string) => ({ text, secrets: text.includes("PRIVATE KEY") ? ["private key"] : [] });
    const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: join(root, "out"), redact });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("redacted");
    expect(r.evidence[0]!.publish).toBe(false);
  });

  it("gives flaky when the command passes only on a retry", async () => {
    const root = scratch();
    writeFileSync(join(root, "once.js"), "const fs = require('fs'); if (fs.existsSync('tried')) process.exit(0); fs.writeFileSync('tried', ''); process.exit(1);\n");
    const r = await runCase(kase({ run: { argv: ["node", "once.js"] } }), worktreeTarget({ root }), reg, { outDir: join(root, "out"), retries: 1 });
    expect(r.verdict).toBe("flaky");
  });

  it("keeps a file the case captures, checked as written inside the run", async () => {
    const root = scratch();
    const c = kase({ run: { argv: ["node", "-e", "require('fs').writeFileSync('report.txt', 'done')"] }, capture: [{ kind: "file", path: "report.txt" }] });
    const r = await runCase(c, worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.evidence.find((e) => e.kind === "file")).toEqual({ kind: "file", path: "report.txt", publish: true, checks: [{ name: "written", ok: true }] });
  });

  it("gives error for a runner no registry holds, naming where to list it", async () => {
    const root = scratch();
    const r = await runCase(kase({ runner: "sms-inbox", run: {} }), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.summary).toBe("no sms-inbox runner: list its extension in verification.extensions");
  });
});

describe("runCase with the http runner", () => {
  const requests = (total: number) => [
    { id: "create", route: "api", method: "POST", path: "/orders", body: { qty: 2 }, expect: { status: 201 }, save: { order: "$.id" } },
    { id: "total", route: "api", path: "/orders/{order}", expect: { status: 200, json: { "$.total": total } } },
  ];

  it("passes when every request answers as expected, using a value an earlier request saved", async () => {
    const root = scratch();
    const r = await runCase(kase({ runner: "http", run: { requests: requests(43.2) } }), urlRunTarget({ root, urls: { api } }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.evidence).toEqual([{ kind: "exchange", path: "exchange.json", publish: true, checks: [{ name: "complete", ok: true }] }]);
    const ex = JSON.parse(readFileSync(join(root, "out", "exchange.json"), "utf8"));
    expect(ex[1].request.url).toBe(`${api}/orders/${ex[0].response.body.id}`);
  });

  it("fails at the request whose answer didn't hold", async () => {
    const root = scratch();
    const r = await runCase(kase({ runner: "http", run: { requests: requests(40) } }), urlRunTarget({ root, urls: { api } }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("total");
    expect(r.steps[1]).toMatchObject({ status: "failed", expected: "status 200, $.total = 40", seen: "status 200, $.total = 43.2" });
  });

  it("runs against a process target it starts, once its ready address answers", async () => {
    const root = scratch();
    writeFileSync(join(root, "server.js"), `require('http').createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ ok: true })); }).listen(Number(process.env.PORT), '127.0.0.1');\n`);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const t = processTarget({ root, start: ["node", "server.js"], env: { PORT: String(port) }, ready: { http: `http://127.0.0.1:${port}/healthz`, withinMs: 10_000 }, urls: { api: `http://127.0.0.1:${port}` } });
    const r = await runCase(kase({ runner: "http", target: "local", run: { requests: [{ id: "health", route: "api", path: "/healthz", expect: { json: { "$.ok": true } } }] } }), t, reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.target).toEqual({ name: "process", kind: "process" });
  });

  it("gives error for a process target that never becomes ready", async () => {
    const root = scratch();
    const t = processTarget({ root, start: ["node", "-e", "setInterval(() => {}, 1000)"], ready: { http: "http://127.0.0.1:9/healthz", withinMs: 800 }, urls: { api: "http://127.0.0.1:9" } });
    const r = await runCase(kase({ runner: "http", run: { requests: requests(43.2) } }), t, reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.failedStep).toBe("start");
    expect(r.summary).toMatch(/^The target process never became ready: waited 1 s for http:\/\/127\.0\.0\.1:9\/healthz to answer below 500/);
  });

  it("gives the runner its whole timeout after a target that takes longer than that to start", async () => {
    const root = scratch();
    const base = worktreeTarget({ root });
    const t = { ...base, start: async () => { await new Promise((r) => setTimeout(r, 1500)); } };
    const r = await runCase(kase({ run: { argv: ["true"] } }), t, reg, { outDir: join(root, "out"), timeoutMs: 1000 });
    expect(r.verdict, r.summary).toBe("pass");
  });

  it("refuses a command on a url target", async () => {
    await expect(urlRunTarget({ root: scratch(), urls: {} }).exec(["true"])).rejects.toThrow("exec is not available on a url target");
  });
});
