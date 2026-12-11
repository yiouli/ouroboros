#!/usr/bin/env node
// Finds the packages each case's project publishes, so the sandbox proxy can hide the releases made
// after the case's base (they may contain the fix). Reads every package.json, pyproject.toml and
// setup.py in the repo at base_sha (GitHub trees API, on the host), keeps the names that exist on
// npm or PyPI and whose registry entry links back to this repository (renames followed), and writes
// them to cases.json as packages: { npm: [...], pypi: [...] }.
//   node make-packages.mjs [<case id>...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const casesPath = join(HERE, "cases.json");
const cases = JSON.parse(readFileSync(casesPath, "utf8"));
const only = process.argv.slice(2);

// Reviewed by hand: published by the project, declared in its repo, but their registry entries
// carry no link back. (mcp-server and mcp-server-example, also unlinked, belong to strangers.)
const EXTRA = {
  "mem0-6388": ["npm:@mem0/community", "pypi:mem0-cli"],
  "folo-3705": ["npm:@follow-app/readability"],
  "litellm-54462": ["pypi:litellm-proxy"],
  // Imported from assistant-ui/diagrammatic: marked private in the monorepo, and its registry entry links to the old repo.
  "assistant-ui-9217": ["npm:diagrammatic"],
};

const gh = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 512 << 20 }));
const getJson = async (url) => { const r = await fetch(url, { headers: { accept: "application/json" } }); return r.ok ? r.json() : null; };
const raw = async (repo, sha, path) => { const r = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`); return r.ok ? r.text() : ""; };

const canon = new Map();
/** owner/repo as GitHub names it today (follows renames), or null. */
function canonical(slug) {
  slug = slug.toLowerCase();
  if (!canon.has(slug)) { try { canon.set(slug, gh(`repos/${slug}`).full_name.toLowerCase()); } catch { canon.set(slug, null); } }
  return canon.get(slug);
}
/** Whether any of these URLs points at the case's repository. */
function linksTo(urls, repo) {
  const want = canonical(repo);
  for (const u of urls.filter((x) => typeof x === "string")) {
    const m = u.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?]|$)/i);
    if (m && canonical(`${m[1]}/${m[2]}`) === want) return true;
  }
  return false;
}

for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  const tree = gh(`repos/${c.repo}/git/trees/${c.base_sha}?recursive=1`);
  if (tree.truncated) console.warn(`${c.id}: tree truncated, some manifests may be missed`);
  const files = tree.tree.filter((t) => t.type === "blob" && !/(^|\/)(node_modules|vendor|third_party)\//.test(t.path))
    .map((t) => t.path).filter((p) => /(^|\/)(package\.json|pyproject\.toml|setup\.py)$/.test(p));
  // name -> where it was declared; a name declared in a manifest at the repo's root is the
  // project's own even when its registry entry carries no link back (mem0ai on PyPI has none).
  const npm = new Map(), pypi = new Map();
  for (const p of files) {
    const text = await raw(c.repo, c.base_sha, p);
    const root = !p.includes("/");
    if (p.endsWith("package.json")) {
      try { const j = JSON.parse(text); if (j.name && (!j.private || EXTRA[c.id]?.includes(`npm:${j.name}`))) npm.set(j.name, root || npm.get(j.name)); } catch {}
    } else {
      // the distribution's name: [project] or [tool.poetry] in pyproject.toml, setup(name=...) in setup.py
      const re = p.endsWith("setup.py") ? /\bname\s*=\s*["']([A-Za-z0-9._-]+)["']/g
        : /^\[(?:project|tool\.poetry)\]\s*\n(?:(?!\[)[^\n]*\n)*?\s*name\s*=\s*["']([A-Za-z0-9._-]+)["']/gm;
      for (const m of text.matchAll(re)) pypi.set(m[1], root || pypi.get(m[1]));
    }
  }
  const unlinked = [];
  const out = { npm: [], pypi: [] };
  for (const [name, root] of npm) {
    const v = await getJson(`https://registry.npmjs.org/${name.replace("/", "%2f")}/latest`);
    if (!v) continue;
    if (root || EXTRA[c.id]?.includes(`npm:${name}`) || linksTo([v.repository?.url ?? v.repository, v.homepage, v.bugs?.url], c.repo)) out.npm.push(name);
    else unlinked.push(`npm:${name}`);
  }
  for (const [name, root] of pypi) {
    const j = await getJson(`https://pypi.org/pypi/${name}/json`);
    if (!j) continue;
    if (root || EXTRA[c.id]?.includes(`pypi:${name}`) || linksTo([j.info.home_page, j.info.download_url, ...Object.values(j.info.project_urls ?? {})], c.repo)) out.pypi.push(name);
    else unlinked.push(`pypi:${name}`);
  }
  out.npm.sort(); out.pypi.sort();
  c.packages = out;
  console.log(`${c.id}: ${files.length} manifests; npm [${out.npm.join(", ")}]; pypi [${out.pypi.join(", ")}]${unlinked.length ? `; on a registry but not linked here, left out: ${unlinked.join(", ")}` : ""}`);
}
writeFileSync(casesPath, JSON.stringify(cases, null, 1) + "\n");
