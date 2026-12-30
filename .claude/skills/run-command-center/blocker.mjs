// Drives a build's blocker as the test Slack user. The first build's blocker is answered from the status dashboard:
// it opens the dashboard, clicks Open on the blocker there and Staging in the dialog on top, closes the dialog back to
// the dashboard, then opens Details and Dive in from it and closes each back to the dashboard. Every other build's
// blocker is answered on its status message in the bot's direct messages: Open, then Staging in the dialog. Each
// pick is screenshotted right after the click, one second after it and ten seconds after it. drive.sh wrote the
// builds' work records and reads what the supervisor replied. Exits 0 when every step was made.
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
  const shot = (name) => page.screenshot({ path: `${out}/slack-${name}.png` });
  /** Waits for `locator`, else screenshots the page as `name` and fails with `what`. */
  const expectShown = async (locator, name, what, timeout = 30_000) => {
    try {
      await locator.waitFor({ timeout });
    } catch {
      await shot(name);
      throw new Error(`${what}; see ${out}/slack-${name}.png`);
    }
  };
  /** Clicks Staging in the action dialog, screenshotting the dialog now, a second later and ten seconds later. */
  const pickStaging = async (name, question) => {
    const option = page.getByRole("dialog").filter({ hasText: question }).getByRole("button", { name: "Staging" });
    await expectShown(option, `${name}-open`, `slack ${name}: Open showed no dialog with "${question}" and Staging within 30 s`);
    await shot(`${name}-dialog`);
    await option.click();
    await shot(`${name}-now`);
    await page.waitForTimeout(1_000);
    await shot(`${name}-1s`);
    await page.waitForTimeout(9_000);
    await shot(`${name}-10s`);
    console.log(`slack ${name}: picked "Staging" for "${question}"`);
  };
  const dashboard = page.getByRole("dialog").filter({ hasText: "Work overview" });
  /** Clicks Close on the dialog on top, which Slack draws as the button back to the dialog under it, and expects the dashboard. */
  const backToDashboard = async (name) => {
    await page.getByRole("dialog").last().locator('[data-qa="wizard_modal_back"]').click();
    await expectShown(dashboard, name, `slack ${name}: closing the dialog didn't show the dashboard again`, 10_000);
    await page.waitForTimeout(1_000);
    await shot(name);
  };
  for (const [i, question] of questions.entries()) {
    const name = `blocker-${i + 1}`;
    // The supervisor posts a build's status message at its next snapshot, once a minute.
    const card = page.locator('[data-qa="message_container"]', { hasText: question }).last();
    await expectShown(card, `${name}-card`, `slack ${name}: no status message with "${question}" within 180 s`, 180_000);
    // Slack's upgrade banner covers the top of the conversation, so the message is brought to its bottom first.
    await card.evaluate((m) => m.scrollIntoView({ block: "end" }));
    if (i > 0) {
      await card.getByRole("button", { name: "Open" }).click();
      await pickStaging(name, question);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(1_000);
      await shot(`${name}-card`);
      continue;
    }
    await shot(`${name}-message`);
    // drive.sh had the bot post an Open status dashboard button under the status messages.
    const open = page.getByRole("button", { name: "Open status dashboard" }).last();
    await open.scrollIntoViewIfNeeded();
    await open.click();
    // The dashboard names each build's blocks after its status message, `<channel>/<ts>~<n>`, so its buttons are found by that name.
    // Slack marks a block's buttons with its id, not the block itself: the blocker's Open is the nearest button to its text.
    const blocker = dashboard.getByText(question).first();
    await expectShown(blocker, "dashboard-cards", `slack dashboard: no "Work overview" with "${question}" within 30 s`);
    const prefix = await blocker.evaluate((el) => {
      for (let at = el; at !== null; at = at.parentElement) {
        const id = at.querySelector("button[data-qa-block-id]")?.getAttribute("data-qa-block-id");
        if (id) return `${id.split("~")[0]}~`;
      }
      return "none~";
    });
    const button = (action) => dashboard.locator(`button[data-qa-action-id="${action}"][data-qa-block-id^="${prefix}"]`);
    await page.waitForTimeout(1_000);
    await shot("dashboard-cards");
    console.log(`slack dashboard: shows build ${i + 1}'s status message with its blocker "${question}"`);
    await button("cc_action_open").click();
    await pickStaging(name, question);
    await backToDashboard("dashboard-back");
    const answered = dashboard.getByText("Resolving: you answered “Staging”");
    await expectShown(answered, "dashboard-answered", "slack dashboard: no \"Resolving: you answered “Staging”\" on the dashboard within 30 s");
    await shot("dashboard-answered");
    console.log('slack dashboard: Close on the dialog shows the dashboard again, with the blocker "Resolving: you answered “Staging”"');
    await button("cc_activity").click();
    await expectShown(page.getByRole("dialog").filter({ hasText: "Completion criteria" }), "dashboard-details", "slack dashboard: Details showed no dialog within 30 s");
    await shot("dashboard-details");
    await backToDashboard("dashboard-after-details");
    console.log("slack dashboard: Details opens on top of the dashboard, and Close returns to it");
    await button("cc_dive").click();
    await expectShown(page.getByRole("dialog").filter({ hasText: "Live conversation" }), "dashboard-dive", "slack dashboard: Dive in showed no live conversation within 30 s");
    await page.waitForTimeout(2_000);
    await shot("dashboard-dive");
    await backToDashboard("dashboard-after-dive");
    console.log("slack dashboard: Dive in opens on top of the dashboard, and Close returns to it");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1_000);
    await shot(`${name}-card`);
  }
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
