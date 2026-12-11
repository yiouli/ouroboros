// The browser runner for real: Chromium runs a Playwright spec against a small shop page, through
// Playwright's own test runner with a pause after every action, and the run keeps a clip and a
// trace whose checks hold. The project has no Playwright of its own, so the runner finds it in the
// modules it was given. Runs only when PIXIE_VERIFY_PLAYWRIGHT_MODULES points at a node_modules
// holding `playwright` with its Chromium, and an ffmpeg with the filters the clip checks need is
// installed.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreRegistry, findFfmpeg, runCase, urlRunTarget, type CaseDef } from "../src/index.js";

const MODULES = process.env.PIXIE_VERIFY_PLAYWRIGHT_MODULES;

// A page with enough on it that its clip is a real one: a header, a grid of products, and a basket
// count that one click changes.
const PAGE = `<!doctype html><meta charset=utf-8><title>Tiny shop</title>
<style>body{font:20px sans-serif;margin:0;background:linear-gradient(135deg,#fde68a,#93c5fd)}header{background:#1e3a8a;color:#fff;padding:24px 32px;font-size:32px}
main{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;padding:32px}.p{background:#fff;border-radius:12px;padding:24px;box-shadow:0 4px 12px #0003}
.p i{display:block;height:120px;border-radius:8px;margin-bottom:12px}button{font-size:20px;padding:8px 16px}#basket{float:right}</style>
<header>Tiny shop <span id=basket>Basket: 0</span></header>
<main>${["#ef4444", "#22c55e", "#a855f7", "#f97316", "#06b6d4", "#eab308"].map((c, i) => `<div class=p><i style="background:repeating-linear-gradient(45deg,${c},${c} 10px,#fff 10px,#fff 20px)"></i>Product ${i + 1}<br><button>Add product ${i + 1}</button></div>`).join("")}</main>
<script>let n=0;for(const b of document.querySelectorAll("button"))b.onclick=()=>{document.getElementById("basket").textContent="Basket: "+(++n)}</script>`;

describe.skipIf(!MODULES || !findFfmpeg())("the browser runner, real browser", () => {
  let server: Server;
  let base = "";
  let root = "";
  const reg = coreRegistry({ browser: { modules: MODULES! } });
  const kase = (run: Record<string, unknown>): CaseDef => ({ schema: "ouroboros/case@1", id: "basket", title: "Adding a product shows it in the basket", component: "shop", tier: "interface", runner: "browser", run });

  beforeAll(async () => {
    server = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    root = mkdtempSync(join(tmpdir(), "browser-project-"));
    writeFileSync(join(root, "basket.spec.ts"), `import { test, expect } from "@playwright/test";
test("adds a product to the basket", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Add product 2" }).click();
  await expect(page.locator("#basket")).toHaveText("Basket: 1");
});
test("expects a basket of three", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Add product 1" }).click();
  await expect(page.locator("#basket")).toHaveText("Basket: 3", { timeout: 1000 });
});
`);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("passes a spec's test, pausing after each action, with a clip and a trace whose checks hold", async () => {
    const r = await runCase(kase({ spec: "basket.spec.ts", test: "adds a product to the basket" }), urlRunTarget({ root, urls: { web: base } }), reg, { outDir: mkdtempSync(join(tmpdir(), "browser-run-")) });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.steps.map((s) => [s.role, s.expected, s.status])).toEqual([
      ["action", 'Navigate to "/"', "ok"],
      ["action", "Click getByRole('button', { name: 'Add product 2' })", "ok"],
      ["expectation", "Expect \"toHaveText\" locator('#basket')", "ok"],
    ]);
    // The pause after an action is part of it: each one takes at least the hold a viewer needs.
    for (const s of r.steps.filter((x) => x.role === "action")) expect(s.tookMs).toBeGreaterThanOrEqual(3000);
    const clip = r.evidence.find((e) => e.kind === "clip")!;
    expect(clip.checks.map((c) => [c.name, c.ok, c.detail])).toEqual([
      ["size", true, expect.any(String)], ["length", true, expect.any(String)], ["holds", true, expect.any(String)],
      ["max-hold", true, expect.any(String)], ["end-frame", true, expect.any(String)], ["on-screen", true, expect.any(String)],
    ]);
    expect(clip.publish).toBe(true);
    expect(r.evidence.find((e) => e.kind === "trace")!.checks.every((c) => c.ok)).toBe(true);
    expect(r.evidence.some((e) => e.kind === "log")).toBe(true);
  }, 180_000);

  it("fails at the expectation that didn't hold, naming what Playwright saw", async () => {
    const r = await runCase(kase({ spec: "basket.spec.ts", test: "expects a basket of three" }), urlRunTarget({ root, urls: { web: base } }), reg, { outDir: mkdtempSync(join(tmpdir(), "browser-run-")) });
    expect(r.verdict, r.summary).toBe("fail");
    const failed = r.steps.find((s) => s.id === r.failedStep)!;
    expect(failed).toMatchObject({ role: "expectation", status: "failed" });
    expect(failed.seen).toMatch(/Basket: 1/);
    expect(r.summary).toMatch(/^Fails at expect-1/);
    expect(r.evidence.some((e) => e.kind === "screenshot")).toBe(true);
  }, 180_000);

  it("gives error for a spec that does not exist, since Playwright never ran a test", async () => {
    const r = await runCase(kase({ spec: "missing.spec.ts" }), urlRunTarget({ root, urls: { web: base } }), reg, { outDir: mkdtempSync(join(tmpdir(), "browser-run-")) });
    expect(r.verdict).toBe("error");
    expect(r.summary).toMatch(/missing\.spec\.ts/);
  }, 120_000);
});

describe("the browser runner without Playwright", () => {
  it("gives error naming where it looked, when neither the project nor its modules hold Playwright", async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-project-"));
    writeFileSync(join(root, "a.spec.ts"), "");
    const reg = coreRegistry({ browser: { modules: join(root, "no-modules") } });
    const c: CaseDef = { schema: "ouroboros/case@1", id: "a", title: "t", component: "x", tier: "interface", runner: "browser", run: { spec: "a.spec.ts" } };
    const r = await runCase(c, urlRunTarget({ root, urls: {} }), reg, { outDir: mkdtempSync(join(tmpdir(), "browser-run-")) });
    expect(r.verdict).toBe("error");
    expect(r.summary).toMatch(/no Playwright: .*no-modules/);
  });

  it("names chromium and ffmpeg as the tools it needs", () => {
    expect(coreRegistry().runners.get("browser")!.tools).toEqual(["chromium", "ffmpeg"]);
  });
});

describe.skipIf(!MODULES || !findFfmpeg())("the browser driver in a timeline, real browser", () => {
  it("opens the shop, clicks a product, sees the basket count change and keeps a screenshot of it", async () => {
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const web = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const root = mkdtempSync(join(tmpdir(), "browser-timeline-"));
      const c: CaseDef = {
        schema: "ouroboros/case@1", id: "basket", title: "Adding a product shows it in the basket", component: "shop", tier: "interface", runner: "timeline",
        steps: [
          { id: "open", do: { browser: { goto: "/" } } },
          { id: "empty", expect: { browser: { visible: "Basket: 0" } }, within: "10s" },
          { id: "add", do: { browser: { click: "Add product 2" } } },
          { id: "counted", expect: { browser: { visible: "Basket: 1" } }, within: "10s", capture: ["screenshot"] },
          { id: "no-more", never: { browser: { visible: "Basket: 2" } }, during: "2s" },
        ],
      };
      const r = await runCase(c, urlRunTarget({ root, urls: { web } }), coreRegistry({ browser: { modules: MODULES! } }), { outDir: join(root, "out") });
      expect(r.verdict, r.summary).toBe("pass");
      expect(r.evidence.map((e) => e.kind)).toEqual(["screenshot", "timeline"]);
      expect(r.evidence.find((e) => e.kind === "timeline")!.checks.every((x) => x.ok)).toBe(true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 120_000);
});
