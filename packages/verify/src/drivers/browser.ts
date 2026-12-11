/**
 * The `browser` driver (catalog-reference.md, "steps for timeline"): one Chromium page for the
 * whole run, opened at the first call and closed when the run ends. As an action it takes `goto`, a
 * path on the target's `route` (default `web`, else its first) or a whole address, `click`,
 * `fill` with `text`, and `press`, a key, `on` an element when the call names one. As an
 * observation it takes `visible`, text or a selector that must be on the page, and `url`, a
 * substring or `/regex/` of the page's address. A selector starts with `#`, `.`, `[` or `//`, or
 * with an engine such as `css=` or `role=`; anything else is text on the page. A step that captures
 * `screenshot` keeps one, taken once its observation held.
 *
 * Playwright is the project's own when its root resolves one, else the one in the `modules` folder
 * the driver is given, as for the `browser` runner.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Driver, Observation, RunContext, RunEvidence, RunTarget } from "../run.js";
import { matches } from "../case-runners/text.js";
import { projectPlaywright } from "../case-runners/browser.js";
import { callOf, captures, nowIso, stepFile } from "./shared.js";

/** What the driver does to a page; Playwright's page, or a stand-in in a test. */
export interface BrowserPage {
  goto(url: string): Promise<void>;
  click(target: string): Promise<void>;
  fill(target: string, text: string): Promise<void>;
  /** Presses a key on an element, or on the page when `target` is empty. */
  press(target: string, key: string): Promise<void>;
  url(): string;
  visible(target: string): Promise<boolean>;
  screenshot(path: string): Promise<void>;
}
export interface BrowserSession { page: BrowserPage; close(): Promise<void> }
export interface BrowserDriverOptions {
  /** A node_modules folder that holds `playwright`, used when the project has none; default PIXIE_VERIFY_PLAYWRIGHT_MODULES. */
  modules?: string;
  /** Opens the run's page; default Chromium through Playwright. */
  open?: (root: string) => Promise<BrowserSession>;
}

const SELECTOR = /^([#.[]|\/\/|[a-z-]+=)/;

/** Chromium through the project's Playwright, or the one in `modules`. */
async function openChromium(root: string, modules: string | undefined): Promise<BrowserSession> {
  const own = projectPlaywright(root);
  const given = modules && existsSync(join(modules, "playwright/package.json")) ? join(modules, "playwright") : null;
  const dir = own ?? given;
  if (!dir) throw new Error(`no Playwright: the project at ${root} resolves none, and ${modules ? `${modules} holds none` : "no modules folder was given"}; ob tools ensure chromium installs it`);
  const pw = (await import(pathToFileURL(join(dir, "index.mjs")).href)) as { chromium: { launch(): Promise<any> } };
  const browser = await pw.chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  const at = (s: string) => (SELECTOR.test(s) ? page.locator(s) : page.getByText(s)).first();
  return {
    page: {
      goto: async (u) => { await page.goto(u); },
      click: async (s) => { await at(s).click(); },
      fill: async (s, v) => { await at(s).fill(v); },
      press: async (s, k) => { if (s) await at(s).press(k); else await page.keyboard.press(k); },
      url: () => page.url(),
      visible: async (s) => at(s).isVisible(),
      screenshot: async (p) => { await page.screenshot({ path: p }); },
    },
    close: async () => { await browser.close(); },
  };
}

export class BrowserDriver implements Driver {
  readonly name = "browser";
  readonly tools = ["chromium"];
  readonly about = {
    act: "Acts on a page in a browser the run keeps open. Takes one of goto (a path on route, default web, or a whole address), click (text or a selector), fill (a selector) with text, and press (a key) with on.",
    observe: "Reads the page. Takes visible (text or a selector that must be on the page) or url (a substring or /regex/ the address must match).",
  };
  /** Each run's page, kept by its evidence folder. */
  private readonly sessions = new Map<string, Promise<BrowserSession>>();

  constructor(readonly options: BrowserDriverOptions = {}) {}

  private session(t: RunTarget, out: RunEvidence): Promise<BrowserSession> {
    let s = this.sessions.get(out.dir);
    if (!s) {
      s = this.options.open ? this.options.open(t.root) : openChromium(t.root, this.options.modules ?? process.env.PIXIE_VERIFY_PLAYWRIGHT_MODULES);
      this.sessions.set(out.dir, s);
      s.catch(() => this.sessions.delete(out.dir));
    }
    return s;
  }

  async act(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "action", call);
    const { page } = await this.session(t, out);
    if (typeof c.goto === "string") {
      const route = typeof c.route === "string" ? c.route : t.urls.web !== undefined ? "web" : Object.keys(t.urls)[0];
      const base = route !== undefined ? t.urls[route] : undefined;
      const url = /^[a-z]+:\/\//i.test(c.goto) ? c.goto : base ? `${base.replace(/\/$/, "")}${c.goto}` : null;
      if (!url) throw new Error(`the browser driver's goto ${c.goto} is a path, and the target ${t.name} has no address${typeof c.route === "string" ? ` for the route "${c.route}"` : ""}`);
      await page.goto(url);
      return { ok: true, seen: `opened ${page.url()}`, at: nowIso(ctx) };
    }
    if (typeof c.click === "string") { await page.click(c.click); return { ok: true, seen: `clicked ${c.click}`, at: nowIso(ctx) }; }
    if (typeof c.fill === "string") { await page.fill(c.fill, String(c.text ?? "")); return { ok: true, seen: `filled ${c.fill}`, at: nowIso(ctx) }; }
    if (typeof c.press === "string") { await page.press(typeof c.on === "string" ? c.on : "", c.press); return { ok: true, seen: `pressed ${c.press}`, at: nowIso(ctx) }; }
    throw new Error("the browser driver's action is goto, click, fill or press");
  }

  async observe(call: unknown, t: RunTarget, out: RunEvidence, ctx: RunContext): Promise<Observation> {
    const c = callOf(this.name, "observation", call);
    const { page } = await this.session(t, out);
    let o: Observation;
    if (typeof c.visible === "string") {
      const ok = await page.visible(c.visible);
      o = { ok, seen: ok ? `"${c.visible}" is on ${page.url()}` : `no "${c.visible}" on ${page.url()}`, at: nowIso(ctx) };
    } else if (typeof c.url === "string") {
      const now = page.url();
      o = { ok: matches(now, c.url), seen: `the page is at ${now}`, at: nowIso(ctx), value: now };
    } else throw new Error("the browser driver's observation is visible or url");
    if (o.ok && captures(ctx, "screenshot")) {
      const name = `screenshot-${stepFile(ctx)}.png`;
      await page.screenshot(join(out.dir, name));
      out.claim("screenshot", name, true);
    }
    return o;
  }

  async finish(out: RunEvidence): Promise<void> {
    const s = this.sessions.get(out.dir);
    this.sessions.delete(out.dir);
    if (s) await (await s.catch(() => null))?.close();
  }
}
