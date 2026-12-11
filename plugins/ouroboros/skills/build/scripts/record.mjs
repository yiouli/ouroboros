#!/usr/bin/env node
// Records a walk in a headless browser to a .webm clip, signed in as the project's test user.
//
// Usage: node record.mjs <scenario.mjs> <out.webm> [<url pattern>]
//   scenario.mjs  default-exports async (page) => { ...the steps a user takes... }
//   out.webm      where the clip goes; its folder is made when missing
//   url pattern   a regular expression; the run fails when the walk ends on a matching URL, such as a sign-in
//                 page, which means the saved sign-in has expired
//
// Playwright, the browser and the test user's saved sign-in come from `ob browser-state`, so nothing is
// installed here. Without a saved sign-in the walk runs signed out.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [scenarioFile, outPath, signInPattern] = process.argv.slice(2);
if (!scenarioFile || !outPath) {
  console.error("usage: node record.mjs <scenario.mjs> <out.webm> [<url pattern>]");
  process.exit(2);
}

const ob = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/ob");
const browserState = (...flags) => execFileSync(ob, ["browser-state", "--profile", "test", ...flags], { encoding: "utf8" }).trim();
const { chromium } = createRequire(import.meta.url)(browserState("--module"));
const state = browserState();
const channel = browserState("--channel");

const out = resolve(outPath);
mkdirSync(dirname(out), { recursive: true });
const videoDir = mkdtempSync(join(dirname(out), ".record-"));
const size = { width: 1280, height: 800 };
const scenario = (await import(pathToFileURL(resolve(scenarioFile)).href)).default;

const browser = await chromium.launch(channel === "chrome" ? { channel: "chrome" } : {});
const context = await browser.newContext({
  ...(existsSync(state) ? { storageState: state } : {}),
  viewport: size,
  recordVideo: { dir: videoDir, size },
});
const page = await context.newPage();
let failure = "";
try {
  await scenario(page);
  // A last beat on the final screen, so the clip doesn't end the moment the walk does.
  await page.waitForTimeout(1500);
  if (signInPattern && new RegExp(signInPattern).test(page.url())) failure = `the walk ended on ${page.url()}: the saved sign-in has expired`;
} catch (e) {
  failure = `the scenario failed: ${e.message}`;
}
const video = page.video();
await context.close();
await browser.close();
renameSync(await video.path(), out);
rmSync(videoDir, { recursive: true, force: true });

if (failure) {
  console.error(`record.mjs: ${failure}; the clip up to there is ${out}`);
  process.exit(1);
}
console.log(out);
