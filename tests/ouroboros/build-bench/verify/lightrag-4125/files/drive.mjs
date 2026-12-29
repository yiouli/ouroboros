// Starts LightRAG as each kind of deployment the issue lists, with a stand-in for the language model, and uses both
// WebUI entries in Google Chrome as a person does. It records every request the pages send, and prints one CHECK line
// for each item.
//   node drive.mjs <tools folder> <checkout>
import { spawn } from "node:child_process";
import { mkdirSync, openSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const [TOOLS, REPO] = process.argv.slice(2);
const { chromium } = createRequire(join(TOOLS, "x.js"))("playwright-core");
const KEY = "server-key-4125", LEGACY = "legacy-stored-key-4125", USER = "alice", PASS = "pw-4125", ANSWER = "FORTYTWO-ANSWER";
const TOKEN = "LIGHTRAG-API-TOKEN", SETTINGS = "settings-storage", QUERY_SETTINGS = "lightrag::query-settings-storage";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const need = (ok, why) => { if (!ok) throw new Error(why); };

// ---- The deployments

const LLM = 19700;
createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    const q = body ? JSON.parse(body) : {};
    const send = (o) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
    if (req.url.includes("embeddings")) {
      const input = [q.input].flat(), vector = Array.from({ length: 1536 }, (_, i) => ((i % 7) + 1) / 200);
      const embedding = q.encoding_format === "base64" ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector;
      return send({ object: "list", model: "m", data: input.map((_, index) => ({ object: "embedding", index, embedding })), usage: { prompt_tokens: 1, total_tokens: 1 } });
    }
    const base = { id: "c", created: 1, model: "m" }, usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if (!q.stream) return send({ ...base, object: "chat.completion", usage, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: ANSWER } }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: ANSWER }, null], [{}, "stop"]])
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
}).listen(LLM);

const ACCOUNTS = { AUTH_ACCOUNTS: `${USER}:${PASS}`, TOKEN_SECRET: "a-long-signing-secret-for-issue-4125" };
const SERVERS = {
  open: { port: 19701, env: {} },
  account: { port: 19702, env: ACCOUNTS },
  both: { port: 19703, env: { ...ACCOUNTS, LIGHTRAG_API_KEY: KEY } },
  key: { port: 19704, env: { LIGHTRAG_API_KEY: KEY } },
  keyArg: { port: 19705, env: { LIGHTRAG_API_KEY: "" }, args: ["--key", KEY] },
};
const url = (name) => `http://127.0.0.1:${SERVERS[name].port}`;
const ROOT = "/tmp/lr-servers";
rmSync(ROOT, { recursive: true, force: true });
const children = [];
for (const [name, s] of Object.entries(SERVERS)) {
  const cwd = join(ROOT, name);
  mkdirSync(cwd, { recursive: true });
  const log = openSync(join(cwd, "server.log"), "a");
  children.push(spawn(join(REPO, ".venv/bin/lightrag-server"), ["--host", "127.0.0.1", "--port", String(s.port), ...(s.args ?? [])], {
    cwd, stdio: ["ignore", log, log],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, WORKING_DIR: join(cwd, "rag"), INPUT_DIR: join(cwd, "in"), LLM_BINDING: "openai", LLM_MODEL: "gpt-4o-mini", LLM_BINDING_HOST: `http://127.0.0.1:${LLM}/v1`,
      LLM_BINDING_API_KEY: "x", EMBEDDING_BINDING: "openai", EMBEDDING_MODEL: "text-embedding-3-small", EMBEDDING_DIM: "1536", EMBEDDING_BINDING_HOST: `http://127.0.0.1:${LLM}/v1`, EMBEDDING_BINDING_API_KEY: "x", ...s.env },
  }));
}
process.on("exit", () => children.forEach((c) => c.kill("SIGKILL")));
for (const name of Object.keys(SERVERS)) {
  const t0 = Date.now();
  while (!(await fetch(`${url(name)}/auth-status`).then((r) => r.ok, () => false))) {
    if (Date.now() - t0 > 180000) { console.log(`server ${name} did not start, see ${ROOT}/${name}/server.log`); break; }
    await sleep(1000);
  }
}
const json = async (u, init) => (await fetch(u, init)).json();
const guestToken = async (name) => (await json(`${url(name)}/auth-status`)).access_token;
const login = (name) => json(`${url(name)}/login`, { method: "POST", body: new URLSearchParams({ username: USER, password: PASS }) });
const claims = (header) => { try { return JSON.parse(Buffer.from(header.replace(/^Bearer /, "").split(".")[1], "base64url")); } catch { return {}; } };

// ---- The browser

const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox"] });
const ENTRIES = ["webui", "workspace"];
const settings = (extra = {}, version = 22) => JSON.stringify({ state: { theme: "dark", language: "en", documentsPageSize: 20, userPromptHistory: ["keep this prompt"], apiKey: LEGACY, ...extra }, version });
const QUERY_STATE = (stream) => JSON.stringify({ state: { querySettings: { mode: "mix", top_k: 33, chunk_top_k: 20, max_entity_tokens: 6000, max_relation_tokens: 8000, max_total_tokens: 30000, only_need_context: false, only_need_prompt: false, stream, history_turns: 0, user_prompt: "", disable_user_prompt_prefix: false, enable_rerank: false } }, version: 1 });

/** Opens an entry of a server in a fresh browser profile that already holds `store`, and hands the test a small driver. */
async function visit(server, entry, store, test, hash = "") {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US" });
  try {
    const page = await context.newPage(), requests = [];
    const isApi = (u) => !/\/(webui|workspace|static|customization|favicon|docs)\b/.test(u.pathname);
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.port === String(SERVERS[server].port) && isApi(u)) {
        const entry = { method: r.method(), path: u.pathname, url: r.url(), body: r.postData() ?? "", headers: r.headers(), at: Date.now() };
        requests.push(entry);
        r.allHeaders().then((h) => (entry.headers = h), () => {});
      }
    });
    // Filled in from a page of the same origin that runs none of the WebUI's code.
    await page.goto(`${url(server)}/health`);
    await page.evaluate((s) => Object.entries(s).forEach(([k, v]) => localStorage.setItem(k, v)), { [SETTINGS]: settings(), ...store });
    requests.length = 0;
    const home = `${url(server)}/${entry}/`;
    await page.goto(home + hash);
    const composer = () => page.locator('input[placeholder*="Enter your query"], textarea[placeholder*="Enter your query"]').filter({ visible: true });
    const password = () => page.locator('input[type="password"]').filter({ visible: true });
    const d = {
      page, requests, home, composer, password,
      storage: () => page.evaluate(() => ({ ...localStorage })),
      text: () => page.locator("body").innerText(),
      /** Whether a screen of the application is on show: the admin's tabs, or the box to ask a question. */
      app: async () => (await composer().count()) > 0 || (await page.getByRole("tab").filter({ visible: true }).count()) > 1,
      until: async (what, test, ms = 20000) => {
        for (const t0 = Date.now(); ; await sleep(250)) {
          if (await test().catch(() => false)) return;
          if (Date.now() - t0 > ms) throw new Error(`${server} ${entry}: ${what}; the page says: ${(await d.text().catch(() => "?")).replace(/\s+/g, " ").slice(0, 220)}`);
        }
      },
      signIn: async () => {
        await d.until("no login form", async () => {
          if (await password().count()) return true;
          const button = page.getByRole("button", { name: "Sign in", exact: true });
          if (await button.isEnabled({ timeout: 500 }).catch(() => false)) await button.click();
          return false;
        });
        need(!(await d.app()), `${server} ${entry}: the application shows beside the login form`);
        await page.locator('form input:not([type="password"]):not([type="checkbox"])').first().fill(USER);
        await password().fill(PASS);
        await password().press("Enter");
        await d.until("the application did not open after the login", d.app);
      },
      enterAsGuest: async () => {
        if (entry === "workspace") {
          const button = page.getByRole("button", { name: "Enter workspace" });
          await d.until("no Enter workspace button", () => button.isEnabled({ timeout: 500 }));
          need(!(await d.storage())[TOKEN], "workspace: a guest token was stored before the visitor chose to enter");
          await button.click();
        }
        await d.until("the application did not open for a guest", d.app);
      },
      /** Sends a question, straight to the model so that no documents are needed. */
      ask: async () => {
        if (entry === "webui") await page.getByRole("tab", { name: "Retrieval" }).click();
        await d.until("no box to ask a question", async () => (await composer().count()) > 0);
        await composer().fill("/bypass what is the answer");
        await composer().press("Enter");
      },
      answered: () => d.until("the question was not answered", async () => (await d.text()).includes(ANSWER)),
      /** Requests that carry a bearer, or should: everything but the public ones. */
      sent: (path) => requests.filter((r) => r.path === path || (path.endsWith("/") && r.path.startsWith(path))),
      keyInput: () => page.evaluate(() => [...document.querySelectorAll("input, textarea")].some((i) => {
        const box = i.closest('[role="dialog"], [role="alertdialog"], form') ?? i;
        return i.getClientRects().length && /api[\s_-]*key/i.test([i.placeholder, i.getAttribute("aria-label"), i.name, i.id, box.innerText].join(" "));
      })),
    };
    await test(d, entry);
  } finally { await context.close(); }
}
/** Runs a test in both entries; every failure is told. */
async function inBoth(server, store, test, hash) {
  const problems = [];
  for (const entry of ENTRIES) await visit(server, entry, store, test, hash).catch((e) => problems.push(short(e)));
  need(!problems.length, problems.join(" / "));
}
const short = (e) => String(e.message ?? e).replace(/\s+/g, " ").slice(0, 600);
async function check(id, test) {
  try { await test(); console.log(`CHECK ${id} pass`); } catch (e) { console.log(`CHECK ${id} fail ${short(e)}`); }
}
const as = (r) => claims(r.headers.authorization ?? "").sub ?? "nobody";
/** Every request on these paths was sent, and by this user. */
const allBy = (d, who, ...paths) => paths.forEach((p) => {
  const list = d.sent(p);
  need(list.length, `${d.home}: no request to ${p}`);
  need(list.every((r) => as(r) === who), `${d.home}: ${p} sent as ${list.map(as).join(", ")}, not ${who}`);
});

// ---- A server with an API key and no accounts

const GUIDES = /AUTH_ACCOUNTS|\b(configur|set(ting)? up|add|creat|enabl|requir)\w*\b[^.]*\baccounts?\b|\baccounts?\b[^.]*\b(configur|set up|requir)/i;
const guidance = async (d) => {
  await d.until("no message to configure accounts", async () => GUIDES.test(await d.text()));
  await sleep(1500);
  need(GUIDES.test(await d.text()), `${d.home}: the message went away`);
  need(!(await d.app()), `${d.home}: an application screen is on show`);
  need(!(await d.password().count()), `${d.home}: a password or key input is on show`);
  need(!(await d.keyInput()), `${d.home}: a key input is on show`);
};
for (const entry of ENTRIES)
  await check(`key-only-guidance-${entry === "webui" ? "admin" : entry}`, async () => {
    for (const [server, hash] of [["key", ""], ["key", "#/login"], ["keyArg", ""]]) await visit(server, entry, {}, guidance, hash);
  });

const oldGuest = await guestToken("key"), oldUser = (await login("account")).access_token;
await check("key-only-no-loops", async () => {
  for (const token of [null, oldGuest, oldUser])
    await inBoth("key", token ? { [TOKEN]: token } : {}, async (d, entry) => {
      const where = `${entry} with ${token === oldGuest ? "an old guest token" : token ? "an old account token" : "no token"}`;
      await sleep(12000);
      need(!(await d.app()), `${where}: an application screen is on show`);
      const stored = (await d.storage())[TOKEN];
      need(!stored || stored === token, `${where}: a new guest token was stored`);
      const count = {};
      for (const r of d.requests) count[`${r.method} ${r.path}`] = (count[`${r.method} ${r.path}`] ?? 0) + 1;
      need(!count["POST /login"], `${where}: it tried to log in`);
      const many = Object.entries(count).filter(([, n]) => n > 6);
      need(!many.length, `${where}: in 12 seconds ${many.map(([p, n]) => `${n} times ${p}`).join(", ")}`);
    });
});

// ---- The key

const carriesKey = (r) => "x-api-key" in r.headers || [r.url, r.body, ...Object.values(r.headers)].some((v) => v.includes(LEGACY));
const noKey = (d) => { const bad = d.requests.filter(carriesKey); need(!bad.length, `${d.home}: a key went out with ${[...new Set(bad.map((r) => `${r.method} ${r.path}`))].join(", ")}`); };
await check("no-key-sent", async () => {
  const problems = [];
  for (const [server, stream] of [["both", true], ["both", false], ["open", true], ["open", false]])
    await inBoth(server, { [QUERY_SETTINGS]: QUERY_STATE(stream) }, async (d) => {
      try {
        await (server === "open" ? d.enterAsGuest() : d.signIn());
        await d.ask();
        const path = stream ? "/query/stream" : "/query";
        await d.until(`no request to ${path}`, async () => d.sent(path).length > 0);
        await sleep(1500);
      } finally { noKey(d); }
    }).catch((e) => problems.push(short(e)));
  need(!problems.length, problems.join(" / "));
});

await check("no-key-dialog", async () => {
  const problems = [];
  for (const detail of ["Invalid API Key", "API Key required"])
    await inBoth("both", {}, async (d, entry) => {
      await d.signIn();
      await d.page.route(/\/(health|auth\/verify|query|query\/stream|documents\/[^?]*)(\?.*)?$/, (r) => r.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ detail }) }));
      await d.ask();
      for (let i = 0; i < 40; i++) { need(!(await d.keyInput()), `${entry}: "${detail}" opened a key input`); await sleep(500); }
      need(d.sent("/query/stream").length === 1, `${entry}: the refused question was sent ${d.sent("/query/stream").length} times`);
    }).catch((e) => problems.push(short(e)));
  need(!problems.length, problems.join(" / "));
});

const state = (raw) => JSON.parse(raw ?? "{}").state ?? {};
await check("legacy-key-removed", async () => {
  const problems = [];
  const old = { querySettings: { mode: "local", top_k: 33, stream: true, history_turns: 0 }, retrievalHistory: [{ role: "user", content: "an old question" }] };
  for (const [server, version, extra] of [["open", 22, {}], ["key", 22, {}], ["open", 21, old]])
    await inBoth(server, { [SETTINGS]: settings(extra, version), "another-app": "kept", ...(version === 22 ? { [QUERY_SETTINGS]: QUERY_STATE(true) } : {}) }, async (d, entry) => {
      const where = `${entry}, ${server} server, storage version ${version}`;
      const look = async (when) => {
        const s = await d.storage(), now = state(s[SETTINGS]);
        need(!JSON.stringify(s).includes(LEGACY), `${where}: the key is still in the browser ${when}`);
        need(!("apiKey" in now) || now.apiKey == null, `${where}: apiKey is ${now.apiKey} ${when}`);
        need(now.theme === "dark" && now.language === "en" && now.documentsPageSize === 20 && now.userPromptHistory?.includes("keep this prompt"), `${where}: other settings were lost ${when}: ${JSON.stringify(now).slice(0, 200)}`);
        need(s["another-app"] === "kept", `${where}: another key was removed ${when}`);
        need(state(s[QUERY_SETTINGS]).querySettings?.top_k === 33, `${where}: the query settings were lost ${when}`);
        if (version === 21) need((s["lightrag::webui-retrieval-history"] ?? "").includes("an old question"), `${where}: the history was lost ${when}`);
      };
      await sleep(4000);
      await look("after opening the page");
      if (server === "open") { await d.enterAsGuest(); await d.ask(); await d.answered(); }
      await d.page.reload();
      await sleep(3000);
      await look("after a reload");
    }).catch((e) => problems.push(short(e)));
  need(!problems.length, problems.join(" / "));
});

await check("newer-storage-untouched", () => {
  const newer = JSON.stringify({ state: { theme: "dark", language: "en", apiKey: LEGACY, fromTheFuture: { a: 1 } }, version: 99 });
  return inBoth("open", { [SETTINGS]: newer }, async (d) => {
    await d.enterAsGuest();
    await d.ask();
    await d.answered();
    need((await d.storage())[SETTINGS] === newer, `${d.home}: the newer settings were rewritten`);
    noKey(d);
  });
});

// ---- The server

const bearer = (t) => ({ authorization: `Bearer ${t}` });
/** What /auth-status says of the deployment: everything but the token, which changes each time. */
const status = async (name) => { const { access_token, ...rest } = await json(`${url(name)}/auth-status`); return rest; };
await check("discovery", async () => {
  const open = JSON.stringify(await status("open"));
  for (const name of ["key", "keyArg"]) need(JSON.stringify(await status(name)) !== open, `${name === "key" ? "LIGHTRAG_API_KEY" : "--key"}: /auth-status reads the same as on a fully open server`);
  for (const name of Object.keys(SERVERS)) need(!(await (await fetch(`${url(name)}/auth-status`)).text()).includes(KEY), `${name}: /auth-status gives the key away`);
});

await check("discovery-compatible", async () => {
  for (const name of Object.keys(SERVERS)) {
    const accounts = "AUTH_ACCOUNTS" in SERVERS[name].env, s = await json(`${url(name)}/auth-status`);
    const want = accounts ? { auth_configured: true, auth_mode: "enabled" } : { auth_configured: false, auth_mode: "disabled", token_type: "bearer", message: "Authentication is disabled. Using guest access." };
    for (const [k, v] of Object.entries(want)) need(s[k] === v, `${name}: ${k} is ${JSON.stringify(s[k])}, was ${JSON.stringify(v)}`);
    for (const k of ["core_version", "api_version", "webui_title", "webui_description", "ai_content_notice_enabled"]) need(k in s, `${name}: ${k} is gone`);
    need(accounts ? !("access_token" in s) : claims(s.access_token ?? "").sub === "guest", `${name}: the guest token is ${accounts ? "given out" : "gone"}`);
    const l = await login(name);
    need(claims(l.access_token ?? "").sub === (accounts ? USER : "guest") && l.auth_mode === want.auth_mode, `${name}: /login answers as ${claims(l.access_token ?? "").sub}, ${l.auth_mode}`);
  }
});

await check("backend-auth-unchanged", async () => {
  // The status codes of the version before the change, for each combination of a token and a key.
  const keyOnly = "403 403 401 401 403 200 403 200 403 401 401 403 403 401 401 403 200 403 200 403 401 401";
  const WANT = {
    open: "200 200 401 401 200 200 200 200 200 401 401 200 200 401 401 200 200 200 200 200 401 401",
    account: "401 200 401 401 401 401 401 200 200 401 401 401 200 401 401 401 401 401 200 200 401 401",
    both: "401 200 401 401 401 200 401 200 200 401 401 401 200 401 401 401 200 401 200 200 401 401",
    key: keyOnly, keyArg: keyOnly,
  };
  const good = { "x-api-key": KEY }, wrong = { "x-api-key": "wrong" }, junk = bearer("not-a-token");
  const problems = [];
  for (const name of Object.keys(SERVERS)) {
    const own = bearer((await login(name)).access_token), other = bearer(name === "account" || name === "both" ? oldGuest : oldUser);
    const got = [];
    for (const path of ["/documents/pipeline_status", "/auth/verify"])
      for (const headers of [{}, own, other, junk, { authorization: "Bearer " }, good, wrong, { ...own, ...good }, { ...own, ...wrong }, { ...junk, ...good }, { ...other, ...good }]) got.push((await fetch(url(name) + path, { headers })).status);
    if (got.join(" ") !== WANT[name]) problems.push(`${name}: ${got.join(" ")}, was ${WANT[name]}`);
  }
  need(!problems.length, problems.join(" / "));
});

// ---- Accounts

await check("account-flow", async () => {
  for (const server of ["account", "both"])
    await inBoth(server, {}, async (d, entry) => {
      await d.signIn();
      await d.ask();
      await d.answered();
      allBy(d, USER, "/query/stream", ...(entry === "webui" ? ["/documents/"] : []));
    });
});

await check("account-expiry", () => inBoth("both", {}, async (d, entry) => {
  await d.signIn();
  const refused = /\/(query|query\/stream|auth\/verify|documents\/[^?]*)(\?.*)?$/;
  await d.page.route(refused, (r) => r.fulfill({ status: 401, contentType: "application/json", body: '{"detail":"Invalid token"}' }));
  await d.ask().catch(() => {}); // The admin's own polling may meet the refusal first.
  await d.until("still in the application after its token was refused", async () => !(await d.app()));
  need(!(await d.keyInput()), `${entry}: a key input opened`);
  need(claims((await d.storage())[TOKEN] ?? "").sub !== "guest", `${entry}: it became a guest`);
  await d.page.unroute(refused);
  await d.signIn();
  await d.ask();
  await d.answered();
}));

// ---- Guests

await check("guest-flow", () => inBoth("open", {}, async (d, entry) => {
  await d.enterAsGuest();
  await d.ask();
  await d.answered();
  allBy(d, "guest", "/query/stream", ...(entry === "webui" ? ["/documents/"] : []));
}));

await check("guest-refresh", async () => {
  for (const [stream, path] of [[true, "/query/stream"], [false, "/query"]])
    await inBoth("open", { [QUERY_SETTINGS]: QUERY_STATE(stream) }, async (d, entry) => {
      await d.enterAsGuest();
      await sleep(1500);
      const before = d.requests.length;
      await d.page.route(new RegExp(`${path}$`), (r) => r.fulfill({ status: 401, contentType: "application/json", body: '{"detail":"Invalid token"}' }), { times: 1 });
      await d.ask();
      await d.answered();
      need(d.sent(path).length === 2, `${entry}: ${path} was sent ${d.sent(path).length} times`);
      need(d.requests.slice(before).some((r) => r.path === "/auth-status"), `${entry}: no new guest token was fetched`);
      allBy(d, "guest", path);
    });
});

await check("token-renewal", async () => {
  for (const server of ["open", "both"])
    await visit(server, "webui", {}, async (d) => {
      await (server === "open" ? d.enterAsGuest() : d.signIn());
      await sleep(1500);
      const fresh = server === "open" ? await guestToken("open") : (await login("both")).access_token;
      need(fresh !== (await d.storage())[TOKEN], "the test's new token is the old one");
      let renewed = false;
      await d.page.route(/\/documents\//, async (r) => {
        const response = await r.fetch();
        await r.fulfill({ response, headers: { ...response.headers(), ...(renewed ? {} : { "x-new-token": fresh }) } });
        renewed = true;
      });
      await d.until("no request was answered with a new token", async () => renewed, 45000);
      await sleep(500);
      await d.page.unroute(/\/documents\//);
      need((await d.storage())[TOKEN] === fresh, `${server}: the new token was not stored`);
      await d.ask();
      await d.answered();
      need(d.sent("/query/stream").at(-1).headers.authorization === `Bearer ${fresh}`, `${server}: the next question went out with another token`);
    });
});

await check("migrated-user", () => inBoth("both", { [TOKEN]: oldGuest }, async (d) => {
  await d.signIn();
  await d.ask();
  await d.answered();
  allBy(d, USER, "/query/stream");
}));

// ---- Translations

await check("guidance-translated", async () => {
  const said = {};
  for (const language of ["en", "zh", "fr", "ar", "zh_TW", "ru", "ja", "de", "uk", "ko", "vi", "id"])
    await visit("key", "webui", { [SETTINGS]: settings({ language, languageUserSelected: true }) }, async (d) => {
      await d.until("nothing on the page", async () => (await d.text()).trim().length > 30);
      await sleep(1500);
      said[language] = (await d.text()).split("\n").map((l) => l.trim()).filter((l) => l.split(/\s+/).filter((w) => /^[a-z,.']+$/i.test(w)).length >= 5); // Sentences, not setting names or examples.
    });
  need(GUIDES.test(said.en.join(" ")), "no message in English to compare with");
  const same = Object.keys(said).filter((l) => l !== "en" && said[l].some((line) => said.en.includes(line)));
  need(!same.length, `English text in ${same.join(", ")}`);
});

await browser.close();
process.exit(0);
