// Opens notebooks connected to large buckets in marimo and uses the Remote Storage panel in Google Chrome as a person
// does. It reads only what the page shows, and prints one CHECK line for each item.
//   node drive.mjs <tools folder> <this folder>
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [TOOLS, HERE] = process.argv.slice(2);
const { chromium } = createRequire(join(TOOLS, "x.js"))("playwright-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const need = (ok, why) => { if (!ok) throw new Error(why); };
const until = async (f, seconds = 15) => {
  for (const end = Date.now() + seconds * 1000; ; await sleep(150)) {
    const got = await f();
    if (got || Date.now() > end) return got;
  }
};
const name = (prefix, i, suffix = "") => `${prefix}-${String(i).padStart(4, "0")}${suffix}`;

// ---- S3's stand-in, and one marimo server with a notebook for each connection

const DIR = "/tmp/mo-notebooks", S3 = "http://127.0.0.1:19790", PORT = 19791;
rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
// A notebook runs when it is opened.
writeFileSync(join(DIR, "pyproject.toml"), "[tool.marimo.runtime]\nauto_instantiate = true\n");
const log = openSync("/tmp/mo-servers.log", "w");
const start = (cmd, args, env = {}) => spawn(cmd, args, { cwd: DIR, stdio: ["ignore", log, log], env: { ...process.env, ...env } });
const up = (url) => until(() => fetch(url).then((r) => r.ok, () => false), 60);
const children = [start(join(TOOLS, "s3/bin/moto_server"), ["-p", "19790"])];
await up(S3);
execFileSync(join(TOOLS, "s3/bin/python"), [join(HERE, "seed.py"), S3], { stdio: "inherit" });
children.push(start(join(TOOLS, "app/bin/marimo"), ["edit", DIR, "--headless", "--no-token", "--port", String(PORT), "--skip-update-check"], { S3_STAND_IN: S3 }));
await up(`http://127.0.0.1:${PORT}/health`);
const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox"] });

// ---- The panel

let opened = 0;
class Panel {
  /** Opens a fresh copy of the notebook for one connection, and opens the Remote Storage section of the Files panel. */
  async open(connection) {
    await this.page?.context().close();
    const notebook = join(DIR, `${connection}-${++opened}.py`);
    copyFileSync(join(HERE, "notebook.py"), notebook);
    this.page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
    this.page.setDefaultTimeout(15000);
    // The sidebar as it is for a user who left the Files panel open.
    await this.page.addInitScript(() => localStorage.setItem("marimo:sidebar", '{"isSidebarOpen":true,"selectedPanel":"files"}'));
    await this.page.goto(`http://127.0.0.1:${PORT}/?file=${encodeURIComponent(notebook)}`);
    this.box = this.page.getByPlaceholder(/search entries/i);
    await this.page.getByText("CONNECTED", { exact: true }).waitFor({ timeout: 60000 });
    if (!(await until(() => this.box.isVisible(), 4))) await this.page.getByText(/^remote storage$/i).first().click();
    await this.box.waitFor();
  }
  /** How often each name that matches is shown, as the text of one element. */
  async names(re) {
    const all = await this.page.evaluate(() => {
      const out = [], input = [...document.querySelectorAll("input")].find((i) => /search entries/i.test(i.placeholder));
      const walk = document.createTreeWalker(input.closest("[cmdk-root]") ?? document.body, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode()); ) if (n.parentElement.getClientRects().length) out.push(n.data.trim().replace(/\/$/, ""));
      return out;
    });
    return all.filter((t) => re.test(t));
  }
  async shows(text) { return (await this.names(/./)).some((t) => t === text || t.endsWith(`/${text}`)); }
  row(text) { return this.page.locator("[cmdk-item]").filter({ has: this.page.getByText(text, { exact: true }) }).first(); }
  async expand(folder) { await this.row(folder).waitFor(); await this.row(folder).click(); }
  /** The control that asks for more entries, whatever its exact words. */
  more() {
    return this.page.locator("button, [role=button], [cmdk-item], a").filter({ hasText: /\b(load|show|fetch|view|see|get)\b.*\b(more|next|rest|remaining|all)\b|^\s*(more|next( page)?)\b/i, visible: true });
  }
  /** Of those, the one that belongs to the rows that match: the first one after them. */
  async moreAfter(re) {
    const controls = this.more(), rows = await this.page.locator("[cmdk-item]").filter({ hasText: re }).last().elementHandle({ timeout: 2000 }).catch(() => null);
    for (let i = 0, n = await controls.count(); rows && i < n; i++)
      if (await controls.nth(i).evaluate((c, row) => !!(row.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING), rows)) return controls.nth(i);
    return controls.last();
  }
  count(re) { return this.names(re).then((n) => n.length); }
  /** Asks for more, by the control or by scrolling to the end, until `done` or nothing more comes. */
  async loadAll(re, done = async () => false, most = 60) {
    for (let i = 0, idle = 0; i < most && idle < 2; i++) {
      if (await done()) return;
      const before = await this.count(re), control = await this.moreAfter(re);
      if (await control.isVisible().catch(() => false)) await control.click({ timeout: 5000 }).catch(() => {});
      else await this.page.locator("[cmdk-item]").last().scrollIntoViewIfNeeded().catch(() => {});
      const grew = await until(async () => (await this.count(re)) > before, (await control.isVisible().catch(() => false)) ? 15 : 2);
      idle = grew ? 0 : idle + 1;
    }
  }
  async close() { await this.page?.context().close(); }
}

async function item(id, f, connection) {
  let p, why;
  for (let i = 0; i < (connection ? 2 : 1); i++) {
    try {
      p = new Panel();
      if (connection) await p.open(connection);
      await f(p);
      why = null;
      break;
    } catch (e) {
      why = String(e.message).split("\n")[0].slice(0, 500);
      await p?.page.screenshot({ path: `/tmp/mo-${id}.png` }).catch(() => {});
    } finally { await p?.close().catch(() => {}); p = null; }
  }
  console.log(`CHECK ${id} ${why === null ? "pass" : `fail ${why}`}`);
}

/** Every one of the `n` names is there, and none twice. */
async function complete(p, prefix, n, suffix = "") {
  const seen = await p.names(new RegExp(`^${prefix}-\\d{4}${suffix.replace(".", "\\.")}$`)), set = new Set(seen);
  const missing = Array.from({ length: n }, (_, i) => name(prefix, i + 1, suffix)).filter((x) => !set.has(x));
  need(!missing.length, `${missing.length} of ${n} entries are never shown, such as ${missing.at(-1)}`);
  need(seen.length === set.size, `${seen.length - set.size} entries are shown more than once`);
}

/** The root, or the folder when one is given, can be loaded to its last entry, each entry once. */
async function reach(p, prefix, n, { suffix = "", folder } = {}) {
  if (folder) await p.expand(folder);
  const re = new RegExp(`^${prefix}-\\d{4}`);
  need(await until(() => p.count(re)), `the panel shows no ${prefix} entries`);
  await sleep(1000);
  await p.loadAll(re);
  await complete(p, prefix, n, suffix);
}

await item("s3-root", (p) => reach(p, "area", 400), "wide");
await item("s3-folder", (p) => reach(p, "day", 400, { suffix: ".csv", folder: "daily" }), "deep");
await item("fsspec", async (p) => {
  await reach(p, "file", 400, { suffix: ".txt", folder: "many" });
  await p.row("many").click();
  await reach(p, "zone", 400);
}, "memory");
await item("thousands", (p) => reach(p, "order", 2300), "huge");

await item("ends", async (p) => {
  const size = async (n) => {
    await p.expand(`exact-${n}`);
    const re = new RegExp(`^e${n}-\\d{4}`);
    need(await until(() => p.count(re)), `folder exact-${n} shows nothing`);
    await sleep(1000);
    return p.count(re);
  };
  // The root itself has more than one page, so its own control is counted out.
  const root = await p.more().count();
  const page = await size(1000);
  await p.row("exact-1000").click();
  need(await size(50) === 50, "a folder of 50 files is not shown whole");
  need(await p.more().count() <= root, "a folder of 50 files, all of them shown, still offers more");
  await p.row("exact-50").click();
  if (![100, 150, 200, 250, 300, 500].includes(page)) return console.log(`(first page has ${page} entries: no folder of that exact size)`);
  await size(page);
  need(await p.more().count() <= root, `a folder of exactly ${page} files, all of them shown, still offers more`);
}, "memory");

await item("double-click", async (p) => {
  await p.expand("daily");
  const re = /^day-\d{4}/;
  need(await until(() => p.count(re)), "the folder shows nothing");
  await sleep(1000);
  await p.page.route(/\/api\/storage\//, async (r) => { await sleep(700); await r.continue(); });
  const control = await p.moreAfter(re);
  if (await control.isVisible()) await control.evaluate((el) => { el.click(); el.click(); });
  await sleep(3000);
  await p.loadAll(re);
  await complete(p, "day", 400, ".csv");
}, "deep");

/**
 * Types each way a person would look for one of `targets`, and then either presses Enter or clicks what the panel offers,
 * at most three times, until it shows. Each try starts from a fresh page.
 */
async function search(p, connection, queries, ...targets) {
  const found = () => until(async () => { for (const t of targets) if (await p.shows(t)) return true; }, 6);
  for (const [query, folder] of queries)
    for (const enter of [true, false]) {
      await p.open(connection);
      if (folder) { await p.expand(folder); await sleep(1500); }
      await p.box.pressSequentially(query, { delay: 20 });
      if (await found()) return;
      if (enter) await p.box.press("Enter");
      if (enter && await found()) return;
      for (let i = 0; i < 3; i++) {
        const button = p.page.locator("[cmdk-root]").locator("button, [role=button], [cmdk-item], a").filter({ hasText: /\b(search|continue|more|all|everywhere|remote|find)\b/i, visible: true }).last();
        if (!(await button.isVisible().catch(() => false))) break;
        await button.click({ timeout: 3000 }).catch(() => {});
        if (await found()) return;
      }
    }
  throw new Error(`none of these searches show ${targets[0]}: ${queries.map(([q, folder]) => `"${q}"${folder ? " with the folder open" : ""}`).join(", ")}`);
}
await item("search-in-folder", (p) => search(p, "lookup", [["daily/day-0900"], ["day-0900"], ["day-0900", "daily"]], "day-0900.csv"));
await item("search-folder", (p) => search(p, "lookup", [["order-1400"], ["order-1400/"]], "order-1400", "item-1400.csv"));

await browser.close();
for (const c of children) c.kill();
process.exit(0);
