// Drives the command center's web app in headless Chromium: the sign-in page signed out, then signs in with the
// password and opens the projects page, the demo project and one of its sessions, then starts a real Claude Code
// session from the project page and waits for its answer, saving a screenshot of each.
// It fails on a page error, an /api answer of 500 or more, or a page without the text it should show.
// Usage: node .claude/skills/run-command-center/shot.mjs <base url> <password> <project id> <out dir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
// ob's own Playwright (`ob browser-state --profile test --module`), never the project's dependencies.
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [base, password, projectId, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
let bad = 0;
const errors = [];
const early = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on("pageerror", (e) => errors.push(e.message));
  // A session started a moment ago answers /agent-sessions with 500 ("Session not found") until the command center
  // has read its transcript, then 200: that one is counted apart, so a known race doesn't fail the run.
  page.on("response", (r) => {
    if (!r.url().includes("/api/") || r.status() < 500) return;
    (/\/agent-sessions$/.test(new URL(r.url()).pathname) ? early : errors).push(`${r.status()} ${new URL(r.url()).pathname}`);
  });
  // The app keeps a live connection open, so "networkidle" never comes: wait for the text each page should show.
  const step = async (name, expect, go, timeout = 30_000) => {
    await go();
    let ok = true;
    try { await page.getByText(expect, { exact: false }).first().waitFor({ timeout }); } catch { ok = false; }
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
    if (!ok) bad++;
    console.log(`${name}: ${page.url().replace(base, "")} shows ${ok ? "" : "NO "}"${expect}" | "${text.slice(0, 90)}" -> ${out}/${name}.png${ok ? "" : " FAIL"}`);
  };
  await step("signed-out", "Enter your password", () => page.goto(`${base}/`, { waitUntil: "load" }));
  await step("projects", "demo", async () => {
    await page.getByPlaceholder("Enter your password").fill(password);
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
    await page.goto(`${base}/projects`, { waitUntil: "load" });
  });
  // The demo project's page lists its work as the direct messages do: the fixture's build in progress, GH-7. The list
  // comes from the supervisor's snapshot, whose first one can come two minutes after Slack connects.
  await step("project", "GH-7", async () => {
    await page.goto(`${base}/projects/${projectId}/session`, { waitUntil: "load" });
    // The list is the sidebar's Sessions tab, which a fresh browser shows folded.
    const tab = page.getByTestId("sessions-tab-button");
    await tab.waitFor({ timeout: 30_000 });
    if (!(await page.getByTestId("work-overview").isVisible())) await tab.click();
  }, 180_000);
  // The fixture's /init session, which nothing tracks, opened by its id: the page finds and reads its transcript.
  await step("session", "init is analyzing your codebase", () =>
    page.goto(`${base}/projects/${projectId}/session?sessionId=1af7fc5e-8455-4414-9ccd-011d40f70b2a`, { waitUntil: "load" }));
  // A real Claude Code session, started from the project page; the answer is a number the prompt doesn't hold.
  await step("new-session", "391", async () => {
    await page.goto(`${base}/projects/${projectId}/session`, { waitUntil: "load" });
    const box = page.getByPlaceholder(/Type your message/);
    await box.waitFor({ timeout: 30_000 });
    await box.fill("What is 17 times 23? Answer with only the number.");
    await box.press("Shift+Enter");
    await page.waitForURL(/sessionId=/, { timeout: 120_000 });
    await page.getByText("391", { exact: true }).first().waitFor({ timeout: 180_000 });
  });
} finally { await browser.close(); }
if (early.length) console.log(`known race, not counted: ${early.length} answers of 500 from /agent-sessions of a new session`);
if (errors.length) { bad++; console.log(`errors: ${errors.join(" | ")}`); }
process.exit(bad ? 1 : 0);
