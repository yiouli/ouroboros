// Drives the test copy's Discord side as the test Discord user, from the test browser's saved sign-in: in the copy's
// private channel it types /ob-status and opens the blocked build's status from its menu; on the build's status
// message it clicks Open 1 and Staging, and waits for the action view to say the pick went to the session. From the
// status message's copy it opens Details, then Dive in, writes to the session in the private thread and waits for
// its reply, and saves an effort of high in Settings. Saves a screenshot of each step and exits 0 only when every
// step passed. drive-discord.sh wrote the blocked build, and checks the status message and the session afterwards.
// Usage: node .claude/skills/run-command-center/discord.mjs <server id> <channel id> <saved sign-in file> <chrome|chromium> <out dir> <question>
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)(process.env.OB_PLAYWRIGHT);
const [guild, channel, stateFile, browserKind, out, question] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  ...(browserKind === "chrome" ? { channel: "chrome" } : {}),
  env: { ...process.env, TMPDIR: "/tmp" },
});
let failed = false;
try {
  const context = await browser.newContext({ storageState: stateFile, viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  await page.goto(`https://discord.com/channels/${guild}/${channel}`);
  if (/\/login/.test(page.url())) throw new Error(`discord: the test user is signed out (${page.url()}); sign them in again with \`ob browser-login --profile test https://discord.com/login\``);
  const shot = (name) => page.screenshot({ path: `${out}/discord-${name}.png` });
  /** Waits for `locator`, else screenshots the page as `name` and fails with `what`. */
  const expectShown = async (locator, name, what, timeout = 30_000) => {
    try {
      await locator.waitFor({ timeout });
    } catch {
      await shot(name);
      throw new Error(`${what}; see ${out}/discord-${name}.png`);
    }
  };
  const box = page.getByRole("textbox", { name: /^Message/ }).last();
  await expectShown(box, "channel", "discord: the copy's channel showed no message box within 60 s", 60_000);

  // /ob-status, which only the test user sees, then the build's status from its menu.
  await box.click();
  await box.pressSequentially("/ob-status");
  await page.getByRole("option", { name: /\/ob-status/ }).first().click();
  await page.keyboard.press("Enter");
  const overview = page.locator("li", { hasText: "need you" }).filter({ hasText: "Only you can see this" }).last();
  await expectShown(overview, "status", "discord /ob-status: no overview only the test user sees within 30 s");
  await page.waitForTimeout(1_000);
  await shot("status");
  console.log("discord /ob-status: shows the overview, only to the test user");
  // Builds are named after their session, so each entry is tried until the status it opens holds the question.
  const copy = page.locator("li", { hasText: question }).filter({ hasText: "Only you can see this" }).last();
  await overview.getByText("Open a build's status").click();
  const entries = await page.getByRole("option").count();
  await page.keyboard.press("Escape");
  for (let n = 0; n < entries && !(await copy.isVisible()); n++) {
    await overview.getByRole("combobox").or(overview.getByText("Open a build's status")).first().click();
    await page.getByRole("option").nth(n).click();
    await page.waitForTimeout(3_000);
  }
  await expectShown(copy, "status-pick", `discord /ob-status: no entry of the menu showed a status message with "${question}"`, 5_000);
  await shot("status-pick");
  console.log("discord /ob-status: the menu opens the blocked build's status message");

  // The build's status message in the channel: Open 1, then Staging in the action view only the test user sees.
  const card = page.locator("li", { hasText: question }).filter({ hasNotText: "Only you can see this" }).filter({ has: page.getByRole("button", { name: "Open 1" }) }).last();
  await expectShown(card, "card", `discord: no status message with "${question}"`);
  await card.getByRole("button", { name: "Open 1" }).click();
  const staging = page.locator("li", { hasText: "Only you can see this" }).last().getByRole("button", { name: "Staging" });
  await expectShown(staging, "action", "discord Open 1: no action view with Staging within 30 s");
  await shot("action");
  await staging.click();
  // Passing the pick on resumes the session, which can take a few minutes; drive-discord.sh then reads the status message.
  const picked = page.locator("li", { hasText: "Only you can see this" }).getByText("You picked Staging.").last();
  await expectShown(picked, "answered", "discord: the action view doesn't say \"You picked Staging.\" within 180 s", 180_000);
  await shot("answered");
  console.log("discord blocker: Open 1 and Staging passed the pick on to the session");
  // The channel's status message may have scrolled out of the page's list, so its copy from /ob-status, whose
  // buttons act on it, opens Details and Dive in.
  const status = page.locator("li", { hasText: "Only you can see this" }).filter({ has: page.getByRole("button", { name: "Details" }) }).last();

  // The answer redraws the status message, so a click right after it may land on the message being replaced: one more
  // click follows when the first opens nothing.
  const details = page.getByText("Completion criteria").last();
  await status.getByRole("button", { name: "Details" }).click();
  if (!(await details.waitFor({ timeout: 15_000 }).then(() => true, () => false))) await status.getByRole("button", { name: "Details" }).click();
  await expectShown(details, "details", "discord Details: no criteria and activity within 30 s");
  await shot("details");
  console.log("discord Details: shows the build's criteria, tasks and activity");

  // Dive in: a private thread with the session.
  await status.getByRole("button", { name: "Dive in" }).click();
  const link = page.locator("li", { hasText: "Live conversation" }).last().locator(".channelMention");
  await expectShown(link, "dive", "discord Dive in: no link to a live conversation within 60 s", 60_000);
  // The client opens a new private thread's link only once Discord told it the thread is there, so clicks repeat.
  const recap = page.getByText("Recap of the session so far").first();
  for (let n = 0; n < 6 && !(await recap.isVisible()); n++) {
    await link.click();
    await recap.waitFor({ timeout: 5_000 }).catch(() => {});
  }
  await expectShown(recap, "dive-thread", "discord Dive in: the thread shows no recap within 30 s");
  await shot("dive-thread");
  const said = "Reply with the single word PONG and nothing else.";
  const threadBox = page.getByRole("textbox", { name: /^Message/ }).last();
  await threadBox.click();
  await threadBox.pressSequentially(said);
  await page.keyboard.press("Enter");
  await expectShown(page.getByText("PONG", { exact: true }).last(), "dive-reply", "discord Dive in: the session didn't answer PONG in the thread within 180 s", 180_000);
  await page.waitForTimeout(2_000);
  await shot("dive-reply");
  console.log("discord Dive in: a private thread with the session, which answered there");

  // Settings on the thread's status line: effort high.
  // The status line moves under each reply, so the click gets the same one retry as Details.
  const settings = page.locator("li", { hasText: "Only you can see this" }).filter({ has: page.getByRole("button", { name: "Save" }) }).last();
  await page.getByRole("button", { name: "Settings" }).last().click();
  if (!(await settings.waitFor({ timeout: 15_000 }).then(() => true, () => false))) await page.getByRole("button", { name: "Settings" }).last().click();
  await expectShown(settings, "settings", "discord Settings: no settings only the test user sees within 30 s");
  // The view's menus are the three buttons before Save: model, effort and mode.
  const names = await settings.getByRole("button").allInnerTexts();
  await settings.getByRole("button").nth(names.findIndex((n) => n.trim() === "Save") - 2).click();
  await page.getByRole("option", { name: "high", exact: true }).click();
  await shot("settings");
  await settings.getByRole("button", { name: "Save" }).click();
  await expectShown(page.getByText("Effort high").last(), "settings-saved", "discord Settings: the status line doesn't say Effort high within 60 s", 60_000);
  await shot("settings-saved");
  console.log("discord Settings: saved effort high, and the status line says so");
} catch (e) {
  console.log(`FAIL: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
