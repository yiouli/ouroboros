// Answers a build's blocker as the test Slack user, the two ways besides an option: `dialog` opens the blocker from
// the status message that shows <question> and sends <text> from "Tell the session"; `thread` replies <text> in that
// status message's thread. Screenshots the result as slack-<name>.png. drive.sh checks what the session got.
// Usage: node .claude/skills/run-command-center/replies.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir> <dialog|thread> <name> <question> <text>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [team, dm, stateFile, browserKind, out, how, name, question, text] = process.argv.slice(2);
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
  const gotIt = page.getByRole("button", { name: "Got It" });
  if (await gotIt.waitFor({ timeout: 10_000 }).then(() => true, () => false)) await gotIt.click();
  // The status message shows the blocker's question once the supervisor's next snapshot read it, within a minute.
  const card = page.locator('[data-qa="message_container"]', { hasText: question }).last();
  // Slack's web client may keep showing a message as it was before an edit, and may unmount it as its list
  // re-renders, so the page is reloaded until the message is shown and scrolled to.
  const shown = async () => {
    for (let i = 0; i < 6; i++) {
      const ok = await card
        .waitFor({ timeout: 30_000 })
        .then(() => card.scrollIntoViewIfNeeded({ timeout: 10_000 }))
        .then(() => true, () => false);
      if (ok) return;
      await page.reload();
    }
    throw new Error("not shown");
  };
  try {
    await shown();
  } catch {
    await page.screenshot({ path: `${out}/slack-${name}.png` });
    throw new Error(`slack ${name}: no status message with "${question}" within 180 s; see ${out}/slack-${name}.png`);
  }
  if (how === "dialog") {
    await card.getByRole("button", { name: "Open" }).click();
    const dialog = page.getByRole("dialog").filter({ hasText: question });
    const box = dialog.getByRole("textbox");
    await box.waitFor({ timeout: 30_000 });
    await box.fill(text);
    await dialog.getByRole("button", { name: "Send" }).click();
  } else {
    // A message with replies opens its thread from its reply count; one without, from the hover menu.
    const count = card.locator('[data-qa="reply_bar_count"]');
    if (await count.count()) await count.first().click();
    else {
      await card.hover();
      await card.getByRole("button", { name: /Reply in thread/ }).click();
    }
    const composer = page.locator('[data-qa="threads_flexpane"] [contenteditable="true"]').first();
    try {
      await composer.waitFor({ timeout: 30_000 });
    } catch {
      await page.screenshot({ path: `${out}/slack-${name}.png` });
      throw new Error(`slack ${name}: the status message's thread didn't open; see ${out}/slack-${name}.png`);
    }
    await composer.click();
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
  }
  await page.waitForTimeout(10_000);
  await page.screenshot({ path: `${out}/slack-${name}.png` });
  console.log(`slack ${name}: sent "${text}" by ${how} for "${question}"`);
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
