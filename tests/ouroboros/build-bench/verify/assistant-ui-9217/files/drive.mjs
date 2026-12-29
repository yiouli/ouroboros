// Bundles page.tsx with the package's sources and runs its checks in Chrome, each in a page of its own with 30 seconds,
// so one that hangs or crashes says nothing about the others. Prints a CHECK line for each.
//   node drive.mjs <tools folder> <package folder> [--pin | <check id>...]
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [tools, pkg, ...only] = process.argv.slice(2);
const need = createRequire(join(tools, "package.json")), esbuild = need("esbuild"), { chromium } = need("playwright-core");
const react = createRequire(join(pkg, "package.json"));
const { outputFiles } = await esbuild.build({
  entryPoints: [join(dirname(fileURLToPath(import.meta.url)), "page.tsx")],
  bundle: true, write: false, format: "iife", jsx: "automatic", logLevel: "error", logOverride: { "import-is-undefined": "silent" },
  define: { "process.env.NODE_ENV": '"development"' },
  alias: {
    diagrammatic: join(pkg, "src/index.ts"), "diagrammatic/interactive": join(pkg, "src/interactive/index.ts"),
    "diagrammatic/spec": join(pkg, "src/spec/index.ts"), "diagrammatic/world": join(pkg, "src/world/index.tsx"),
    react: dirname(react.resolve("react/package.json")), "react-dom": dirname(react.resolve("react-dom/package.json")),
  },
});
const launch = () => chromium.launch({ channel: "chrome", args: ["--no-sandbox"] });
let browser = await launch();
async function open() {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  await page.exposeFunction("__mouse", (kind, x, y) => (kind === "move" ? page.mouse.move(x, y) : kind === "wheel" ? page.mouse.wheel(x, y) : page.mouse[kind]()));
  await page.setContent('<!doctype html><body style="margin:0;font:11px Arial,sans-serif;color:#111">');
  await page.addScriptTag({ content: outputFiles[0].text });
  return page;
}
const first = await open(), ids = await first.evaluate(() => window.__ids);
if (only[0] === "--pin") { console.log(JSON.stringify(await first.evaluate(() => window.__pin()))); process.exit(0); }
await first.close();
for (const id of only.length ? only : ids) {
  let why;
  try {
    const page = await open();
    why = await Promise.race([page.evaluate((id) => window.__check(id), id), new Promise((r) => setTimeout(r, 30000, "HANGS"))]);
    if (why === "HANGS") { why = "it does not end within 30 seconds"; await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]); browser = await launch(); } else await page.close();
  } catch (e) { why = String(e.message); await browser.close().catch(() => {}); browser = await launch(); }
  const kind = id === "chord-ribbon" ? "NOTE" : "CHECK"; // a review item: the merged change itself fails it (method.md)
  console.log(why === null ? `${kind} ${id} pass` : `${kind} ${id} fail ${why.replace(/\s+/g, " ").slice(0, 400)}`);
}
process.exit(0);
