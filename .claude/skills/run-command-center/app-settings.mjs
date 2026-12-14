// The test Slack user's side of the app settings step (drive.sh --app-settings): in the thread of the copy's message
// asking for the Slack CLI's login, replies a wrong code and waits for a fresh ticket, then sends that ticket's
// /slackauthticket command, confirms it, reads the code Slack shows, replies it in the thread and waits for the copy's
// answer on the push. Prints `pushed <the copy's answer>` and exits 0 only when the copy said it pushed the settings.
// Usage: node .claude/skills/run-command-center/app-settings.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir> <message ts>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
// ob's own Playwright (`ob browser-state --profile test --module`), never the project's dependencies.
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [team, dm, stateFile, browserKind, out, root] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  ...(browserKind === "chrome" ? { channel: "chrome" } : {}),
  env: { ...process.env, TMPDIR: "/tmp" },
});
let failed = false;
try {
  const context = await browser.newContext({ storageState: stateFile, viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`https://app.slack.com/client/${team}/${dm}/thread/${dm}-${root}`);
  if (/signin|sign_in|workspace-signin/.test(page.url())) throw new Error(`slack: the test user is signed out (${page.url()}); sign them in again with \`ob browser-login --profile test https://app.slack.com\``);
  const gotIt = page.getByRole("button", { name: "Got It" });
  if (await gotIt.waitFor({ timeout: 5_000 }).then(() => true, () => false)) await gotIt.click();
  const thread = page.locator('[data-qa="threads_flexpane"]');
  const threadBox = thread.getByRole("textbox").last();
  const mainBox = page.getByRole("textbox", { name: /message/i }).first();
  await threadBox.waitFor({ timeout: 90_000 });
  await page.screenshot({ path: `${out}/slack-app-settings-ask.png` });
  const say = async (box, text) => {
    await box.click();
    await box.pressSequentially(text);
    await page.keyboard.press("Enter");
  };
  // The thread's text once it holds `pattern`, within `ms`.
  const waitThread = async (pattern, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const text = await thread.innerText().catch(() => "");
      const m = pattern.exec(text);
      if (m) return m;
      await page.waitForTimeout(2_000);
    }
    await page.screenshot({ path: `${out}/slack-app-settings-thread.png` });
    throw new Error(`app settings: ${what} within ${ms / 1000} s; see ${out}/slack-app-settings-thread.png`);
  };
  await say(threadBox, "000000");
  const fresh = await waitThread(/wasn.t accepted[\s\S]*?\/slackauthticket (\S+?)`?\s/, 120_000, "no \"wasn't accepted\" answer with a fresh ticket");
  const ticket = fresh[1].replace(/`/g, "");
  console.log(`wrong code: the copy answered with a fresh ticket ${ticket.slice(0, 8)}…`);
  await page.screenshot({ path: `${out}/slack-app-settings-wrong-code.png` });
  await say(mainBox, `/slackauthticket ${ticket}`);
  const confirm = page.getByRole("dialog", { name: "Slack CLI Authentication" }).getByRole("button", { name: "Confirm" });
  await confirm.waitFor({ timeout: 30_000 });
  await confirm.click();
  const codeDialog = page.getByRole("dialog", { name: "Submit Challenge Code" });
  await codeDialog.waitFor({ timeout: 30_000 });
  const code = /authorization\.[\s\S]*?\n\s*(\S+)\s*$/m.exec(await codeDialog.innerText())?.[1];
  if (!code) throw new Error(`app settings: no code in Slack's dialog: ${await codeDialog.innerText()}`);
  await codeDialog.getByLabel("Close").click();
  await say(threadBox, code);
  const done = await waitThread(/(Signed in\. Pushed the app settings[^\n]*|Signed in, but the app settings push failed[^\n]*)/, 180_000, "no answer on the push");
  await page.waitForTimeout(1_000);
  await page.screenshot({ path: `${out}/slack-app-settings-thread.png` });
  if (!done[1].startsWith("Signed in. Pushed")) throw new Error(`app settings: ${done[1]}`);
  console.log(`pushed ${done[1]}`);
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
