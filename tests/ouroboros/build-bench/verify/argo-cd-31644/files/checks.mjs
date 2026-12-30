// Opens the application's page in Chromium at several window widths, with different health messages, and finds out what
// a person can read there: the letters that are painted and not cut off, before and after pointing at or clicking the
// message. No class or component of the message is assumed, only the text itself.
//   node checks.mjs <built UI> <screenshots folder>
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { serve } from "./server.mjs";

const { chromium } = createRequire("/work/argo-browser/package.json")("playwright");
const [dist, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });

const ISSUE = "Caused by apiextensions.k8s.io/CustomResourceDefinition:applicationsets.argoproj.io";
const LONG = "Caused by monitoring.coreos.com/PrometheusRule:observability-platform/kube-prometheus-stack-kubernetes-system-controller-manager: "
  + "the server could not find the requested resource while running the health check, because the conversion webhook at "
  + "https://prometheus-operator.observability-platform.svc.cluster.local:443/convert?timeout=30s answered with "
  + "x509: certificate signed by unknown authority; the last eleven attempts failed in the same way and the next one starts in four minutes.";
const SHORT = "Waiting for the rollout to finish";
const TWO_LINES = "Waiting for deployment rollout to finish: 1 out of 3 new replicas have been updated so far";
const WIDTHS = [1100, 1280, 1440, 1920];

const ui = await serve(dist);
const browser = await chromium.launch();

/** In the page: every letter a person can see, with its place, and whether it is in the status panel. */
const LETTERS = () => {
  const panelOf = (el) => el.closest(".application-status-panel");
  const out = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walk.nextNode());) {
    const el = node.parentElement;
    if (!node.data.trim() || !el || ["SCRIPT", "STYLE"].includes(el.tagName) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const clips = [];
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.display === "inline" || s.display === "contents") continue;
      if (s.overflowX !== "visible" || s.overflowY !== "visible") clips.push({ box: a.getBoundingClientRect(), x: s.overflowX, y: s.overflowY });
    }
    const range = document.createRange(), panel = panelOf(el);
    for (let i = 0; i < node.data.length; i++) {
      if (/[\s\u200b\u00ad\u2060]/.test(node.data[i])) continue;
      range.setStart(node, i); range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      let x = r.x + r.width / 2, y = r.y + r.height / 2, seen = true;
      for (const { box, x: ox, y: oy } of clips) {
        const scrolls = (o) => o === "auto" || o === "scroll";
        if (x < box.left || x > box.right) { if (scrolls(ox)) x = Math.min(Math.max(x, box.left + 1), box.right - 1); else if (ox !== "visible") seen = false; }
        if (y < box.top || y > box.bottom) { if (scrolls(oy)) y = Math.min(Math.max(y, box.top + 1), box.bottom - 1); else if (oy !== "visible") seen = false; }
      }
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) seen = false;
      // In the panel, a letter under a neighbor's content can't be read.
      if (seen && panel) { const top = document.elementFromPoint(x, y); if (top && !top.contains(el) && !el.contains(top)) seen = false; }
      if (seen) out.push({ c: node.data[i], panel: !!panel, top: r.top, bottom: r.bottom, left: r.left, right: r.right });
    }
  }
  return out;
};
const bare = (s) => s.replace(/\s/g, "");
/** The places where the whole message can be read, as runs of letters. */
const find = (letters, message) => {
  const text = letters.map((l) => l.c).join(""), want = bare(message), runs = [];
  for (let at = text.indexOf(want); at >= 0; at = text.indexOf(want, at + 1)) runs.push(letters.slice(at, at + want.length));
  return runs;
};
const box = (run) => ({ top: Math.min(...run.map((l) => l.top)), bottom: Math.max(...run.map((l) => l.bottom)), left: Math.min(...run.map((l) => l.left)), right: Math.max(...run.map((l) => l.right)) });
/** The visible part of the message in the panel: as much of its beginning as shows. */
const start = (letters, message) => {
  const inPanel = letters.filter((l) => l.panel), text = inPanel.map((l) => l.c).join(""), want = bare(message);
  for (let n = want.length; n >= 8; n--) { const at = text.indexOf(want.slice(0, n)); if (at >= 0) return inPanel.slice(at, at + n); }
  return null;
};

async function open(message, width) {
  ui.say(message);
  const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
  await page.goto(`${ui.url}/applications/argocd/demo`);
  await page.locator(".application-status-panel").getByText("Unknown").first().waitFor({ timeout: 60000 });
  await page.getByText("Add the demo application").first().waitFor({ timeout: 20000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  const v = {
    page, letters: () => page.evaluate(LETTERS), close: () => context.close(),
    shot: (name) => page.screenshot({ path: join(shots, `${name}-${width}.png`) }),
    /** Rests the pointer on the message, and resolves with the letters seen then and the native tooltip there. */
    point: async () => {
      const seen = start(await v.letters(), message);
      if (!seen) return null;
      const b = box(seen.slice(0, 6)), x = (b.left + b.right) / 2, y = (seen[0].top + seen[0].bottom) / 2;
      await page.mouse.move(x, y + 1); await page.mouse.move(x, y, { steps: 3 });
      await page.waitForTimeout(1200);
      const title = await page.evaluate(([x, y]) => { for (let e = document.elementFromPoint(x, y); e; e = e.parentElement) if (e.title) return e.title; return ""; }, [x, y]);
      return { x, y, part: box(seen), letters: await v.letters(), title };
    },
  };
  return v;
}

/** How a person gets to read the whole message ("shown", "pointing", "clicking" or null), and what pointing at it did. */
async function reads(v, message) {
  if (find(await v.letters(), message).length) return { how: "shown" };
  const p = await v.point();
  if (!p) return { how: null };
  if (find(p.letters, message).length || bare(p.title).includes(bare(message))) return { how: "pointing", p };
  await v.page.mouse.click(p.x, p.y); await v.page.waitForTimeout(800);
  if (find(await v.letters(), message).length) return { how: "clicking" };
  await v.page.keyboard.press("Escape");
  // Anything else to click in the App Health box, such as "show more".
  const item = v.page.locator(".application-status-panel > *").first();
  const more = item.locator("button, a, [role=button], [aria-expanded], summary");
  for (let i = 0; i < await more.count(); i++) {
    await more.nth(i).click({ timeout: 2000 }).catch(() => {});
    await v.page.waitForTimeout(800);
    if (find(await v.letters(), message).length) return { how: "clicking" };
  }
  return { how: null };
}

const results = { "issue-message-shown": [], "long-message-readable": [], "no-blank-gap": [], "tooltip-only-when-cut": [], "tooltip-placement": [] };
const visit = async (ids, name, message, width, look) => {
  let v;
  try { v = await open(message, width); await look(v); await v.shot(name); } catch (e) { for (const id of ids) results[id].push(`${width} px wide: could not be checked: ${String(e.message).split("\n")[0]}`); await v?.shot(`${name}-error`).catch(() => {}); }
  await v?.close();
};

for (const width of WIDTHS) {
  await visit(["issue-message-shown", "no-blank-gap", "tooltip-only-when-cut"], "issue", ISSUE, width, async (v) => {
    const letters = await v.letters(), whole = find(letters, ISSUE)[0], part = start(letters, ISSUE);
    console.log(width, "issue", whole ? "whole" : `up to ${part?.map((l) => l.c).join("").slice(-20)}`);
    if (!whole) results["issue-message-shown"].push(`${width} px wide: the issue's message is cut off after "${part?.map((l) => l.c).join("").slice(-24) ?? ""}"`);
    const status = letters.filter((l) => l.panel), at = status.map((l) => l.c).join("").indexOf("Unknown");
    const gap = part && part[0].top - box(status.slice(at, at + 7)).bottom;
    console.log(width, "gap", gap);
    if (gap === null) results["no-blank-gap"].push(`${width} px wide: the message is not in the panel`);
    else if (gap > 15) results["no-blank-gap"].push(`${width} px wide: ${gap.toFixed(0)} px are blank between the status and its message`);
    if (whole) await quiet(v, ISSUE, width);
  });
  await visit(["long-message-readable", "tooltip-placement"], "long", LONG, width, async (v) => {
    const { how, p } = await reads(v, LONG);
    console.log(width, "long", how);
    if (!how) results["long-message-readable"].push(`${width} px wide: a message of ${LONG.length} letters can't be read to its end, by looking, pointing or clicking`);
    if (how !== "pointing") return;
    const popup = find(p.letters, LONG).map(box)[0];
    if (!popup) return;
    console.log(width, "popup", JSON.stringify(popup), "message", JSON.stringify(p.part));
    if (popup.top < p.part.bottom - 3) results["tooltip-placement"].push(`${width} px wide: the tooltip begins ${(p.part.bottom - popup.top).toFixed(0)} px above the message's lower edge, with the window empty below`);
  });
}
/** A message that shows in full gets no tooltip that says it again. */
async function quiet(v, message, width) {
  const p = await v.point(), again = find(p.letters, message).length > 1 || bare(p.title).includes(bare(message));
  if (again) results["tooltip-only-when-cut"].push(`${width} px wide: "${message.slice(0, 30)}..." shows in full, and pointing at it shows it again`);
}
for (const [name, message] of [["short", SHORT], ["two-lines", TWO_LINES]]) for (const width of [1280, 1920]) {
  await visit(["tooltip-only-when-cut"], name, message, width, async (v) => { const whole = find(await v.letters(), message).length; console.log(width, name, whole); if (whole) await quiet(v, message, width); });
}
await browser.close(); ui.close();
for (const [id, bad] of Object.entries(results)) console.log(`CHECK ${id} ${bad.length ? `fail ${bad.join("; ")}` : "pass"}`);
