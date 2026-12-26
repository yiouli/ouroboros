// Indexes small repositories with the built command line (gitnexus analyze) and reads their IMPORTS edges back with
// gitnexus cypher, as a user would. An item passes when every edge it needs is there and no edge it forbids is.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPOS, ITEMS } from "./repos.mjs";

const cli = resolve("gitnexus/dist/cli/index.js"), root = mkdtempSync(join(tmpdir(), "graph-"));
/** Runs a command in one repository's folder, with a home folder of its own, so that the indexes share nothing. */
const run = (cmd, args, cwd) => new Promise((res) => execFile(cmd, args, { cwd, env: { ...process.env, HOME: `${cwd}.home`, GITNEXUS_HOME: `${cwd}.home/.gitnexus`, NO_COLOR: "1" }, timeout: 240000, maxBuffer: 64 << 20 },
  (e, out, err) => res({ ok: !e, out, err: `${out}${err}${e && !err ? e.message : ""}` })));
const reason = (err) => (err.split("\n").filter((l) => /error|fail/i.test(l)).slice(0, 3).join(" ") || err).slice(0, 400);
// Swift also gets an IMPORTS edge between all files of one module, whatever they import: those are left out.
const QUERY = "MATCH (a:File)-[r:CodeRelation {type: 'IMPORTS'}]->(b:File) WHERE NOT r.reason CONTAINS 'implicit' RETURN a.filePath + ' -> ' + b.filePath AS edge ORDER BY edge LIMIT 1000";

/** The IMPORTS edges between files of one repository, as "from -> to" lines, or the error that stopped it. */
async function edgesOf(name) {
  const dir = join(root, name);
  for (const [file, text] of Object.entries(REPOS[name])) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  mkdirSync(`${dir}.home`);
  await run("git", ["init", "-q"], dir);
  await run("git", ["add", "-Af"], dir);
  await run("git", ["-c", "user.name=t", "-c", "user.email=t@invalid", "commit", "-qm", "x"], dir);
  const a = await run("node", [cli, "analyze", "--index-only", "--name", name], dir);
  if (!a.ok) return { error: `analyze failed: ${reason(a.err)}` };
  const q = await run("node", [cli, "cypher", QUERY, "--repo", name], dir);
  if (!q.ok) return { error: `cypher failed: ${reason(q.err)}` };
  return { edges: new Set([...q.out.matchAll(/([\w./-]+) -> ([\w./-]+)/g)].map((m) => `${m[1]} -> ${m[2]}`)) };
}

const names = Object.keys(REPOS), found = {};
await Promise.all([0, 1, 2, 3].map(async () => { for (let n; (n = names.shift()); ) found[n] = await edgesOf(n); }));
for (const n of Object.keys(REPOS)) console.log(`-- ${n}: ${found[n].error ?? ([...found[n].edges].join("; ") || "no edges")}`);
for (const [item, wants] of Object.entries(ITEMS)) {
  const problems = wants.flatMap(({ repo, yes = [], no = [] }) => {
    const { edges, error } = found[repo];
    if (error) return [`${repo}: ${error}`];
    return [...yes.filter((e) => !edges.has(e)).map((e) => `${repo}: missing ${e}`), ...no.filter((e) => edges.has(e)).map((e) => `${repo}: invented ${e}`)];
  });
  console.log(`CHECK ${item} ${problems.length ? `fail ${problems.join(" / ").replace(/\s+/g, " ")}` : "pass"}`);
}
rmSync(root, { recursive: true, force: true });
