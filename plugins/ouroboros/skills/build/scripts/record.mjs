#!/usr/bin/env node
// Records a walk in a headless browser, signed in as the project's test user, as one animated PNG: a slideshow
// of the screens the walk snaps, 1.5 s each, which a pull request plays inline like a GIF.
//
// Usage: node record.mjs <scenario.mjs> <out.png> [<url pattern>]
//   scenario.mjs  default-exports async (page, snap) => { ...the steps a user takes, with await snap() on each
//                 screen worth showing... }; the last screen is always added when it differs
//   out.png       where the animation goes; its folder is made when missing
//   url pattern   a regular expression; the run fails when the walk ends on a matching URL, such as a sign-in
//                 page, which means the saved sign-in has expired
//
// Playwright, the browser and the test user's saved sign-in come from `ob browser-state`, and the frames are
// joined in plain Node, so nothing is installed here. Without a saved sign-in the walk runs signed out.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";

const [scenarioFile, outPath, signInPattern] = process.argv.slice(2);
if (!scenarioFile || !outPath) {
  console.error("usage: node record.mjs <scenario.mjs> <out.png> [<url pattern>]");
  process.exit(2);
}

const ob = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/ob");
const browserState = (...flags) => execFileSync(ob, ["browser-state", "--profile", "test", ...flags], { encoding: "utf8" }).trim();
const { chromium } = createRequire(import.meta.url)(browserState("--module"));
const state = browserState();
const channel = browserState("--channel");
const scenario = (await import(pathToFileURL(resolve(scenarioFile)).href)).default;

const browser = await chromium.launch(channel === "chrome" ? { channel: "chrome" } : {});
const context = await browser.newContext({
  ...(existsSync(state) ? { storageState: state } : {}),
  viewport: { width: 1280, height: 800 },
});
const page = await context.newPage();
const frames = [];
// A screen the same as the one before adds no frame, so the last screen, always snapped, never shows twice.
const snap = async () => { const shot = await page.screenshot(); if (!frames.at(-1)?.equals(shot)) frames.push(shot); };
let failure = "";
try {
  await scenario(page, snap);
  await snap();
  if (signInPattern && new RegExp(signInPattern).test(page.url())) failure = `the walk ended on ${page.url()}: the saved sign-in has expired`;
} catch (e) {
  failure = `the scenario failed: ${e.message}`;
  await snap().catch(() => {});
}
await browser.close();

const out = resolve(outPath);
mkdirSync(dirname(out), { recursive: true });
if (frames.length) writeFileSync(out, apng(frames));

if (failure) {
  console.error(`record.mjs: ${failure}; the screens up to there are in ${out}`);
  process.exit(1);
}
console.log(`${out} (${frames.length} screens)`);

/** One looping animated PNG of same-sized PNG screenshots: each frame's image data is copied in unchanged. */
function apng(pngs) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const read = (png) => {
    const idat = [];
    let ihdr;
    for (let at = 8; at < png.length;) {
      const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), data = png.subarray(at + 8, at + 8 + len);
      if (type === "IHDR") ihdr = data;
      if (type === "IDAT") idat.push(data);
      at += 12 + len;
    }
    return { ihdr, idat };
  };
  const u32 = (...ns) => { const b = Buffer.alloc(4 * ns.length); ns.forEach((n, i) => b.writeUInt32BE(n, 4 * i)); return b; };
  const parsed = pngs.map(read);
  const ihdr = parsed[0].ihdr;
  if (parsed.some((p) => !p.ihdr.equals(ihdr))) throw new Error("record.mjs: the screenshots differ in size or format");
  let seq = 0;
  const parts = [pngs[0].subarray(0, 8), chunk("IHDR", ihdr), chunk("acTL", u32(parsed.length, 0))];
  parsed.forEach((p, i) => {
    // fcTL: sequence, size, offset 0,0, a 3/2-second delay, no dispose, no blend.
    const fctl = Buffer.concat([u32(seq++, ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), 0, 0), Buffer.from([0, 3, 0, 2, 0, 0])]);
    parts.push(chunk("fcTL", fctl));
    for (const d of p.idat) parts.push(i === 0 ? chunk("IDAT", d) : chunk("fdAT", Buffer.concat([u32(seq++), d])));
  });
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
