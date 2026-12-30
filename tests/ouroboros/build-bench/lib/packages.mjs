// The case's own npm and PyPI releases as they stood at the base commit, for the proxy's
// pkg_block.py: every release published after the base's commit time is left out, so a release
// that may carry the fix cannot be installed or read. Fetched on the host at the start of each run,
// so a release published since cases.json was written is hidden too.
import { execFileSync, spawnSync } from "node:child_process";

const getJson = async (url) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { accept: "application/json" } });
      if (r.status === 404) return null;
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
  }
  throw new Error(`cannot fetch ${url}`);
};
const norm = (n) => n.replace(/[-_.]+/g, "-").toLowerCase();
const prerelease = { npm: (v) => v.includes("-"), pypi: (v) => /(a|b|rc|dev|alpha|beta|pre|c)\d*$|\.dev|[a-z]/i.test(v.replace(/\.post\d+$/, "")) };
/** Latest stable by publish time, else latest of any kind. */
const newest = (stamps, isPre) => {
  const all = Object.entries(stamps).sort((a, b) => a[1].localeCompare(b[1]));
  const stable = all.filter(([v]) => !isPre(v));
  return (stable.length ? stable : all).at(-1)?.[0] ?? null;
};

/** The base commit's time in ISO form, read from a git folder that holds it. */
export function baseTime(repoDir, base = "HEAD") {
  return new Date(execFileSync("git", ["-C", repoDir, "log", "-1", "--format=%cI", base], { encoding: "utf8" }).trim()).toISOString();
}

/** Every full commit id the files of the base name: each is older than the base (proxy/repo_block.py). */
export function ownCommits(repoDir, base = "HEAD") {
  const r = spawnSync("git", ["-C", repoDir, "grep", "-hoIE", "\\b[0-9a-f]{40}\\b", base], { encoding: "utf8", maxBuffer: 256 << 20 });
  if (r.status > 1) throw new Error(`cannot read the base's files: ${r.stderr}`);
  return [...new Set(r.stdout.split("\n").filter(Boolean))].sort();
}

/** { cutoff, npm: {name: {versions, latest}}, pypi: {name: {files, versions, latest, info}} } */
export async function packagesAt(c, cutoff) {
  const out = { cutoff, npm: {}, pypi: {} };
  for (const name of c.packages?.npm ?? []) {
    const doc = await getJson(`https://registry.npmjs.org/${name.replace("/", "%2f")}`);
    if (!doc) continue;
    const stamps = Object.fromEntries(Object.keys(doc.versions ?? {}).filter((v) => doc.time?.[v] && doc.time[v] <= cutoff).map((v) => [v, doc.time[v]]));
    const tagged = doc["dist-tags"]?.latest;
    out.npm[name] = { versions: Object.keys(stamps), latest: tagged in stamps ? tagged : newest(stamps, prerelease.npm) };
  }
  for (const name of c.packages?.pypi ?? []) {
    const doc = await getJson(`https://pypi.org/pypi/${name}/json`);
    if (!doc) continue;
    const files = [], stamps = {};
    for (const [v, fs] of Object.entries(doc.releases ?? {})) {
      for (const f of fs) {
        const t = new Date(f.upload_time_iso_8601 ?? f.upload_time + "Z").toISOString();
        if (t > cutoff) continue;
        files.push(f.filename);
        if (!stamps[v] || t < stamps[v]) stamps[v] = t;
      }
    }
    const latest = newest(stamps, prerelease.pypi);
    const info = latest ? (await getJson(`https://pypi.org/pypi/${name}/${latest}/json`))?.info ?? null : null;
    out.pypi[norm(name)] = { files, versions: Object.keys(stamps), latest, info };
  }
  return out;
}
