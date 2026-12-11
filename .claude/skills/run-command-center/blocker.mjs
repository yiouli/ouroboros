// Drives a build's blocker as the test Slack user: on each build's status message in the bot's direct messages it
// clicks Open on the blocker, then Staging in the dialog, and screenshots the dialog right after the
// click, one second after it and ten seconds after it. drive.sh wrote the two builds' work records and reads what the
// supervisor replied. Exits 0 when both clicks were made.
// Usage: node .claude/skills/run-command-center/blocker.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir> <question>...
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [team, dm, stateFile, browserKind, out, ...questions] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  ...(browserKind === "chrome" ? { channel: "chrome" } : {}),
  env: { ...process.env, TMPDIR: "/tmp" },
});
let failed = false;
try {
  const context = await browser.newContext({ storageState: stateFile, viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`https://app.slack.com/client/${team}/${dm}`);
  // Slack's own announcements, such as Slackbot's AI abilities, open over the page for a user who hasn't seen them.
  const gotIt = page.getByRole("button", { name: "Got It" });
  if (await gotIt.waitFor({ timeout: 10_000 }).then(() => true, () => false)) await gotIt.click();
  for (const [i, question] of questions.entries()) {
    const name = `blocker-${i + 1}`;
    // The supervisor posts a build's status message at its next snapshot, once a minute.
    const card = page.locator('[data-qa="message_container"]', { hasText: question }).last();
    try {
      await card.waitFor({ timeout: 180_000 });
    } catch {
      await page.screenshot({ path: `${out}/slack-${name}-card.png` });
      throw new Error(`slack ${name}: no status message with "${question}" within 180 s; see ${out}/slack-${name}-card.png`);
    }
    // Slack's upgrade banner covers the top of the conversation, so the message is brought to its bottom first.
    await card.evaluate((m) => m.scrollIntoView({ block: "end" }));
    await card.getByRole("button", { name: "Open" }).click();
    const option = page.getByRole("dialog").filter({ hasText: question }).getByRole("button", { name: "Staging" });
    try {
      await option.waitFor({ timeout: 30_000 });
    } catch {
      await page.screenshot({ path: `${out}/slack-${name}-open.png` });
      throw new Error(`slack ${name}: Open showed no dialog with "${question}" and Staging within 30 s; see ${out}/slack-${name}-open.png`);
    }
    await option.click();
    await page.screenshot({ path: `${out}/slack-${name}-now.png` });
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/slack-${name}-1s.png` });
    await page.waitForTimeout(9_000);
    await page.screenshot({ path: `${out}/slack-${name}-10s.png` });
    console.log(`slack ${name}: picked "Staging" for "${question}"`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/slack-${name}-card.png` });
  }
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
