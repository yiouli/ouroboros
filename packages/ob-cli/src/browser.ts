/**
 * `ob browser-mcp --profile vendor`: the vendor browser, Playwright MCP on a persistent profile of its
 * own, for reading vendors' web pages as the engineer.
 * `ob browser-mcp --profile test`: the test browser, Playwright MCP started fresh for each session from
 * the test user's saved sign-in, for verifying what a unit's users see and do in outside web apps.
 *
 * Claude Code starts the plugin's MCP servers when a session opens, and most sessions never use the
 * browser, so this starts as a lazy proxy. Until the first tool call it answers the handshake and
 * tools/list itself, from the saved handshake of the pinned Playwright MCP (browser-tools.ts), and
 * starts no Playwright. The first tools/call starts the real Playwright MCP, replays the handshake to
 * it, and forwards everything from then on.
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { savedHandshake } from "./browser-tools.js";
import { mainCheckout } from "./profile.js";

/** Pinned so a session never picks up an unreviewed browser server. Keep in step with browser-tools.ts. */
export const PLAYWRIGHT_MCP = "@playwright/mcp@0.0.83";

/** How the proxy starts Playwright MCP: the pinned package through npx, with these arguments. */
export function playwrightMcpCommand(args: string[]): [string, string[]] {
  return ["npx", ["-y", PLAYWRIGHT_MCP, ...args]];
}

/**
 * The vendor browser's arguments: a profile of its own on this machine, so a sign-in to a vendor's
 * web pages persists between sessions and stays apart from the product's test session.
 */
export function vendorBrowserArgs(userDataDir: string, outputDir: string): string[] {
  // Headless: the reads run in sessions with no display, such as a command center Slack session.
  // Only the sign-in, browser-login, opens a window.
  return ["--headless", "--user-data-dir", userDataDir, "--output-dir", outputDir];
}

const browserDir = (env = process.env): string => join(env.OB_STATE_HOME ?? join(homedir(), ".ouroboros"), "browser");

/** Where the vendor browser keeps its profile: under the state folder, never in a repo. */
export const vendorProfileDir = (env = process.env): string => join(browserDir(env), "vendor-profile");

/** The browser profiles ob serves: the engineer's own for vendors, and the project's test user. */
export type BrowserProfile = "vendor" | "test";

/**
 * The test user's saved sign-in for the repository at `cwd`: one file per repository, named after its
 * main checkout so every worktree finds the same one, under the state folder, never in a repo.
 */
export function testStateFile(cwd = process.cwd(), env = process.env): string {
  return join(browserDir(env), "test", `${basename(mainCheckout(cwd) ?? cwd)}.json`);
}

/**
 * The test browser's arguments: headless and isolated, each session starting from the saved sign-in,
 * so sessions run side by side and none changes the saved file.
 */
export function testBrowserArgs(stateFile: string, outputDir: string, channel = testChannel()): string[] {
  return ["--headless", "--isolated", "--storage-state", stateFile, "--output-dir", outputDir, ...(channel === "chrome" ? ["--browser", "chrome"] : [])];
}

/**
 * The browser the test user's sign-in and checks run in: the machine's Google Chrome when it has one, since
 * sign-in pages such as Slack's and Google's treat Playwright's bundled Chromium as a bot, else that Chromium.
 */
export function testChannel(path = process.env.PATH ?? ""): "chrome" | "chromium" {
  return chromePath(path) ? "chrome" : "chromium";
}

/** The machine's Google Chrome program, or undefined when it has none. */
export function chromePath(path = process.env.PATH ?? ""): string | undefined {
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return onPath("google-chrome", path) ?? onPath("google-chrome-stable", path) ?? (existsSync(mac) ? mac : undefined);
}

/** The Chrome profile the test user signs in on: kept between sign-ins, one per repository, never in a repo. */
export function testProfileDir(cwd = process.cwd(), env = process.env): string {
  return join(browserDir(env), "test-profile", basename(mainCheckout(cwd) ?? cwd));
}

/**
 * The sign-in window's arguments: Chrome started as a person starts it, with no automation switches, since
 * Google's sign-in refuses and Slack's challenges a browser that reports automation. The keychain switches
 * make Chrome encrypt cookies with the fixed key Playwright's Chrome reads them with.
 */
export function plainChromeArgs(profileDir: string, url: string): string[] {
  return [`--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--use-mock-keychain", url];
}

/** What the test browser says when the test user was never signed in on this machine. */
export const notSignedIn = (file: string): string =>
  `the test user is not signed in on this machine (${file} is missing). Run /ob:hello, which asks the owner to sign the test user in by typing \`! ob browser-login --profile test <url>\` in Claude Code`;

/**
 * `ob browser-login <url>`: Playwright's own browser from the same pinned package as the browser
 * server, headed, so a person signs in once and the browser finds it after. On the vendor profile it
 * opens the engineer's profile; on the test profile, on a machine without Chrome, it opens a fresh browser
 * and saves its cookies and local storage to `path` when the window closes.
 */
export function browserLoginCommand(url: string, profile: BrowserProfile, path: string): [string, string[]] {
  const where = profile === "vendor" ? ["--user-data-dir", path] : ["--save-storage", path];
  return ["npx", ["-y", "-p", PLAYWRIGHT_MCP, "playwright", "open", ...where, url]];
}

/**
 * Installs the Chromium of the pinned Playwright, the only browser ob drives, into Playwright's cache in the
 * home folder, apart from any project's dependencies; a no-op when it is there already.
 */
export function installChromium(stdio: "inherit" | "ignore", env = process.env): number {
  // Run from ob's own browser folder, never the project's, so no project's package.json is read or warned about.
  const cwd = browserDir(env);
  mkdirSync(cwd, { recursive: true });
  return spawnSync("npx", ["-y", "-p", PLAYWRIGHT_MCP, "playwright", "install", "chromium"], { cwd, stdio: stdio === "inherit" ? "inherit" : "ignore" }).status ?? 1;
}

/** The folder of the Playwright library ob's pinned Playwright MCP carries, so a driver's script imports it from
 *  there instead of from the project's dependencies; undefined when npx can't fetch it. */
export function playwrightModule(env = process.env): string | undefined {
  const cwd = browserDir(env);
  mkdirSync(cwd, { recursive: true });
  const r = spawnSync("npx", ["-y", "-p", PLAYWRIGHT_MCP, "sh", "-c", 'printf %s "$(dirname "$(dirname "$(command -v playwright)")")/playwright"'], { cwd, encoding: "utf8" });
  return r.status === 0 && r.stdout ? r.stdout : undefined;
}

/**
 * Opens a browser at a URL for a person to sign in, and returns its exit code once they close it. The test
 * user signs in through plain Chrome when the machine has it, else the pinned Chromium; either way the
 * sign-in replaces the saved one only when it holds a session cookie for the URL's site.
 */
export function browserLogin(url: string, profile: BrowserProfile = "vendor", env = process.env): number {
  if (profile === "vendor") {
    const dir = vendorProfileDir(env);
    mkdirSync(dir, { recursive: true });
    const [cmd, args] = browserLoginCommand(url, profile, dir);
    return spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1;
  }
  const file = testStateFile(process.cwd(), env);
  const tmp = `${file}.new`;
  mkdirSync(dirname(file), { recursive: true });
  rmSync(tmp, { force: true });
  const chrome = chromePath();
  if (chrome) {
    const dir = testProfileDir(process.cwd(), env);
    mkdirSync(dir, { recursive: true });
    const status = spawnSync(chrome, plainChromeArgs(dir, url), { stdio: "inherit" }).status ?? 1;
    return saveSignIn(tmp, file, url, status === 0 ? exportSignIn(dir, url, tmp, env) : status);
  }
  if (installChromium("inherit") !== 0) return 1;
  const [cmd, args] = browserLoginCommand(url, profile, tmp);
  return saveSignIn(tmp, file, url, spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1);
}

/** Opens the test user's Chrome profile headless with ob's pinned Playwright, loads the URL, and saves its cookies and local storage to `out`. */
function exportSignIn(profileDir: string, url: string, out: string, env = process.env): number {
  const mod = playwrightModule(env);
  if (!mod) { process.stderr.write(`ob browser-login: could not fetch ${PLAYWRIGHT_MCP} with npx to save the sign-in\n`); return 1; }
  const script = `const [mod, dir, url, out] = process.argv.slice(1);
(async () => {
  const ctx = await require(mod).chromium.launchPersistentContext(dir, { channel: "chrome", headless: true });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(url, { waitUntil: "load", timeout: 60000 }).catch(() => {});
  await ctx.storageState({ path: out });
  await ctx.close();
})().catch((e) => { console.error("ob browser-login: " + e.message); process.exit(1); });`;
  return spawnSync(process.execPath, ["-e", script, mod, profileDir, url, out], { stdio: "inherit" }).status ?? 1;
}

type SavedState = { cookies?: { domain: string; httpOnly: boolean }[] };

/** Whether a saved sign-in holds a session cookie (httpOnly) for the URL's site, which a signed-out page doesn't set. */
export function signedIn(state: SavedState, url: string): boolean {
  const site = new URL(url).hostname.split(".").slice(-2).join(".");
  return (state.cookies ?? []).some((c) => c.httpOnly && (c.domain.replace(/^\./, "") === site || c.domain.endsWith(`.${site}`)));
}

/** Moves the sign-in at `tmp` to `file` when the browser exited 0 and it holds a session cookie; otherwise deletes it and keeps `file`. */
export function saveSignIn(tmp: string, file: string, url: string, status: number): number {
  const state = status === 0 && existsSync(tmp) ? JSON.parse(readFileSync(tmp, "utf8")) as SavedState : undefined;
  if (!state || !signedIn(state, url)) {
    rmSync(tmp, { force: true });
    if (status !== 0) return status;
    process.stderr.write(`ob browser-login: no sign-in to ${new URL(url).hostname} was saved: the browser closed while signed out.${existsSync(file) ? ` ${file} is unchanged.` : ""} Run it again and close the window only once you are signed in.\n`);
    return 1;
  }
  renameSync(tmp, file);
  process.stdout.write(`ob browser-login: saved the sign-in to ${file}\n`);
  return 0;
}

export function onPath(cmd: string, path = process.env.PATH ?? ""): string | undefined {
  if (cmd.includes("/")) return cmd;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, cmd), constants.X_OK); return join(dir, cmd); } catch { /* next */ }
  }
  return undefined;
}

type EmptyMsg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: { protocolVersion?: string } };

/** The reply the empty server gives one JSON-RPC message, or undefined for a notification. */
export function emptyServerReply(msg: EmptyMsg, name: string): object | undefined {
  if (msg.id === undefined || msg.id === null) return undefined;
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return ok({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `${name} (not installed)`, version: "0" } });
    case "tools/list": return ok({ tools: [] });
    case "ping": return ok({});
    default: return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `${name} is not installed on this machine` } };
  }
}

export interface ChildLike { stdin: Writable; stdout: Readable; kill(signal?: NodeJS.Signals): void; on(event: "exit", fn: (code: number | null) => void): unknown }

export interface SavedHandshake { serverInfo: unknown; capabilities: unknown; instructions?: string; tools: unknown[] }

export interface LazyBrowserDeps {
  /** Spawns Playwright MCP with these arguments. */
  spawn(args: string[]): ChildLike;
  /** What the proxy answers to initialize and tools/list before the browser starts. */
  handshake: SavedHandshake;
  /** Resolves the session, returning the real child's arguments. */
  attach(): Promise<string[]>;
  input: Readable;
  output: Writable;
}

type Msg = { jsonrpc?: string; id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };

export function lazyBrowserProxy(deps: LazyBrowserDeps): { done: Promise<number> } {
  const write = (m: Msg) => deps.output.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let initialize: Msg | undefined;
  let current: ChildLike | undefined;
  let attached = false;
  let attaching: Promise<void> | undefined;
  let finish!: (code: number) => void;
  const done = new Promise<number>((r) => (finish = r));

  const pipe = (child: ChildLike, onLine: (m: Msg) => void) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m: Msg;
      try { m = JSON.parse(line) as Msg; } catch { return; }
      onLine(m);
    });
  };

  const send = (child: ChildLike, m: Msg) => child.stdin.write(JSON.stringify(m) + "\n");

  async function attach(): Promise<void> {
    const args = await deps.attach();
    const real = deps.spawn(args);
    // Replay the client's handshake to the real server and swallow its answer.
    await new Promise<void>((resolve, reject) => {
      const init: Msg = initialize ?? { jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ob-browser-mcp", version: "1" } } };
      const id = `ob-browser-init-${init.id}`;
      pipe(real, (m) => {
        if (m.id === id) {
          if (m.error) return reject(new Error(`the browser server refused the handshake: ${JSON.stringify(m.error)}`));
          send(real, { jsonrpc: "2.0", method: "notifications/initialized" });
          resolve();
        } else if (attached) write(m);
      });
      real.on("exit", (code) => { if (!attached) reject(new Error(`the browser server exited (${code ?? "signal"}) before its handshake`)); });
      send(real, { ...init, id });
    });
    current = real;
    attached = true;
    real.on("exit", (code) => finish(code ?? 0));
  }

  /** Before the browser starts: the handshake and tool list from the saved copy; notifications need no answer. */
  function answerSaved(m: Msg): unknown {
    if (m.id === undefined) return;
    const h = deps.handshake;
    if (m.method === "initialize") {
      const asked = (m.params as { protocolVersion?: string } | undefined)?.protocolVersion;
      return write({ id: m.id, result: { protocolVersion: asked ?? "2025-06-18", capabilities: h.capabilities, serverInfo: h.serverInfo, ...(h.instructions ? { instructions: h.instructions } : {}) } });
    }
    if (m.method === "tools/list") return write({ id: m.id, result: { tools: h.tools } });
    if (m.method === "ping") return write({ id: m.id, result: {} });
    write({ id: m.id, error: { code: -32601, message: `${m.method} is answered once the browser has started; call a browser tool first` } });
  }

  createInterface({ input: deps.input }).on("line", async (line) => {
    let m: Msg;
    try { m = JSON.parse(line) as Msg; } catch { return; }
    if (m.method === "initialize") initialize = m;
    if (attached) return send(current!, m);
    if (m.method !== "tools/call") return answerSaved(m);
    try {
      await (attaching ??= attach());
      send(current!, m);
    } catch (err) {
      attaching = undefined;
      write({ id: m.id, result: { isError: true, content: [{ type: "text", text: `No browser yet: ${err instanceof Error ? err.message : String(err)}, then call this tool again.` }] } });
    }
  });
  deps.input.on("end", () => { current?.kill("SIGTERM"); finish(0); });
  return { done };
}

/** Serves an MCP server with no tools, for a machine without npx. */
function serveEmpty(name: string): void {
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let msg: Parameters<typeof emptyServerReply>[0];
    try { msg = JSON.parse(line) as typeof msg; } catch { return; }
    const reply = emptyServerReply(msg, name);
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  });
}

/** The real browser server's arguments for a profile, or an error that says what the person must do first. */
export function profileArgs(profile: BrowserProfile, cwd = process.cwd(), env = process.env): string[] {
  if (profile === "vendor") return vendorBrowserArgs(vendorProfileDir(env), browserDir(env));
  const file = testStateFile(cwd, env);
  if (!existsSync(file)) throw new Error(notSignedIn(file));
  return testBrowserArgs(file, browserDir(env));
}

/** `ob browser-mcp --profile <vendor|test>`: the vendor or the test browser. */
export function browserMcp(profile: BrowserProfile = "vendor", env = process.env): void {
  if (!onPath("npx")) {
    process.stderr.write("ob browser-mcp: npx is not on PATH; serving no tools\n");
    serveEmpty(`${profile}-browser`);
    return;
  }
  const { done } = lazyBrowserProxy({
    spawn: (args) => spawn(...playwrightMcpCommand(args), { stdio: ["pipe", "pipe", "inherit"] }) as never,
    handshake: savedHandshake(),
    attach: async () => profileArgs(profile, process.cwd(), env),
    input: process.stdin,
    output: process.stdout,
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => process.stdin.emit("end"));
  done.then((code) => process.exit(code), (err) => {
    process.stderr.write(`ob browser-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

/**
 * `ob browser-check --profile test <url>`: opens the URL once in the test browser, headless and signed
 * in, and prints what the page shows: its final URL and title. A profile check matches that against
 * its expect, so a sign-in that expired shows as the sign-in page's URL.
 */
export async function browserCheck(url: string, env = process.env): Promise<number> {
  let args: string[];
  try { args = profileArgs("test", process.cwd(), env); } catch (err) {
    process.stderr.write(`ob browser-check: ${(err as Error).message}\n`);
    return 1;
  }
  if (testChannel() === "chromium" && installChromium("ignore") !== 0) { process.stderr.write("ob browser-check: installing the pinned Chromium failed\n"); return 1; }
  const [cmd, cmdArgs] = playwrightMcpCommand(args);
  const child = spawn(cmd, cmdArgs, { stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, (m: Msg) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    try { const m = JSON.parse(line) as Msg; if (typeof m.id === "number") replies.get(m.id)?.(m); } catch { /* not a reply */ }
  });
  let next = 0;
  const call = (method: string, params: unknown) => new Promise<Msg>((resolve) => {
    const id = ++next;
    replies.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const timeout = setTimeout(() => { process.stderr.write("ob browser-check: no answer from the browser in 120 s\n"); child.kill("SIGTERM"); process.exit(1); }, 120_000);
  try {
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ob-browser-check", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const r = await call("tools/call", { name: "browser_navigate", arguments: { url } });
    const result = r.result as { isError?: boolean; content?: { type: string; text?: string }[] } | undefined;
    const text = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
    const page = text.split("\n").filter((l) => /Page (URL|Title)/.test(l));
    process.stdout.write(`${(page.length ? page : [text || JSON.stringify(r.error)]).join("\n")}\n`);
    return result && !result.isError ? 0 : 1;
  } finally {
    clearTimeout(timeout);
    child.kill("SIGTERM");
  }
}
