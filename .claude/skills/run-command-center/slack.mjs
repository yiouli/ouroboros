// Drives the test copy's Slack side as the test Slack user, in headless Chromium signed in from the test browser's
// saved sign-in (ob browser-state --profile test): opens the bot's direct messages, asks the supervisor how the work
// is going, waits for the Open status dashboard button it answers with, clicks it and waits for the overview's modal.
// Saves a screenshot of each step and exits 0 only when every step passed.
// Usage: node .claude/skills/run-command-center/slack.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
// ob's own Playwright (`ob browser-state --profile test --module`), never the project's dependencies.
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [team, dm, stateFile, browserKind, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
// Google Chrome when the machine has it: Slack treats Playwright's bundled Chromium as a bot. Chrome aborts when its
// socket's path under TMPDIR is longer than a Unix socket allows, so it gets /tmp.
const browser = await chromium.launch({
  ...(browserKind === "chrome" ? { channel: "chrome" } : {}),
  env: { ...process.env, TMPDIR: "/tmp" },
});
let failed = false;
try {
  const context = await browser.newContext({ storageState: stateFile, viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`https://app.slack.com/client/${team}/${dm}`);
  if (/signin|sign_in|workspace-signin/.test(page.url())) throw new Error(`slack: the test user is signed out (${page.url()}); sign them in again with \`ob browser-login --profile test https://app.slack.com\``);
  // Slack's own announcements, such as Slackbot's AI abilities, open over the page for a user who hasn't seen them.
  const gotIt = page.getByRole("button", { name: "Got It" });
  if (await gotIt.waitFor({ timeout: 5_000 }).then(() => true, () => false)) await gotIt.click();
  const box = page.getByRole("textbox", { name: /message/i }).last();
  await box.waitFor({ timeout: 90_000 });
  await page.screenshot({ path: `${out}/slack-dm.png` });
  // The conversation keeps earlier runs' messages, so the check waits for one more button than it held before.
  const button = page.getByRole("button", { name: "Open status dashboard" });
  const buttons = await button.count();
  await box.click();
  await box.pressSequentially("How is the work going?");
  await page.keyboard.press("Enter");
  try {
    await page.waitForFunction((n) => [...document.querySelectorAll("button")].filter((b) => b.innerText.trim() === "Open status dashboard").length > n, buttons, { timeout: 180_000 });
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/slack-overview.png` });
    console.log('slack overview: sees a new "Open status dashboard" button');
  } catch {
    await page.screenshot({ path: `${out}/slack-overview.png` });
    throw new Error(`slack overview: no new "Open status dashboard" button within 180 s; see ${out}/slack-overview.png`);
  }
  await button.last().click();
  const modal = page.getByRole("dialog").filter({ hasText: "Work overview" });
  try {
    await modal.waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/slack-dashboard.png` });
    console.log('slack dashboard: the button opens the "Work overview" modal');
  } catch {
    await page.screenshot({ path: `${out}/slack-dashboard.png` });
    throw new Error(`slack dashboard: no "Work overview" modal within 30 s of the click; see ${out}/slack-dashboard.png`);
  }
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
