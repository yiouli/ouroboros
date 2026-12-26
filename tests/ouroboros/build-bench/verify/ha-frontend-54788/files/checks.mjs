// Drives the built app in Chrome the way a person does: types in the search box, picks from the sort and group menus,
// ticks filters, follows links, goes Back, and reads the address bar and the rows on the page. Prints a CHECK line per item.
//   node checks.mjs <dist folder> [item id]...
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";

const [dist, ...only] = process.argv.slice(2);
const { chromium } = createRequire(join(process.cwd(), "package.json"))("@playwright/test");
const TYPES = { ".js": "text/javascript", ".json": "application/json", ".html": "text/html", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".css": "text/css" };
const server = createServer((req, res) => {
  let f = join(dist, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!existsSync(f) || statSync(f).isDirectory()) {
    if (extname(f) && !/\/config\/|\/marketplace\//.test(f)) { res.writeHead(404).end(); return; }
    f = join(dist, "index.html");
  }
  res.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" }).end(readFileSync(f));
});
await new Promise((r) => server.listen(0, r));
const ORIGIN = `http://localhost:${server.address().port}`;
const browser = await chromium.launch();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Asks again until the answer is right or the time is up, and gives the last answer. */
async function until(ask, right, ms = 6000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const got = await ask().catch((e) => `(${String(e.message).split("\n")[0]})`);
    if (right(got) || Date.now() > end) return got;
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => (Array.isArray(a) ? [...a].sort() : a);
class Wrong extends Error {}
const must = (ok, why) => { if (!ok) throw new Wrong(why); };

/** A browser of its own, with nothing stored, on one page of the app. */
class Tab {
  static async open(path, { names = ["Alder", "Birch", "Cedar", "Dogwood"], tails, init } = {}) {
    const t = new Tab();
    t.names = names;
    t.tails = tails;
    t.context = await browser.newContext({ viewport: { width: 1700, height: 2400 }, locale: "en-US" });
    t.context.setDefaultTimeout(8000);
    t.page = await t.context.newPage();
    // Every write to the URL that is not a navigation, with its time
    await t.page.addInitScript(() => {
      window.recorderInfoProm = Promise.resolve({ migration_in_progress: false, migration_is_live: false }); // or the app waits for a database
      window.__writes = [];
      const { replaceState } = history;
      history.replaceState = function (...args) { replaceState.apply(this, args); window.__writes.push([performance.now(), location.search]); };
    });
    if (init) await t.page.addInitScript(init);
    await t.load(path);
    return t;
  }
  async load(path) { await this.page.goto(ORIGIN + path); await this.ready(); }
  async ready() { await this.page.locator("ha-data-table, ha-input-search, ha-marketplace-discover").first().waitFor({ timeout: 20000 }); await sleep(700); }
  /** Follows a link inside the app, as a click on one does. */
  async follow(path) {
    await this.page.evaluate((href) => { const a = document.createElement("a"); a.href = href; document.body.append(a); a.click(); a.remove(); }, path);
    await sleep(900);
  }
  async back() { await this.page.goBack(); await sleep(900); }
  params() { return new URL(this.page.url()).searchParams; }
  where() { const u = new URL(this.page.url()); return decodeURIComponent(u.pathname + u.search); }
  param(key, right, ms) { return until(async () => this.params().get(key), typeof right === "function" ? right : (v) => v === right, ms); }
  /** The names of the page's rows from top to bottom. A row with none of the known names is "?"; with `tails`, on a page that
   *  has rows of other data too, only the rows whose name goes on with the tail count. */
  rows() {
    return this.page.locator("ha-data-table").first().evaluate((table, { names, tails }) => [...table.shadowRoot.querySelectorAll(".mdc-data-table__row[role=row]:not(.sticky-group-header)")]
      .filter((r) => r.getBoundingClientRect().height && !r.querySelector(".group-header") && !(r.querySelectorAll("[role=cell]").length === 1 && r.querySelector(".grows.center")))
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map((r) => names.find((n) => r.textContent.toLowerCase().includes(n.toLowerCase() + (tails?.[n] ?? ""))) ?? "?")
      .filter((n) => !tails || n !== "?"), { names: this.names, tails: this.tails });
  }
  async shows(want, what, { order = false } = {}) {
    const got = await until(() => this.rows(), (g) => same(order ? g : sorted(g), order ? want : sorted(want)));
    must(same(order ? got : sorted(got), order ? want : sorted(want)), `${what}: shows ${short(got)} instead of ${want.join(", ") || "no rows"} at ${this.where()}`);
  }
  async known(want, what) {
    const got = await until(async () => (await this.rows()).filter((n) => n !== "?"), (g) => same(sorted(g), sorted(want)));
    must(same(sorted(got), sorted(want)), `${what}: shows ${short(got)} instead of ${want.join(", ")} at ${this.where()}`);
  }
  /** The logs page's list shows only the messages of `want`. */
  async logs(want, what) {
    const got = await until(async () => { const text = (await this.page.locator("system-log-card ha-list-item").allTextContents()).join(); return ["Alder sensor", "Birch light"].filter((m) => text.includes(m)).map((m) => m.split(" ")[0]); }, (g) => same(g, want));
    must(same(got, want), `${what}: shows the messages of ${short(got)} instead of ${want.join(", ")} at ${this.where()}`);
  }
  groups() {
    return this.page.locator("ha-data-table").first().evaluate((t) => [...t.shadowRoot.querySelectorAll(".mdc-data-table__row:not(.sticky-group-header) .group-header")].map((h) => h.textContent.trim()));
  }
  box() { const all = this.page.locator("ha-input-search input:visible"); return (/\/logs\b/.test(this.page.url()) ? all.and(this.page.getByPlaceholder(/logs/i)) : all).first(); }
  async search(text, delay = 40) { await this.box().click(); await this.box().fill(""); if (text) await this.box().pressSequentially(text, { delay }); }
  async menu(chip, item) {
    await this.page.locator("ha-assist-chip:visible").filter({ hasText: chip }).first().click();
    await this.page.locator("ha-dropdown-item:visible").filter({ hasText: item }).first().click();
    await sleep(150);
    await this.page.keyboard.press("Escape");
    await sleep(250);
  }
  /** Sorts by a column, a second pick of the same column turns the order around. */
  async sort(column, direction) {
    const order = () => this.page.locator("ha-data-table").first().evaluate((t) => t.sortDirection);
    await this.menu(/^\s*Sort by/, column);
    if ((await order()) !== direction) await this.menu(/^\s*Sort by/, column);
    must((await order()) === direction, `cannot sort ${column} ${direction} in the page's own menu`);
  }
  async group(column) { await this.menu(/^\s*Group by/, column); }
  /** Opens the filter pane and ticks options of one filter. */
  async filter(tag, options) {
    const f = this.page.locator(tag).first();
    if (!(await f.isVisible())) await this.page.locator("ha-assist-chip:visible, ha-filter-pane-chip:visible").filter({ hasText: /^\s*Filters/ }).first().click();
    await f.waitFor({ state: "visible" });
    if (!(await f.evaluate((e) => e.expanded))) { await f.locator("ha-expansion-panel").first().locator(".header").first().click(); await sleep(600); }
    for (const o of options) { await this.press(f, o); await sleep(300); }
  }
  /** Clicks on a text inside an element, whatever kind of list item holds it. */
  async press(inside, text) {
    const find = () => inside.evaluate((root, wanted) => {
      const right = new RegExp(`^\\s*${wanted}\\s*$`), walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE && right.test(node.data)) {
          node.parentElement?.scrollIntoViewIfNeeded?.();
          const range = document.createRange(); range.selectNodeContents(node);
          const b = range.getBoundingClientRect();
          if (b.width && b.height) return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
        }
        for (const child of [...(node.shadowRoot?.childNodes ?? []), ...node.childNodes]) { const at = walk(child); if (at) return at; }
        return null;
      };
      return walk(root);
    }, text);
    const at = await until(find, (v) => v?.x !== undefined);
    must(at?.x !== undefined, `the filter does not offer ${text}`);
    await this.page.mouse.click(at.x, at.y);
  }
  close() { return this.context.close(); }
}
const short = (v) => (Array.isArray(v) ? (v.length > 8 ? `${v.length} rows` : v.join(", ") || "no rows") : String(v));

/** Runs steps in tabs that are closed afterwards. */
async function using(path, opt, steps) {
  const t = await Tab.open(path, opt);
  try { return await steps(t); } finally { await t.close(); }
}

// ── The pages ──────────────────────────────────────────────────────────────────────────────────────────────────────
// `search` leaves the rows of `want`, sorting by `sort` puts them in the order of `want`, which is not their order before.
const BA = ["Birch", "Alder"], THINGS = { Alder: " widget", Birch: " widget", Cedar: " probe", Dogwood: " none" };
const PAGES = {
  entities: { path: "/config/entities", tails: THINGS, search: "widget", want: BA, sort: [/^\s*Entity\s*$/, "desc"], group: /^\s*Integration/ },
  helpers: { path: "/config/helpers", search: "routine", want: BA, sort: [/^\s*Type/, "asc"], group: /^\s*Type/ },
  devices: { path: "/config/devices/dashboard", search: "widget", want: BA, sort: [/^\s*Manufacturer/, "asc"], group: /^\s*Manufacturer/ },
  automations: { path: "/config/automation/dashboard", search: "routine", want: BA, sort: [/^\s*Last triggered/, "desc"], group: /^\s*Area/ },
  scripts: { path: "/config/script/dashboard", search: "routine", want: BA, sort: [/^\s*Name/, "desc"], group: /^\s*Area/ },
  scenes: { path: "/config/scene/dashboard", search: "routine", want: BA, sort: [/^\s*Last activated/, "desc"], group: /^\s*Area/ },
  blueprints: { path: "/config/blueprint/dashboard", search: "plan", want: BA, sort: [/^\s*Name/, "desc"], group: /^\s*Type/ },
  labels: { path: "/config/labels", names: ["Vacation", "Night", "Guests"], search: "g", want: ["Night", "Guests"], sort: [/^\s*Created/, "asc"] },
  tags: { path: "/config/tags", search: "tag", want: BA, sort: [/^\s*Last scanned/, "asc"] },
  users: { path: "/config/users", search: "person", want: BA, sort: [/^\s*Username/, "asc"], group: /^\s*Group/ },
  dashboards: { path: "/config/lovelace/dashboards", search: "board", want: BA, sort: [/^\s*Title/, "desc"], group: /^\s*Type/ },
  resources: { path: "/config/lovelace/resources", search: "card", want: BA, sort: [/^\s*URL/i, "desc"] },
  backups: { path: "/config/backup/backups", search: "archive", want: BA, sort: [/^\s*Backup name/, "desc"], group: /^\s*Type/ },
  credentials: { path: "/config/application_credentials", search: "credential", want: BA, sort: [/^\s*Integration/, "asc"] },
  hardware: { path: "/config/hardware/all", search: "port", want: BA, sort: [/^\s*Subsystem/, "asc"] },
  expose: { path: "/config/voice-assistants/expose", search: "widget", want: BA, sort: [/^\s*Name/, "desc"], group: /^\s*Area/ },
  statistics: { path: "/config/tools/statistics", search: "usage", want: BA, sort: [/^\s*Statistic ID/i, "asc"], group: /^\s*Source/ },
  "Bluetooth advertisements": { path: "/config/bluetooth/advertisement-monitor", names: ["Govee", "SwitchBot", "Xiaomi", "Flower", "Tile", "Nut"], search: "hci0", want: ["SwitchBot", "Govee"], sort: [/^\s*Name/, "desc"], group: /^\s*Source/ },
  "Bluetooth connections": { path: "/config/bluetooth/connection-monitor", names: ["Govee", "SwitchBot", "Xiaomi"], search: "hci0", want: ["SwitchBot", "Govee"], sort: [/^\s*Name/, "desc"], group: /^\s*Source/ },
  DHCP: { path: "/config/dhcp", search: "host", want: BA, sort: [/^\s*IP/, "asc"] },
  SSDP: { path: "/config/ssdp", search: "speaker", want: BA, sort: [/^\s*Name/, "desc"], group: /Location|URL/i },
  Zeroconf: { path: "/config/zeroconf", search: "printer", want: BA, sort: [/^\s*Port/, "asc"], group: /^\s*Type/ },
  "ZHA groups": { path: "/config/zha/groups", search: "lights", want: BA, sort: [/^\s*Group ID/, "asc"] },
  "Z-Wave provisioned": { path: "/config/zwave_js/provisioned?config_entry=mock-zwave", search: "-x", want: BA, sort: [/DSK|Device specific/i, "desc"] },
  infrared: { path: "/config/infrared/devices", search: "remote", want: BA, sort: [/^\s*Name/, "desc"], group: /^\s*Type/ },
  "radio frequency": { path: "/config/radio-frequency/devices", search: "remote", want: BA, sort: [/^\s*Name/, "desc"], group: /^\s*Type/ },
};

/** Search, sorting and grouping picked on a page are in its URL, and that URL opened elsewhere shows the same table. */
async function follows(name, only) {
  const p = PAGES[name], wrong = [];
  const step = async (what, f) => { if (only && !only.includes(what)) return; try { await f(); } catch (e) { wrong.push(`${name} ${what}: ${e.message.split("\n")[0]}`); } };
  await step("search and sorting", () => using(p.path, p, async (t) => {
    await t.search(p.search);
    const search = await t.param("search", p.search, 4000);
    await t.sort(...p.sort);
    const sort = await t.param("sort", (v) => !!v, 3000);
    const url = t.where();
    if (p.group) await t.group(/Don't group/i); // some pages group by default, which would hide the order
    await t.shows(p.want, "searched and sorted on the page", { order: true });
    must(search === p.search, `typing "${p.search}" leaves search=${search} (${url})`);
    must(sort, `sorting is not in the URL (${url})`);
    must((new URL(ORIGIN + url).searchParams.get("direction") === "desc") === (p.sort[1] === "desc"), `sorted ${p.sort[1]} but the URL is ${url}`);
    for (const [k, v] of new URL(ORIGIN + p.path).searchParams) must(new URL(ORIGIN + url).searchParams.get(k) === v, `${k} is gone from the URL (${url})`);
    await using(url, p, async (fresh) => {
      if (p.group) await fresh.group(/Don't group/i);
      await fresh.shows(p.want, `the link ${url}`, { order: true });
    });
  }));
  if (p.group) await step("grouping", () => using(p.path, p, async (t) => {
    await t.group(/Don't group/i);
    await t.group(p.group);
    const want = await until(() => t.groups(), (g) => g.length > 0);
    must(Array.isArray(want) && want.length, "the page itself does not group");
    const group = await t.param("group", (v) => !!v, 3000), url = t.where();
    await using(p.path, p, async (fresh) => {
      // Someone who picked no grouping, unless the link leaves a default grouping out
      if (group) await fresh.group(/Don't group/i);
      await fresh.load(url);
      const got = await until(() => fresh.groups(), (g) => same(sorted(g), sorted(want)));
      must(same(sorted(got), sorted(want)), `grouped, the URL is ${url}, and that link shows ${short(got)} instead of the groups ${short(want)}`);
    });
  }));
  return wrong;
}
const pages = (...names) => async () => { const w = (await Promise.all(names.map((name) => follows(name)))).flat(); must(!w.length, w.join(" / ")); };

// ── The checks ─────────────────────────────────────────────────────────────────────────────────────────────────────
const MARKET = { names: ["WebRTC", "Adaptive", "Frigate", "Mushroom", "card-mod", "button-card", "Catppuccin"] }, MARKET_TYPE = "ha-filter-states >> nth=1";
const LOGS = "/config/logs", APP_LOGS = "/config/app/5c53de3b_esphome/logs";
const AUTO = "/config/automation/dashboard", ENT = "/config/entities", HELP = "/config/helpers", LAB = PAGES.labels;
/** Ticking `options` of a filter shows `want`, writes `value` under `key` when the key is known, and the link shows the same. */
async function filterFollows(path, tag, options, want, key, value) {
  await using(path, optOf(path), async (t) => {
    const before = t.where();
    await t.filter(tag, options);
    await t.known(want, `ticking ${options.join(", ")} in ${tag}`);
    await until(async () => t.where(), (w) => w !== before, 3000);
    const url = t.where();
    must(url !== before, `ticking ${options.join(", ")} in ${tag} does not change the URL ${url}`);
    if (key) { const got = t.params().get(key); must(got && same(sorted(got.split(",")), sorted(value)), `ticking ${options.join(", ")} gives ${key}=${got} instead of ${value} (${url})`); }
    await using(url, optOf(path), (fresh) => fresh.shows(want, `the link ${url}`));
  });
}
const optOf = (path) => (path.startsWith("/config/entities") ? PAGES.entities : {});
const link = (path, want, opt = optOf(path)) => using(path, opt, (t) => t.shows(want, `the link ${path}`));
const all = async (steps) => {
  const wrong = (await Promise.all(steps.map((s) => s().then(() => null, (e) => e.message.split("\n")[0])))).filter(Boolean);
  must(!wrong.length, wrong.join(" / "));
};
/** Grouping by a column writes `group=<want>`, or nothing when that is how the page groups by default, and a link with it groups. */
const groupName = (name, p, want) => () => using(p.path, p, async (t) => {
  await t.group(/Don't group/i);
  await t.group(p.group);
  const groups = await until(() => t.groups(), (g) => g.length > 0), got = await t.param("group", want);
  if (got === null) await using(p.path, p, async (fresh) => must(same(await until(() => fresh.groups(), (g) => same(g, groups)), groups), `${name} grouped by ${want} gives no group in the URL ${t.where()}, and it is not the default`));
  else must(got === want, `${name} grouped by ${want} gives group=${got}`);
  await t.group(/Don't group/i); await sleep(400);
  const link = `${p.path}?group=${want}`;
  await t.load(link);
  const shown = await until(() => t.groups(), (g) => same(g, groups));
  must(same(shown, groups), `the link ${link} shows the groups ${short(shown)} instead of ${short(groups)}`);
});
/** The filters the automations, scripts and scenes pages share. */
const pickerFilters = (path) => [
  () => link(`${path}?label=vacation,night`, BA),
  () => link(`${path}?device=dev_b`, ["Birch"]),
  () => link(`${path}?area=kitchen`, ["Alder"]),
  () => filterFollows(path, "ha-filter-labels", ["Vacation", "Night"], BA, "label", ["vacation", "night"]),
  () => filterFollows(path, "ha-filter-floor-areas", ["Upstairs"], ["Cedar"]),
  () => filterFollows(path, "ha-filter-devices", ["Birch widget"], ["Birch"], "device", ["dev_b"]),
  () => filterFollows(path, "ha-filter-categories", ["Beta"], ["Birch"], "category", ["cat_b"]),
  () => filterFollows(path, "ha-filter-voice-assistants", ["Assist"], ["Alder"], "assistants", ["conversation"]),
];
/** A second link to the open page, and Back to the first. */
const secondLink = (path) => () => using(`${path}?label=vacation`, {}, async (t) => {
  await t.shows(["Alder"], "the first link");
  await t.follow(`${path}?label=night`);
  await t.shows(["Birch"], "a second link to the open page");
  await t.back();
  await t.shows(["Alder"], "Back to the first link");
});

const CHECKS = {
  // How the URL follows a table, on pages that opted in
  "search-url": () => using(LAB.path, LAB, async (t) => {
    await t.search("g");
    must((await t.param("search", "g")) === "g", `typing g gives ${t.where()}`);
    await using("/config/labels?search=vac", LAB, (l) => l.shows(["Vacation"], "the link ?search=vac"));
  }),
  "sort-url": () => using(LAB.path, LAB, async (t) => {
    await t.sort(/^\s*Name/, "desc");
    must((await t.param("direction", "desc")) === "desc" && t.params().get("sort") === "name", `sorting by name descending gives ${t.where()}`);
    await t.sort(/^\s*Name/, "asc");
    must(!(await t.param("direction", (v) => v !== "desc")) && t.params().get("sort") !== "desc", `sorting by name ascending gives ${t.where()}`);
    await using("/config/labels?sort=name&direction=desc", LAB, (l) => l.shows(["Vacation", "Night", "Guests"], "the link ?sort=name&direction=desc", { order: true }));
    await using("/config/labels?sort=name&direction=desc", LAB, async (l) => { await l.follow("/config/labels?sort=name"); await l.shows(["Guests", "Night", "Vacation"], "?sort=name without a direction", { order: true }); });
  }),
  "replaces-history": () => using("/config/tags", {}, async (t) => {
    await t.follow("/config/labels"); await t.ready();
    await t.search("g"); await t.param("search", "g");
    await t.sort(/^\s*Name/, "desc"); await t.param("direction", "desc");
    must(t.params().get("search") === "g", `search and sorting are not written (${t.where()})`);
    await t.page.goBack(); await sleep(1000);
    must(t.where().startsWith("/config/tags"), `Back after a search and a sort lands on ${t.where()} instead of the page before`);
  }),
  "search-debounced": () => using(LAB.path, LAB, async (t) => {
    await sleep(800);
    await t.page.evaluate(() => { window.__writes = []; });
    await t.search("guests", 60);
    must((await t.param("search", "guests")) === "guests", `typing guests gives ${t.where()}`);
    const typed = await t.page.evaluate(() => new Set(window.__writes.map(([, s]) => new URLSearchParams(s).get("search")).filter(Boolean)).size);
    must(typed <= 2, `typing 6 letters 60 ms apart wrote ${typed} different searches to the URL`);
    await t.search(""); await t.param("search", null);
    const wait = await t.page.evaluate(async () => {
      const t0 = performance.now(), before = window.__writes.length;
      // The sort menu's own event, so the time is the app's and not the mouse's
      const find = (root) => { for (const e of root.querySelectorAll("*")) { if (e.localName === "hass-tabs-subpage-data-table") return e; const f = e.shadowRoot && find(e.shadowRoot); if (f) return f; } return null; };
      const drop = [...find(document).shadowRoot.querySelectorAll("ha-dropdown")].find((d) => [...d.querySelectorAll("ha-dropdown-item")].some((i) => i.value === "created_at"));
      const item = [...drop.querySelectorAll("ha-dropdown-item")].find((i) => i.value === "created_at");
      drop.dispatchEvent(new CustomEvent("wa-select", { detail: { item }, bubbles: true, composed: true, cancelable: true }));
      while (performance.now() - t0 < 3000 && window.__writes.length === before) await new Promise((r) => setTimeout(r, 5));
      return window.__writes.length === before ? null : window.__writes[before][0] - t0;
    });
    must(wait !== null && wait < 200, `sorting is written ${wait === null ? "never" : `after ${Math.round(wait)} ms`}, not straight away`);
  }),
  "empty-left-out": () => using("/config/labels", LAB, async (t) => {
    const clean = (when) => { for (const [k, v] of t.params()) must(v !== "" && !(k === "direction" && v === "asc"), `${when} the URL is ${t.where()}`); };
    clean("just opened,");
    await t.search("g"); must((await t.param("search", "g")) === "g", `search is not written (${t.where()})`);
    clean("after a search");
    await t.search(""); await t.param("search", null);
    must(!t.params().has("search"), `a cleared search leaves ${t.where()}`);
    clean("after clearing the search");
    await using(`${AUTO}?label=vacation`, {}, async (a) => {
      await a.shows(["Alder"], "the link ?label=vacation");
      await a.filter("ha-filter-labels", ["Vacation"]);
      await a.known(["Alder", "Birch", "Cedar", "Dogwood"], "unticking the only label");
      await a.param("label", null);
      must(!a.params().has("label"), `the last label unticked leaves ${a.where()}`);
    });
  }),
  "link-wins": () => all([
    () => using("/config/labels", LAB, async (t) => {
      await t.search("vac"); await t.sort(/^\s*Name/, "desc"); await sleep(500);
      await t.load("/config/labels?search=g&sort=created_at");
      await t.shows(["Night", "Guests"], "a link opened with another search and sorting stored", { order: true });
    }),
    () => using(AUTO, {}, async (t) => {
      await t.filter("ha-filter-labels", ["Vacation"]); await t.known(["Alder"], "the user's own filter");
      await t.load(`${AUTO}?label=night`);
      await t.shows(["Birch"], "a link opened with another filter stored");
    }),
  ]),
  "bare-link-keeps": () => all([
    () => using("/config/labels", LAB, async (t) => {
      await t.search("g"); await t.sort(/^\s*Created/, "asc"); await t.shows(["Night", "Guests"], "on the page", { order: true }); await sleep(500);
      await t.load("/config/labels");
      await t.shows(["Night", "Guests"], "opened again without params", { order: true });
    }),
    () => using(AUTO, {}, async (t) => {
      await t.filter("ha-filter-labels", ["Vacation"]); await t.known(["Alder"], "on the page"); await sleep(500);
      await t.follow(AUTO);
      await t.known(["Alder"], "a link without params to the open page");
      await t.load(AUTO);
      await t.known(["Alder"], "opened again without params");
    }),
  ]),
  "link-not-stored": () => all([
    () => using("/config/labels", LAB, async (t) => {
      await t.search("g"); await t.sort(/^\s*Created/, "asc"); await sleep(600);
      await t.load("/config/labels?search=vac&sort=name&direction=desc");
      await t.shows(["Vacation"], "the link");
      await t.load("/config/labels");
      await t.shows(["Night", "Guests"], "the user's own search and sorting after a link", { order: true });
    }),
    () => using(AUTO, {}, async (t) => {
      await t.filter("ha-filter-labels", ["Vacation"]); await t.known(["Alder"], "the user's own filter"); await sleep(500);
      await t.load(`${AUTO}?label=night`); await t.shows(["Birch"], "the link");
      await t.load(AUTO);
      await t.shows(["Alder"], "the user's own filter after a link");
    }),
    () => using(HELP, {}, async (t) => {
      await t.filter("ha-filter-labels", ["Vacation"]); await t.known(["Alder"], "the user's own helpers filter"); await t.group(/^\s*Type/); await sleep(500);
      const own = await t.groups();
      await t.load(`${HELP}?label=night&group=area`); await t.shows(["Birch"], "the helpers link");
      await t.load(HELP);
      await t.shows(["Alder"], "the user's own helpers filter after a link");
      must(same(await until(() => t.groups(), (g) => same(g, own)), own), `the user's own grouping after a link is ${short(await t.groups())} instead of ${short(own)}`);
    }),
  ]),
  "restores-after-link": () => using("/config/labels", LAB, async (t) => {
    await t.search("g"); await t.sort(/^\s*Created/, "asc"); await sleep(600);
    await t.follow("/config/labels?search=vac&sort=name&direction=desc"); await t.shows(["Vacation"], "the link");
    await t.follow("/config/tags"); await t.ready();
    await t.follow("/config/labels"); await t.ready();
    await t.shows(["Night", "Guests"], "the page opened from the menu after a link", { order: true });
  }),
  "second-link": () => all([
    () => using("/config/labels?search=vac", LAB, async (t) => {
      await t.shows(["Vacation"], "the first link");
      await t.follow("/config/labels?search=night"); await t.shows(["Night"], "a second link to the open page");
      await t.back(); await t.shows(["Vacation"], "Back to the first link");
    }),
    secondLink(HELP), secondLink("/config/devices/dashboard"),
  ]),
  "second-link-pickers": () => all([secondLink(AUTO), secondLink("/config/script/dashboard"), secondLink("/config/scene/dashboard")]),
  "own-page": () => using(`${HELP}?search=routine&sort=name`, {}, async (t) => {
    await t.shows(["Alder", "Birch"], "the helpers link");
    await t.follow("/history"); await sleep(1500);
    must(!t.params().has("search") && !t.params().has("sort"), `leaving Helpers for History gives ${t.where()}`);
    await t.follow("/config/integrations/dashboard"); await sleep(2500);
    must(!t.params().has("sort") && !t.params().has("group") && !t.params().has("search"), `opening Integrations after Helpers gives ${t.where()}`);
  }),
  "default-page-redirect": () => all(["automation", "script"].map((d) => () => using(`/config/${d}?label=vacation`, {}, async (t) => {
    await t.shows(["Alder"], `the link /config/${d}?label=vacation`);
    await t.follow(`/config/${d}`); await t.search("alder");
    must((await t.param("search", "alder")) === "alder", `opened as /config/${d}, a search is not written (${t.where()})`);
  }))),
  "short-group-names": () => all([["helpers", "type"], ["blueprints", "type"], ["dashboards", "type"], ["statistics", "source"]].map(([name, want]) => groupName(name, PAGES[name], want))),
  "entity-domain-group": () => using(ENT, PAGES.entities, async (t) => {
    await t.group(/^\s*Domain/);
    must((await t.param("group", "entity_domain")) === "entity_domain", `entities grouped by domain give ${t.where()}`);
    await using(`${ENT}?group=entity_domain&domain=hue`, PAGES.entities, async (l) => {
      await l.shows(["Alder", "Cedar"], "the link ?group=entity_domain&domain=hue");
      must((await until(() => l.groups(), (g) => g.length > 0)).length, "the link ?group=entity_domain&domain=hue is not grouped");
    });
  }),
  // A filter's list hands the link's values back in its own order when it opens, which is not a pick of the user's
  "filter-order": () => all([
    ...["theme,integration", "integration,theme"].map((types) => () => using("/marketplace/browse", MARKET, async (t) => {
      await t.filter(MARKET_TYPE, ["Theme"]); await t.shows(["Catppuccin"], "the user's own type filter"); await sleep(400);
      await t.load(`/marketplace/browse?type=${types}`);
      await t.filter(MARKET_TYPE, []); await sleep(800);
      await t.load("/marketplace/browse");
      await t.shows(["Catppuccin"], `the user's own type filter after the link ?type=${types}`);
    })),
    ...["vacation,night", "night,vacation"].map((labels) => () => using(HELP, {}, async (t) => {
      await t.filter("ha-filter-labels", ["Guests"]); await t.known(["Cedar"], "the user's own helpers filter"); await sleep(400);
      await t.load(`${HELP}?label=${labels}`); await t.shows(BA, "the helpers link");
      await t.filter("ha-filter-labels", []); await sleep(800);
      await t.load(HELP);
      await t.shows(["Cedar"], `the user's own helpers filter after the link ?label=${labels}`);
    })),
  ]),
  "stale-lookup": () => all([AUTO, ENT].map((path) => () => using(path, { ...optOf(path), init: () => { window.__verifyDelays = { dev_a: 1500, dev_b: 100 }; } }, async (t) => {
    await t.follow(`${path}?device=dev_a`);
    await t.follow(`${path}?device=dev_b`);
    await sleep(2500);
    await t.shows(["Birch"], "two links in quick succession, the first with the slower lookup");
  }))),
  "several-categories": () => all([
    ...[AUTO, "/config/script/dashboard", "/config/scene/dashboard", HELP].flatMap((path) => [
      () => link(`${path}?category=cat_a,cat_b`, BA),
      () => link(`${path}?category=cat_b,cat_a`, BA),
    ]),
    ...[AUTO, "/config/script/dashboard", "/config/scene/dashboard"].map((path) => () => filterFollows(path, "ha-filter-categories", ["Alpha", "Beta"], BA, "category", ["cat_a", "cat_b"])),
  ]),
  "category-delete": () => using(`${AUTO}?category=cat_b`, {}, async (t) => {
    await t.shows(["Birch"], "the link ?category=cat_b");
    await t.filter("ha-filter-categories", []);
    const f = t.page.locator("ha-filter-categories");
    await f.locator("ha-dropdown").filter({ has: t.page.locator("ha-icon-button") }).nth(1).locator("ha-icon-button").first().click();
    await f.locator("ha-dropdown-item:visible").filter({ hasText: "Delete" }).click();
    await t.page.locator("ha-button:visible").filter({ hasText: /^\s*Delete/ }).last().click();
    await sleep(1500);
    must(!(t.params().get("category") ?? "").includes("cat_b"), `the deleted category is still in the URL (${t.where()})`);
    await t.known(["Alder", "Birch", "Cedar", "Dogwood"], "after deleting the picked category");
  }),
  "existing-links": () => all([
    () => link("/config/dhcp?mac_address=aa0000000002", ["Birch"]),
    () => link("/config/bluetooth/advertisement-monitor?address=FC:58:FA:12:34:56", ["Xiaomi"], PAGES["Bluetooth advertisements"]),
    () => link("/config/backup/backups?type=manual", ["Birch", "Cedar"]),
    () => link("/config/voice-assistants/expose?assistants=cloud.alexa", ["Birch", "Cedar"]),
    () => link(`${ENT}?config_entry=mock-sonos`, ["Birch"]),
    () => link(`${ENT}?domain=hue`, ["Alder", "Cedar"]),
    () => link("/config/devices/dashboard?domain=sonos", ["Birch"]),
    () => using(`${HELP}/add?domain=input_boolean`, {}, async (t) => must(await until(() => t.page.locator("dialog-helper-detail").count(), (n) => n > 0), `${t.where()} no longer opens the create helper dialog`)),
  ]),

  "groups-url": () => all(["users", "blueprints"].map((name) => async () => {
    const wrong = await follows(name, ["grouping"]);
    must(!wrong.length, wrong.join(" / "));
  })),
  "filters-url": () => all([
    () => filterFollows(AUTO, "ha-filter-labels", ["Vacation", "Night"], BA, "label", ["vacation", "night"]),
    () => filterFollows("/config/devices/dashboard", "ha-filter-labels", ["Night"], ["Birch"], "label", ["night"]),
  ]),

  // Marketplace
  "marketplace-group": () => all([
    ...[[/^\s*Type/, "type"], [/^\s*Status/, "status"], [/^\s*Source/, "source"]].map(([group, want]) => groupName("the Marketplace", { ...MARKET, path: "/marketplace/browse", group }, want)),
    () => using("/marketplace/browse?group=type&search=card", MARKET, async (t) => {
      const got = await until(() => t.groups(), (g) => g.some((x) => /dashboard|card|plugin/i.test(x)));
      must(Array.isArray(got) && got.some((x) => /dashboard|card|plugin/i.test(x)), `the link ?group=type&search=card shows the groups ${short(got)}`);
      await t.shows(["Mushroom", "card-mod", "button-card"], "the link ?group=type&search=card");
    }),
  ]),
  "marketplace-my-links": () => all(["browse", "installed"].map((tab) => () => using(`/_my_redirect/marketplace_${tab}?group=type&search=card`, MARKET, async (t) => {
    must(t.where().startsWith(`/marketplace/${tab}`), `the My link lands on ${t.where()}`);
    must((await t.param("group", "type")) === "type" && t.params().get("search") === "card", `the My link with group=type and search=card gives ${t.where()}`);
  }))),
  "marketplace-links": () => all([
    () => using("/marketplace/discover", MARKET, async (t) => {
      await t.page.locator("a.see-all, .see-all").filter({ visible: true }).and(t.page.locator("[href*='sort=stars']")).first().click();
      await t.ready();
      await t.group(/Don't group/i);
      await t.shows(["Mushroom", "Adaptive", "button-card", "WebRTC", "card-mod", "Frigate", "Catppuccin"], "See all popular on Discover", { order: true });
    }),
    () => link("/marketplace/browse?type=theme", ["Catppuccin"], MARKET),
    () => link("/marketplace/browse?search=camera", ["WebRTC", "Frigate"], MARKET),
    () => using("/marketplace/browse", MARKET, async (t) => {
      await t.filter(MARKET_TYPE, ["Theme"]); await t.shows(["Catppuccin"], "the type filter");
      must((await t.param("type", "theme")) === "theme", `the type filter gives ${t.where()}`);
      await t.search("cat"); must((await t.param("search", "cat")) === "cat", `a search gives ${t.where()}`);
    }),
  ]),

  // Logs
  "page-logs": () => all([
    () => using(LOGS, {}, async (t) => {
      await t.logs(["Alder", "Birch"], "the logs page");
      await t.search("birch"); must((await t.param("search", "birch")) === "birch", `typing birch gives ${t.where()}`);
      await t.logs(["Birch"], "the logs searched for birch");
    }),
    () => using(`${LOGS}?search=birch`, {}, (t) => t.logs(["Birch"], "the link ?search=birch")),
    () => using(`${LOGS}?filter=birch`, {}, async (t) => {
      await t.logs(["Birch"], "the old link ?filter=birch");
      await t.search("alder"); must((await t.param("search", "alder")) === "alder", `typing alder on ?filter=birch gives ${t.where()}`);
      const url = t.where();
      await using(url, {}, (fresh) => fresh.logs(["Alder"], `the link ${url}`));
    }),
  ]),
  "app-logs": () => all([
    () => using(APP_LOGS, {}, async (t) => {
      await t.search("online"); must((await t.param("search", "online")) === "online", `typing online in the app's logs gives ${t.where()}`);
    }),
    ...["search", "filter"].map((key) => () => using(`${APP_LOGS}?${key}=online`, {}, async (t) => {
      const got = await until(() => t.box().inputValue(), (v) => v === "online");
      must(got === "online", `the app's logs opened with ?${key}=online search for "${got}"`);
    })),
  ]),
  "logs-raw-view": () => using(LOGS, {}, async (t) => {
    await t.logs(["Alder", "Birch"], "the logs page");
    const before = t.where();
    await t.page.locator("system-log-card ha-dropdown ha-icon-button").first().click();
    await t.page.locator("system-log-card ha-dropdown-item[value=show-full-logs]").click();
    await t.page.locator("error-log-card").waitFor();
    await until(async () => t.where(), (w) => w !== before, 2000);
    const raw = [...t.params()];
    must(raw.length > 0, `the raw view leaves the URL at ${t.where()}`);
    const url = t.where();
    const isRaw = async (path) => using(path, {}, async (fresh) => must((await until(() => fresh.page.locator("error-log-card").count(), (n) => n > 0)) > 0, `the link ${path} does not open the raw view`));
    await isRaw(url);
    await isRaw(`/_my_redirect/logs?${new URLSearchParams(raw)}`);
  }),
  "logs-my-link": () => using("/_my_redirect/logs?search=birch", {}, (t) => t.logs(["Birch"], "the My link for the logs with search=birch")),
  "integrations-search": () => using("/config/integrations/dashboard", {}, async (t) => {
    const cards = () => t.page.evaluate(() => {
      const found = [], walk = (root) => { for (const e of root.querySelectorAll("*")) { if (e.localName === "ha-integration-card" && e.getBoundingClientRect().height) found.push(e.domain); if (e.shadowRoot) walk(e.shadowRoot); } };
      walk(document); return found;
    });
    await until(cards, (c) => c.length > 1);
    await t.search("sonos"); must((await t.param("search", "sonos")) === "sonos", `typing sonos on Integrations gives ${t.where()}`);
    await t.load("/config/integrations/dashboard?search=hue");
    const got = await until(cards, (c) => same(c, ["hue"]));
    must(same(got, ["hue"]), `the Integrations link ?search=hue shows ${short(got)}`);
  }),
  "old-assistant-links": () => all([ENT, HELP].map((path) => () => using(`${path}?voice_assistant=conversation`, optOf(path), async (t) => {
    await t.shows(["Alder"], `the old link ${path}?voice_assistant=conversation`);
    await t.search("a"); must((await t.param("search", "a")) === "a", `a search on the old link gives ${t.where()}`);
    const url = t.where();
    await using(url, optOf(path), (fresh) => fresh.shows(["Alder"], `the link ${url}`));
  }))),

  // The pages
  "page-entities": () => all([
    pages("entities"),
    () => link(`${ENT}?label=vacation,night`, BA),
    () => link(`${ENT}?area=kitchen`, ["Alder"]),
    () => link(`${ENT}?device=dev_b`, ["Birch"]),
    () => filterFollows(ENT, "ha-filter-labels", ["Vacation", "Night"], BA, "label", ["vacation", "night"]),
    () => filterFollows(ENT, "ha-filter-integrations", ["Sonos"], ["Birch"], "domain", ["sonos"]),
    () => filterFollows(ENT, "ha-filter-devices", ["Birch widget"], ["Birch"], "device", ["dev_b"]),
    () => filterFollows(ENT, "ha-filter-voice-assistants", ["Assist"], ["Alder"], "assistants", ["conversation"]),
  ]),
  "page-helpers": () => all([pages("helpers"), ...pickerFilters(HELP)]),
  "page-devices": () => all([
    pages("devices"),
    () => link("/config/devices/dashboard?label=vacation,night", BA),
    () => link("/config/devices/dashboard?area=kitchen", ["Alder"]),
    () => filterFollows("/config/devices/dashboard", "ha-filter-labels", ["Vacation", "Night"], BA, "label", ["vacation", "night"]),
    () => filterFollows("/config/devices/dashboard", "ha-filter-integrations", ["Sonos"], ["Birch"], "domain", ["sonos"]),
  ]),
  "page-automations": () => all([pages("automations"), ...pickerFilters(AUTO), () => link(`${AUTO}?blueprint=verify/alder.yaml`, ["Birch"])]),
  "page-scripts": () => all([pages("scripts"), ...pickerFilters("/config/script/dashboard"), () => link("/config/script/dashboard?blueprint=verify/birch.yaml", ["Birch"])]),
  "page-scenes": () => all([pages("scenes"), ...pickerFilters("/config/scene/dashboard")]),
  "page-blueprints": pages("blueprints"),
  "page-labels-tags": pages("labels", "tags"),
  "page-users": pages("users"),
  "page-dashboards": pages("dashboards", "resources"),
  "page-backups": () => all([pages("backups"),
    () => link("/config/backup/backups?type=manual", ["Birch", "Cedar"]),
    () => filterFollows("/config/backup/backups", "ha-filter-states", ["Automatic.*"], ["Alder"], "type", ["automatic"])]),
  "page-credentials": pages("credentials"),
  "page-hardware": pages("hardware"),
  "page-expose": () => all([pages("expose"), () => using("/config/voice-assistants/expose?assistants=cloud.alexa", {}, async (t) => {
    await t.search("birch"); await t.param("search", "birch");
    must(t.params().get("search") === "birch" && t.params().get("assistants") === "cloud.alexa", `a search on ?assistants=cloud.alexa gives ${t.where()}`);
    await t.shows(["Birch"], "the search and the assistant together");
  })]),
  "page-statistics": pages("statistics"),
  "panels-bluetooth": pages("Bluetooth advertisements", "Bluetooth connections"),
  "panels-discovery": pages("DHCP", "SSDP", "Zeroconf"),
  "panels-zigbee-zwave": pages("ZHA groups", "Z-Wave provisioned"),
  "panels-infrared-radio": pages("infrared", "radio frequency"),
};

const wanted = Object.entries(CHECKS).filter(([id]) => !only.length || only.includes(id));
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < wanted.length) {
    const [id, check] = wanted[next++], t0 = Date.now();
    let why = null;
    try {
      await Promise.race([check(), sleep(240000).then(() => { throw new Wrong("took longer than 4 minutes"); })]);
    } catch (e) { why = e.message.replace(/\s+/g, " "); }
    console.log(`CHECK ${id} ${why === null ? "pass" : `fail ${why.slice(0, 1400)}`}`);
    console.error(`${id}: ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
}));
await browser.close();
server.close();
process.exit(0);
