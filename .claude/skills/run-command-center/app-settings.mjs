// The test Slack user's side of the app settings step (drive.sh --app-settings), in headless Chrome from the test
// browser's saved sign-in. Two modes:
//   say <text>: sends <text> as a new top-level message in the bot's direct messages.
//   login <message ts> [wrong-first]: in the thread of <message ts>, optionally replies a wrong code and waits for a
//     fresh ticket, then sends the thread's latest /slackauthticket command, confirms it, reads the code Slack shows,
//     replies it in the thread and waits for the copy's answer. Prints `signed in <the answer>` and exits 0 only when
//     the copy said it signed in.
// Usage: node .claude/skills/run-command-center/app-settings.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir> <shot name> say <text>
//        node .claude/skills/run-command-center/app-settings.mjs <team id> <direct-message channel id> <saved sign-in file> <chrome|chromium> <out dir> <shot name> login <message ts> [wrong-first]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
// ob's own Playwright (`ob browser-state --profile test --module`), never the project's dependencies.
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [team, dm, stateFile, browserKind, out, shot, mode, arg, extra] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  ...(browserKind === "chrome" ? { channel: "chrome" } : {}),
  env: { ...process.env, TMPDIR: "/tmp" },
});
let failed = false;
try {
  const context = await browser.newContext({ storageState: stateFile, viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(mode === "login" ? `https://app.slack.com/client/${team}/${dm}/thread/${dm}-${arg}` : `https://app.slack.com/client/${team}/${dm}`);
  if (/signin|sign_in|workspace-signin/.test(page.url())) throw new Error(`slack: the test user is signed out (${page.url()}); sign them in again with \`ob browser-login --profile test https://app.slack.com\``);
  const gotIt = page.getByRole("button", { name: "Got It" });
  if (await gotIt.waitFor({ timeout: 5_000 }).then(() => true, () => false)) await gotIt.click();
  const mainBox = page.getByRole("textbox", { name: /message/i }).first();
  const say = async (box, text) => {
    await box.click();
    await box.pressSequentially(text);
    await page.keyboard.press("Enter");
  };
  if (mode === "say") {
    await mainBox.waitFor({ timeout: 90_000 });
    await say(mainBox, arg);
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: `${out}/${shot}.png` });
    console.log(`said: ${arg}`);
  } else {
    const thread = page.locator('[data-qa="threads_flexpane"]');
    const threadBox = thread.getByRole("textbox").last();
    await threadBox.waitFor({ timeout: 90_000 });
    const TICKET = /\/slackauthticket (\S+?)`?\s/g;
    const matches = async (pattern) => [...(await thread.innerText().catch(() => "")).matchAll(pattern)];
    // The last match of `pattern` once the thread holds more than `seen` of them, within `ms`.
    const waitThread = async (pattern, seen, ms, what) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const all = await matches(pattern);
        if (all.length > seen) return all.at(-1);
        await page.waitForTimeout(2_000);
      }
      await page.screenshot({ path: `${out}/${shot}.png` });
      throw new Error(`app settings: ${what} within ${ms / 1000} s; see ${out}/${shot}.png`);
    };
    let ticket = (await waitThread(TICKET, 0, 240_000, "no /slackauthticket command in the thread"))[1];
    await page.screenshot({ path: `${out}/${shot}-ticket.png` });
    if (extra === "wrong-first") {
      const before = (await matches(TICKET)).length;
      await say(threadBox, "000000");
      await waitThread(/wasn.t accepted/g, 0, 120_000, "no \"wasn't accepted\" answer");
      ticket = (await waitThread(TICKET, before, 30_000, "no fresh ticket after the wrong code"))[1];
      console.log(`wrong code: the copy answered with a fresh ticket ${ticket.slice(0, 8)}…`);
      await page.screenshot({ path: `${out}/${shot}-wrong-code.png` });
    }
    ticket = ticket.replace(/`/g, "");
    console.log(`ticket in the thread: ${ticket.slice(0, 8)}…`);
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
    const done = await waitThread(/(Signed in[.,][^\n]*)/g, 0, 240_000, "no answer on the login");
    await page.waitForTimeout(1_000);
    await page.screenshot({ path: `${out}/${shot}.png` });
    if (!/^Signed in\. /.test(done[1])) throw new Error(`app settings: ${done[1]}`);
    console.log(`signed in ${done[1]}`);
  }
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
