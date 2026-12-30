#!/usr/bin/env node
// Draws a Markdown doc the way GitHub shows it, Mermaid diagrams included, and screenshots it, so the
// writer can look at what the owner will see. Prints the screenshot's path; the HTML sits beside it.
//   node preview.mjs <file.md>
// It needs a network connection for the Markdown and Mermaid libraries, and Playwright's Chromium,
// which `npx -y -p @playwright/mcp@0.0.83 playwright install chromium` installs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const file = process.argv[2];
if (!file) { console.error("usage: preview.mjs <file.md>"); process.exit(2); }

const md = readFileSync(resolve(file), "utf8");
const dir = mkdtempSync(join(tmpdir(), "ob-preview-"));
const html = join(dir, `${basename(file, ".md")}.html`);
const png = join(dir, `${basename(file, ".md")}.png`);

writeFileSync(html, `<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/github-markdown-css@5.8.1/github-markdown-light.css">
<style>body{margin:0}.markdown-body{max-width:980px;margin:0 auto;padding:32px}</style></head>
<body><article class="markdown-body" id="doc"></article>
<script src="https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js"></script>
<script type="module">
import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11.6.0/dist/mermaid.esm.min.mjs";
const doc = document.getElementById("doc");
doc.innerHTML = marked.parse(${JSON.stringify(md)});
for (const c of doc.querySelectorAll("code.language-mermaid")) {
  const d = document.createElement("pre"); d.className = "mermaid"; d.textContent = c.textContent; c.parentElement.replaceWith(d);
}
try { await mermaid.run({ querySelector: ".mermaid" }); } catch (e) { doc.insertAdjacentHTML("afterbegin", "<p><b>A diagram failed to draw:</b> " + String(e.message || e).replace(/</g, "&lt;") + "</p>"); }
document.body.dataset.done = "1";
</script></body></html>`);

const shot = spawnSync("npx", ["-y", "-p", "@playwright/mcp@0.0.83", "playwright", "screenshot", "--full-page",
  "--wait-for-selector", "body[data-done]", `file://${html}`, png], { encoding: "utf8" });
if (shot.status !== 0) {
  console.error(`The screenshot failed; open ${html} in a browser instead.\n${(shot.stderr || shot.stdout || "").trim().split("\n").slice(-3).join("\n")}`);
  process.exit(1);
}
console.log(png);
