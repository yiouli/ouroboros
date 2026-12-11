/**
 * The Playwright runner for real (design §15, M6): Chromium runs a scenario through `verify()` against
 * a small app, and the bundle gets a trace, a video and the terminal-state check. Runs only when
 * PIXIE_VERIFY_PLAYWRIGHT_MODULES points at a node_modules containing `playwright` with its browsers.
 */
import { mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultRunners, readManifest, urlTarget, verify, type Scenario } from "../src/index.js";

const MODULES = process.env.PIXIE_VERIFY_PLAYWRIGHT_MODULES;

describe.skipIf(!MODULES)("Playwright runner, real browser", () => {
  let server: Server;
  let base: string;
  let root: string;
  let paid = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/pay" && req.method === "POST") {
        setTimeout(() => (paid = true), 300); // async work that finishes after the page
        res.writeHead(303, { location: "/done" }).end();
        return;
      }
      const login = /^\/login\?u=(\w+)$/.exec(req.url ?? "");
      if (login) return res.writeHead(303, { "set-cookie": `session=${login[1]}; Path=/`, location: "/" }).end();
      if (req.url === "/api/order") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: paid ? "paid" : "pending" }));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/done" ? "<h1>Thanks!</h1>" : `<h1>Checkout</h1><p>user: ${/session=(\w+)/.exec(req.headers.cookie ?? "")?.[1] ?? "anonymous"}</p><form method=post action=/pay><button>Pay</button></form>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    root = mkdtempSync(join(tmpdir(), "pw-project-"));
    symlinkSync(MODULES!, join(root, "node_modules"));
    writeFileSync(join(root, "checkout.spec.mjs"), `import { test, expect } from "playwright/test";
test("pays for an order", async ({ page }) => {
  await page.goto("/login?u=alice");
  await expect(page.getByText("user: alice")).toBeVisible();
  await page.getByRole("button", { name: "Pay" }).click();
  await expect(page.getByRole("heading")).toHaveText("Thanks!");
});
`);
    writeFileSync(join(root, "broken.spec.mjs"), `import { test, expect } from "playwright/test";
test("expects the wrong heading", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading")).toHaveText("Basket", { timeout: 1000 });
});
`);
  });

  afterAll(() => server?.close());

  const scenario = (o: Partial<Scenario>): Scenario => ({
    name: "checkout", runner: "playwright", spec: "checkout.spec.mjs", resetData: false, gate: false, retries: 1,
    expect: [{ kind: "http", route: "web", path: "/api/order", jsonPath: "$.status", equals: "paid", withinMs: 5_000 }], ...o,
  });

  const target = () => urlTarget({ envId: "env_1", urls: { web: base }, root });

  it("passes a scenario that signs in through the app, polls the end state, and records trace and video", async () => {
    const evidence = mkdtempSync(join(tmpdir(), "evidence-"));
    const m = await verify({
      runId: "run-1", env: { id: "env_1", slug: "s", project: "p", runtime: "local-compose" }, scenarios: [scenario({})],
      specSha256: {}, approvedSha256: {}, evidenceDir: evidence,
    }, target(), defaultRunners());
    expect(m.verdict).toBe("pass");
    const a = m.scenarios[0]!.attempts[0]!;
    expect(a.artifacts.some((f) => f.endsWith("trace.zip"))).toBe(true);
    const video = a.artifacts.find((f) => f.endsWith(".webm"));
    expect(video).toBeDefined();
    expect(statSync(join(evidence, "run-1", video!)).size).toBeGreaterThan(1000);
    expect(JSON.parse(readFileSync(join(evidence, "run-1", "checkout/attempt-1/expect.json"), "utf8"))[0].ok).toBe(true);
    expect((await readManifest(join(evidence, "run-1"))).verdict).toBe("pass");
  }, 120_000);

  it("fails with the assertion Playwright reported, after one retry", async () => {
    const evidence = mkdtempSync(join(tmpdir(), "evidence-"));
    const m = await verify({
      runId: "run-2", env: { id: "env_1", slug: "s", project: "p", runtime: "local-compose" },
      scenarios: [scenario({ name: "broken", spec: "broken.spec.mjs", expect: [] })],
      specSha256: {}, approvedSha256: {}, evidenceDir: evidence,
    }, target(), defaultRunners());
    expect(m.verdict).toBe("fail");
    expect(m.scenarios[0]!.attempts).toHaveLength(2);
    expect(m.scenarios[0]!.attempts[0]!.failedAssertion).toMatch(/expects the wrong heading: .*toHaveText/s);
    expect(m.scenarios[0]!.attempts[0]!.artifacts.some((f) => f.endsWith(".png"))).toBe(true);
  }, 120_000);
});
