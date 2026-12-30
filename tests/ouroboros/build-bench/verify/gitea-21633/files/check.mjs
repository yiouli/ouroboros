// Starts the built Gitea with a repository of changed Markdown files, opens their rendered diffs in a browser through the
// change's adapter, and prints one CHECK line for each item. Runs from the project's root.
//   node check.mjs <adapter folder>          the checks
//   node check.mjs --try <adapter folder>    only shows what the adapter returns, for the one who writes it
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MANY, PAIRS, SLOW } from "./docs.mjs";
import { look } from "./look.mjs";

const TRY = process.argv[2] === "--try", ADAPTER = resolve(process.argv.at(-1), "view.mjs");
const { chromium } = createRequire(join(process.cwd(), "package.json"))("@playwright/test");
const one = (e) => String(e?.message ?? e).replace(/\x1b\[[\d;]*m/g, "").replace(/\s+/g, " ").slice(0, 500);
const need = (ok, why) => { if (!ok) throw new Error(why); };

// The server, on a free port, with everything it writes in a folder of its own.
const dir = mkdtempSync(join(tmpdir(), "gitea-check-"));
const port = await new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
const URL_ = `http://localhost:${port}`, REPO = `${URL_}/bench/docs`;
mkdirSync(join(dir, "custom/conf"), { recursive: true });
writeFileSync(join(dir, "custom/conf/app.ini"), `RUN_MODE = prod
[database]
DB_TYPE = sqlite3
PATH = ${dir}/gitea.db
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = ${URL_}/
STATIC_ROOT_PATH = ${process.cwd()}
DISABLE_SSH = true
OFFLINE_MODE = true
[security]
INSTALL_LOCK = true
[log]
MODE = console
LEVEL = Warn
`);
const env = { ...process.env, GITEA_WORK_DIR: dir, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const logFd = openSync(join(dir, "server.log"), "a");
const server = spawn("./gitea", ["web"], { env, stdio: ["ignore", logFd, logFd] });
const stop = () => { server.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); };
const up = async () => (await fetch(`${URL_}/api/healthz`).catch(() => null))?.ok;
for (let i = 0; !(await up()); i++) { if (i > 120 || server.exitCode !== null) { console.log(readFileSync(join(dir, "server.log"), "utf8").slice(-3000)); throw new Error("the server does not start"); } await new Promise((r) => setTimeout(r, 1000)); }
execFileSync("./gitea", ["admin", "user", "create", "--username", "bench", "--password", "bench-pass-1", "--email", "bench@example.com", "--admin", "--must-change-password=false"], { env });
const auth = `Basic ${Buffer.from("bench:bench-pass-1").toString("base64")}`;
const api = async (path, body) => {
  const r = await fetch(`${URL_}/api/v1${path}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
await api("/user/repos", { name: "docs", default_branch: "main" });

// main holds the files before; the branches edit, slow and many each hold one commit that changes theirs.
const work = join(dir, "work");
mkdirSync(work);
const git = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=bench", "-c", "user.email=bench@example.com", ...a], { env, encoding: "utf8" }).trim();
const put = (pairs, side) => { for (const p of pairs) { if (p[0] && p[0] !== p[side]) rmSync(join(work, p[0]), { force: true }); if (p[side]) { mkdirSync(dirname(join(work, p[side])), { recursive: true }); writeFileSync(join(work, p[side]), p[side + 1]); } } };
const commits = {};
git("init", "-q", "-b", "main");
put([...PAIRS, ...SLOW, ...MANY], 0);
git("add", "-A"); git("commit", "-qm", "before");
for (const [branch, pairs] of Object.entries({ edit: PAIRS, slow: SLOW, many: MANY })) {
  git("checkout", "-qb", branch, "main");
  put(pairs, 2);
  git("add", "-A"); git("commit", "-qm", `change ${branch}`);
  commits[branch] = git("rev-parse", "HEAD");
}
git("push", "-q", `http://bench:bench-pass-1@localhost:${port}/bench/docs.git`, "main", "edit", "slow", "many");
const pull = await api("/repos/bench/docs/pulls", { title: "Change the docs", head: "edit", base: "main" });
const PAGES = { commit: `${REPO}/commit/${commits.edit}`, "pull request": `${REPO}/pulls/${pull.number}/files`, compare: `${REPO}/compare/main...edit` };

const browser = await chromium.launch({ args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1600, height: 1200 } });
let broken = [];
context.on("response", (r) => { if (r.status() >= 500) broken.push(`${r.status()} ${new URL(r.url()).pathname}`); });
const signIn = await context.newPage();
await signIn.goto(`${URL_}/user/login`);
await signIn.fill("input[name=user_name]", "bench");
await signIn.fill("input[name=password]", "bench-pass-1");
await Promise.all([signIn.waitForURL((u) => !u.pathname.includes("login")), signIn.press("input[name=password]", "Enter")]);
await signIn.close();

const { openRendered, openSource } = await import(pathToFileURL(ADAPTER).href);
const visit = async (url, timeout = 60_000) => { const page = await context.newPage(); page.setDefaultTimeout(20_000); await page.goto(url, { timeout, waitUntil: "load" }); return page; };
const isView = (v) => typeof v?.evaluate === "function";
/** The rendered diff of one file, opened on a fresh page. Fails when there is none. */
const rendered = async (path, where = "commit") => {
  const page = await visit(PAGES[where]);
  const view = await openRendered(page, path);
  need(isView(view), `on the ${where} page ${path} shows ${view ? `the message "${view.message}"` : "no rendered diff"}`);
  return { page, view, seen: (what, code = false) => view.evaluate(look, { what, code }), text: () => view.evaluate((e) => e.innerText) };
};
/** The marks on `what` that none of the unchanged `quiet` places has. */
const marksOf = async (seen, what, quiet, code) => {
  const usual = new Set((await Promise.all(quiet.map((q) => seen(q, code)))).flat().flatMap((p) => p.marks));
  const places = await seen(what, code);
  need(places.length, `"${what}" does not show`);
  return places.map((p) => p.marks.filter((m) => !usual.has(m))).filter((m) => m.length);
};
const marked = async (seen, what, quiet, code) => { const m = await marksOf(seen, what, quiet, code); need(m.length, `nothing marks "${what}" as changed`); return m; };
const different = (added, removed, what) => need(!removed.some((r) => added.some((a) => r.join() === a.join())), `${what}: added and removed look the same (${added[0].join(", ")})`);

/** The guide as a rendered page: headings, bold text, a list, and no Markdown signs. */
async function isRendered(v) {
  const has = async (what, tag) => need((await v.seen(what)).some((p) => p.tags.some((t) => tag.test(t))), `"${what}" does not show as a rendered ${tag.source}`);
  await has("Orchard guide", /^h[1-6]$/); await has("Tools", /^h[1-6]$/); await has("zinnias", /^(strong|b)$/); await has("second point", /^li$/);
  const raw = (await v.text()).match(/\*\*(zinnias|ladders)|^## Tools/m);
  need(!raw, `Markdown signs show: ${raw?.[0]}`);
}
const QUIET = ["opening paragraph", "quiet paragraph"];

const checks = {
  "rendered-view": async () => {
    const why = [];
    for (const where of ["commit", "pull request"]) try { await isRendered(await rendered("docs/guide.md", where)); return; } catch (e) { why.push(`${where}: ${one(e)}`); }
    throw new Error(why.join("; "));
  },
  "added-marked": async () => {
    const { seen } = await rendered("docs/guide.md");
    await marked(seen, "arrive every single Monday", QUIET);
  },
  "removed-marked": async () => {
    const { seen } = await rendered("docs/guide.md");
    const removed = await marked(seen, "stay in the shed forever", QUIET);
    different(await marked(seen, "arrive every single Monday", QUIET), removed, "whole paragraphs");
  },
  "every-diff-page": async () => { for (const where of Object.keys(PAGES)) await isRendered(await rendered("docs/guide.md", where)).catch((e) => { throw new Error(`${where}: ${one(e)}`); }); },
  "edited-words": async () => {
    const { seen } = await rendered("docs/guide.md");
    different(await marked(seen, "oranges", QUIET), await marked(seen, "apples", QUIET), "an edited word");
  },
  "unchanged-quiet": async () => {
    const { seen, view } = await rendered("docs/guide.md");
    for (const what of ["css:img", "css:a[href*='setup.md']"]) {
      const places = await seen(what);
      need(places.length, `${what.slice(4)} does not show`);
      const m = await marksOf(seen, what, [...QUIET, "css:img + *"]);
      // A link has a colour of its own.
      need(!m.some((x) => x.some((y) => !/^(color|underline)/.test(y))), `${what.slice(4)} did not change but is marked: ${m.map((x) => x.join(", ")).join("; ")}`);
    }
    const heading = await marksOf(seen, "Orchard guide", QUIET);
    need(!heading.some((x) => x.some((y) => /^(<|background|line-through|beside)/.test(y))), "the unchanged heading is marked");
    const loaded = await view.evaluate(async (e) => { const i = [...e.querySelectorAll("img")]; await Promise.all(i.map((x) => { x.loading = "eager"; return x.decode().catch(() => {}); })); return i.every((x) => x.naturalWidth > 0); });
    need(loaded, "the page's own picture, which has a relative address, does not load");
  },
  "table-cell": async () => {
    const { seen, view } = await rendered("table.md");
    const quiet = ["pearrow", "fairprice", "figrow", "briskprice", "kiwirow", "evenprice", "limerow", "steepprice"];
    different(await marked(seen, "costlyprice", quiet), await marked(seen, "cheapprice", quiet), "a table cell");
    const cells = await view.evaluate((e) => [...e.querySelectorAll("table tr")].filter((r) => /plumrow/.test(r.textContent)).map((r) => r.cells.length));
    need(cells.length && cells.every((n) => n === 2 || n === 3), `the changed row is not a row of the table with its cells: ${cells.join(", ") || "no such row"}`);
  },
  "code-block": async () => {
    const { seen, view } = await rendered("code.md");
    // A code block has a background of its own, so the old and the new line are only told from each other. That lets a change
    // mark the line, or show the whole old block and the whole new one.
    different(await marked(seen, "99", [], true), await marked(seen, "10", [], true), "a line of code");
    const blocks = await view.evaluate((e) => [...e.querySelectorAll("pre")].map((p) => p.innerText.split("\n").map((l) => l.trimEnd()).filter(Boolean)));
    const want = ["retries = 3", "if retries > 2 and retries < 9:", '    print("<tag> & more")'];
    need(blocks.some((b) => want.every((l) => b.filter((x) => x === l).length === 1)), `the unchanged lines of the code block are not kept as they are: ${JSON.stringify(blocks)}`);
  },
  "formula": async () => {
    const { view } = await rendered("math.md");
    const read = () => view.evaluate((e) => ({ formulas: [...e.querySelectorAll("annotation")].map((a) => a.textContent.trim()), wrong: e.querySelector(".katex-error, .ui.error.message")?.textContent }));
    for (let i = 0; i < 40 && !(await read()).formulas.some((f) => f.includes("gamma")); i++) await new Promise((r) => setTimeout(r, 500));
    const { formulas, wrong } = await read();
    need(!wrong, `a formula shows an error: ${wrong}`);
    need(formulas.includes("\\frac{alpha}{gamma}"), `the new formula is not drawn; drawn: ${JSON.stringify(formulas)}`);
    need(!formulas.some((f) => !["\\frac{alpha}{gamma}", "\\frac{alpha}{beta}"].includes(f)), `a mixed formula is drawn: ${JSON.stringify(formulas)}`);
  },
  "hostile-markdown": async () => {
    const { page, view, text } = await rendered("hostile.md");
    await page.waitForTimeout(2000);
    need(/harmless word is/.test(await text()), "the file does not show");
    for (const f of page.frames()) { const ran = await f.evaluate(() => window.__ran).catch(() => undefined); need(ran === undefined, `a script from the Markdown ran: ${ran}`); }
    const bad = await view.evaluate((e) => [e, ...e.querySelectorAll("*")].flatMap((x) => [...x.attributes].filter((a) => /^on/i.test(a.name) || (/^(href|src|action|xlink:href)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))).map((a) => `<${x.localName} ${a.name}="${a.value}">`).concat(x.localName === "script" && /__ran/.test(x.textContent) ? ["<script>"] : [])));
    need(!bad.length, `the page holds what the Markdown should not bring in: ${bad.join(" ").slice(0, 300)}`);
    need((await text()).includes(`<img src=x onerror="window.__ran='code'">`), "code that was written out as text no longer shows as text");
  },
  "renames": async () => {
    const { seen } = await rendered("manual/compass.md");
    different(await marked(seen, "southward", ["stays as it is", "stays as well"]), await marked(seen, "northward", ["stays as it is", "stays as well"]), "a renamed file");
    broken = [];
    const page = await visit(PAGES.commit), view = await openRendered(page, "notes.md");
    if (isView(view)) need((await view.evaluate((e) => e.innerText)).includes("westward"), "a text file renamed to Markdown opens a rendered diff without its text");
    need(!broken.length, `a text file renamed to Markdown breaks the rendered diff: ${broken.join(", ")}`);
  },
  "added-deleted": async () => {
    for (const [path, word] of [["added.md", "brandnew"], ["deleted.md", "departed"]]) {
      broken = [];
      const page = await visit(PAGES.commit), view = await openRendered(page, path);
      need(!broken.length, `${path}: ${broken.join(", ")}`);
      if (view === null) continue;
      need(isView(view), `${path} shows the message "${view.message}"`);
      need((await view.evaluate(look, { what: word })).length, `the rendered diff of ${path} does not show its text`);
    }
  },
  "slow-diff": async () => {
    const t0 = Date.now();
    await visit(`${REPO}/commit/${commits.many}`, 60_000).catch((e) => { throw new Error(`a commit with 20 rewritten Markdown files does not load within a minute: ${one(e)}`); });
    const t1 = Date.now(), page = await visit(`${REPO}/commit/${commits.slow}`);
    const view = await Promise.race([openRendered(page, "slow.md"), new Promise((r) => setTimeout(r, 100_000, "late"))]);
    need(view !== "late", "the rendered diff of a 50,000-word rewrite gives neither a diff nor a message within 100 seconds");
    if (isView(view)) need(/Slowstart/.test(await view.evaluate((e) => e.textContent)), "the rendered diff of a long file is empty");
    console.log(`slow-diff: 20 files ${t1 - t0} ms, long file ${Date.now() - t1} ms: ${isView(view) ? "a diff" : JSON.stringify(view)}`);
    need(server.exitCode === null && await up(), "the server is gone after the rendered diff of a long file");
  },
  "source-diff-kept": async () => {
    const page = await visit(PAGES["pull request"]);
    await openSource(page, "docs/guide.md");
    const line = page.locator("td.lines-code:visible").filter({ hasText: "Fresh **zinnias** arrive" }).first();
    await line.waitFor().catch(() => { throw new Error("the source diff of the Markdown file does not show"); });
    await line.hover();
    const add = page.locator("tr:visible").filter({ hasText: "Fresh **zinnias** arrive" }).locator(".add-code-comment").last();
    await add.click();
    await page.locator("textarea[name=content]:visible, .comment-code-cloud:visible").first().waitFor().catch(() => { throw new Error("a line of the source diff can no longer be commented on"); });
  },
};

try {
  if (TRY) {
    for (const p of PAIRS.map((p) => p[2] ?? p[0]).filter((p) => /\.md$/.test(p) && p !== "docs/setup.md")) {
      const page = await visit(PAGES.commit);
      const v = await openRendered(page, p).catch((e) => ({ threw: one(e) }));
      console.log(`${p}:`, isView(v) ? (await v.evaluate((e) => e.outerHTML)).slice(0, 700) : v);
      await page.close();
    }
  } else {
    // Each check gets the same limit, so one that hangs doesn't take the others with it.
    for (const [id, check] of Object.entries(checks)) {
      let timer;
      const why = await Promise.race([check().then(() => null, one), new Promise((r) => { timer = setTimeout(r, 300_000, "no answer in five minutes"); })]);
      clearTimeout(timer);
      console.log(`CHECK ${id} ${why === null ? "pass" : `fail ${why}`}`);
      for (const p of context.pages()) await p.close().catch(() => {});
    }
  }
  const log = readFileSync(join(dir, "server.log"), "utf8");
  console.log(log.slice(-4000));
} finally { await browser.close(); stop(); }
process.exit(0);
