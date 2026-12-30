// Opens each scene of scenes.mjs in JupyterLab, in both renderers, moves the time slider with the keyboard as a person
// can, and looks at the pixels of the map where each feature lies.
//   node checks.mjs <server root> <screenshots folder>
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LAYER, LAYER_NAME, geojson, project, scenes } from "./scenes.mjs";

const [root, shots, only] = process.argv.slice(2);
const require = createRequire(join(process.cwd(), "ui-tests/package.json"));
const { chromium } = require("@playwright/test");
const { PNG } = createRequire(require.resolve("@playwright/test/package.json"))("playwright-core/lib/utilsBundle");
const DAY = 86400000, START = Date.UTC(2024, 0, 1);
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const names = { openlayers: "OpenLayers", maplibre: "MapLibre" };

/** Opens a scene, and resolves with what the checks need of it. */
async function open(key, renderer) {
  const scene = scenes[key], file = `${key}-${renderer}`;
  writeFileSync(join(root, `${file}.geojson`), JSON.stringify(geojson(scene)));
  writeFileSync(join(root, `${file}.jGIS`), JSON.stringify(project(scene, renderer, `${file}.geojson`)));
  const context = await browser.newContext({ viewport: { width: 1700, height: 1000 } }), page = await context.newPage();
  await page.goto(`http://localhost:8888/lab/workspaces/${file}/tree/${file}.jGIS?reset`);
  await page.waitForFunction(() => Object.keys(window.jupytergisMaps ?? {}).length === 1, null, { timeout: 90000 });

  /** Which features show, read from the pixels at each one's place. */
  const look = async () => {
    const places = await page.evaluate((at) => {
      const map = Object.values(window.jupytergisMaps)[0], R = 6378137, rad = Math.PI / 180;
      const box = (map.getContainer?.() ?? map.getTargetElement()).getBoundingClientRect();
      return at.map(([lon, lat]) => {
        let p;
        if (map.project) { const q = map.project([lon, lat]); p = [q.x, q.y]; }
        else p = map.getPixelFromCoordinate([R * lon * rad, R * Math.log(Math.tan(Math.PI / 4 + lat * rad / 2))]);
        return p && [Math.round(box.x + p[0]), Math.round(box.y + p[1])];
      });
    }, scene.features.map((f) => f.at));
    if (places.some((p) => !p)) return null;
    const png = PNG.sync.read(await page.screenshot());
    return places.map(([x, y]) => { const i = (y * png.width + x) * 4; return Math.max(...png.data.subarray(i, i + 3)) - Math.min(...png.data.subarray(i, i + 3)) > 60; });
  };
  /** Waits until the map shows what it should, then makes sure it stays so. Resolves with what is wrong, or "". */
  const expect = async (should, when) => {
    const wrong = async () => {
      const seen = await look();
      if (!seen) return "the map is not ready";
      return scene.features.flatMap((f, i) => (seen[i] === should(f) ? [] : [`${f.name}${f.properties.kind ? ` (${f.properties.kind})` : ""} ${seen[i] ? "shows" : "is hidden"}`])).join(", ");
    };
    let bad;
    for (let i = 0; i < 24; i++) {
      bad = await wrong();
      if (!bad) { await page.waitForTimeout(500); bad = await wrong(); if (!bad) return ""; }
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: join(shots, `${file}-failed.png`) });
    return `${when}: ${bad}`;
  };

  const drawn = (f) => !f.never;
  let bad = await expect(drawn, "before the slider is used");
  if (bad) throw new Error(bad);
  await page.getByText(LAYER_NAME, { exact: true }).first().click();
  await page.getByTestId("temporal-controller-button").first().click();
  const slider = page.locator(".jp-gis-temporal-slider");
  await slider.waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelector("#time-step-select")?.value > 1e9, null, { timeout: 20000 });
  await page.waitForTimeout(500);

  /** Moves the slider by some steps, and resolves with the window it then stands for. */
  const move = async (steps) => {
    await slider.focus();
    for (let i = 0; i < Math.abs(steps); i++) { await page.keyboard.press(steps > 0 ? "ArrowRight" : "ArrowLeft"); await page.waitForTimeout(150); }
    const [value, step] = await page.evaluate(() => [Number(document.querySelector(".jp-gis-temporal-slider").value), Number(document.querySelector("#time-step-select").value)]);
    return { from: (value - START) / DAY, to: (value + step - START) / DAY };
  };
  const inside = (w) => (f) => drawn(f) && f.day !== null && f.day >= w.from && f.day <= w.to;
  const shot = (name) => page.screenshot({ path: join(shots, `${file}-${name}.png`) });
  return { page, move, inside, expect, drawn, shot, file, close: () => context.close() };
}

/** Moves the slider through the year and back. The window is one month wide, so it holds one date at most. */
async function sweep(v) {
  const seen = new Set();
  for (const steps of [2, 3, 2, -5]) {
    const w = await v.move(steps);
    const days = scenes[v.file.split("-")[0]].features.filter(v.inside(w)).map((f) => f.day);
    days.forEach((d) => seen.add(d));
    const bad = await v.expect(v.inside(w), `slider at days ${w.from.toFixed(0)} to ${w.to.toFixed(0)}`);
    if (bad) return bad;
  }
  await v.shot("moved");
  return seen.size < 2 ? "the slider never reached a second date" : "";
}

const close = async (v) => {
  await v.page.getByTestId("temporal-controller-button").first().click();
  return v.expect(v.drawn, "after the controller is closed");
};
/** The symbology in the file the user would save. */
const saved = async (v) => {
  await v.page.locator(".jGIS-Mainview").first().click({ position: { x: 5, y: 5 } }).catch(() => {});
  await v.page.keyboard.press("Control+s");
  // The check wrote the file on one line, and the application writes it on many.
  let text = "";
  for (let i = 0; i < 20 && !text.includes("\n"); i++) { await v.page.waitForTimeout(500); text = readFileSync(join(root, `${v.file}.jGIS`), "utf8"); }
  if (!text.includes("\n")) return "the document was not saved";
  const layer = JSON.parse(text).layers[LAYER];
  return JSON.stringify(layer.parameters.symbologyState).includes("time") ? "the saved file's symbology now holds the slider's dates" : "";
};

const results = {};
const note = (id, bad) => { (results[id] ??= []).push(bad); };
const plan = [
  ["openlayers", "points", "openlayers-slider"], ["maplibre", "points", "maplibre-slider"],
  ...["openlayers", "maplibre"].flatMap((r) => [[r, "shapes", "lines-and-areas"], [r, "guarded", "layer-conditions"], [r, "stacked", "several-symbology-layers"], [r, "heatmap", "heatmap"], [r, "undated", "undated-hidden"]]),
];
for (const [renderer, key, id] of plan.filter(([r, k]) => !only || only.split(",").includes(`${k}-${r}`))) {
  const say = (bad) => (bad ? `${names[renderer]}: ${bad}` : "");
  let v;
  try {
    v = await open(key, renderer);
    note(id, say(await sweep(v)));
    if (key === "points") { note("symbology-kept", say(await saved(v))); note("controller-closed", say(await close(v))); }
  } catch (e) { note(id, say(`could not be checked: ${String(e.message).split("\n")[0]}`)); if (key === "points") note("controller-closed", say("not reached")), note("symbology-kept", say("not reached")); await v?.shot("error").catch(() => {}); }
  await v?.close();
  console.log(renderer, key, JSON.stringify(results[id].at(-1)));
}
await browser.close();
for (const [id, bad] of Object.entries(results)) { const b = bad.filter(Boolean); console.log(`CHECK ${id} ${b.length ? `fail ${b.join("; ").slice(0, 900)}` : "pass"}`); }
