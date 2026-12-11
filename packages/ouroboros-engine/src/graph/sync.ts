/**
 * `ob context sync`: the worker's pass that writes into the graph what the repository and its records already say
 * (docs/project-context/design.yaml, "Graph model"). It runs in a checkout of the trunk, with the records at
 * OB_STORE_ROOT, and writes:
 *
 *   - a Unit for each of the profile's units, and a File for each file git tracks, PART_OF its unit;
 *   - a Design for each design doc and each of its parts, each part PART_OF the part or doc above it;
 *   - IMPLEMENTS from each file a `paths.json` glob matches to the design parts it names;
 *   - VERIFIES from each test file in `verification.json` to each requirement the graph holds that it asserts;
 *   - a WorkRecord for each work record, with CHANGED_IN from each file of its merged pull requests, and FOLLOWS to
 *     each design doc it names.
 *
 * It does nothing when neither the repository's files, its records, nor ob itself changed since the last pass
 * (docs/project-context/resource-footprint.md). Otherwise it sends the Graphiti service only the nodes and links that
 * are new or changed, and removes the worker's nodes and links that this pass did not produce: a deleted file, a
 * renamed design part, a glob that moved.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Driver } from "neo4j-driver";
import { loadProfile } from "@pixie/ob-cli/profile";
import { globRegex } from "@pixie/ob-cli/glob";
import { partList, partOf, PROJECT } from "@pixie/ob-cli/parts";
import { DOCS_DIR, storeRoot } from "./store.ts";
import { joinAddress, readDesign, resolvePart } from "./design.ts";
import { connect, graphAddress, GraphError } from "./connect.ts";
import { GROUP, writeGraph, type ServiceLink, type ServiceNode } from "./service.ts";

type Io = { out: (s: string) => void; err: (s: string) => void };

/** The node types the worker owns: it writes each one and removes the ones the repository no longer has. */
const OWNED = ["Unit", "File", "Design", "WorkRecord"];
const BATCH = 400;
const TEXT = 2000;

const designId = (area: string, address: string[] = []) => [`${area} design`, ...address].join(" / ");
const cut = (text: string) => (text.length > TEXT ? `${text.slice(0, TEXT - 3)}...` : text);
const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));

const counted = (lines: string[]) => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());

interface Pass { nodes: ServiceNode[]; links: ServiceLink[]; skipped: string[] }

/** Each merged pull request's files, from GitHub; the graph keeps them on the work record so each is asked once. Null when it isn't merged. */
function mergedFiles(url: string, cwd: string, env: NodeJS.ProcessEnv): string[] | null {
  const out = execFileSync("gh", ["pr", "view", url, "--json", "state,files", "--jq", "select(.state == \"MERGED\") | .files[].path"], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return out.trim() ? out.trim().split("\n") : null;
}

async function known(driver: Driver, query: string): Promise<any[]> {
  return (await driver.executeQuery(query, { g: GROUP })).records.map((r) => r.toObject());
}

/**
 * What the last pass read, in one hash: the files git tracks, the records with their uncommitted changes, and the
 * build of ob running. The graph's own backup among the records is left out, since each pass's write changes it. The graph keeps it on a node of its own, outside the backup, so a graph emptied and restored
 * syncs again.
 */
const OWN_BACKUP = ":(exclude)context/graph";

function syncKey(cwd: string, records: string): string {
  const git = (dir: string, args: string[]) => { try { return execFileSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); } catch { return ""; } };
  let ob = "";
  try { ob = String(statSync(process.argv[1]!).mtimeMs); } catch { /* no script file */ }
  return createHash("sha256").update([git(cwd, ["ls-files", "-s"]), git(records, ["ls-files", "-s", "--", ".", OWN_BACKUP]), git(records, ["status", "--porcelain", "--", ".", OWN_BACKUP]), ob].join("\0")).digest("hex");
}

async function collect(driver: Driver, cwd: string, env: NodeJS.ProcessEnv, records: string): Promise<Pass> {
  const pass: Pass = { nodes: [], links: [], skipped: [] };
  const node = (type: string, id: string, text: string, attributes: Record<string, unknown> = {}) => {
    const n = { id, type, name: `${id}: ${text.split("\n")[0]!.slice(0, 120)}`, text: cut(text), attributes: { ...attributes, by: "worker" } };
    pass.nodes.push({ ...n, attributes: { ...n.attributes, sync_hash: createHash("sha256").update(JSON.stringify(n)).digest("hex").slice(0, 16) } });
  };
  const link = (source: string, type: string, target: string) =>
    pass.links.push({ source, target, type, fact: `${source} ${type} ${target}`, attributes: { by: "worker", confidence: 1 } });

  let values: Record<string, unknown> = {};
  try { values = loadProfile({ dir: env.OB_PROFILE_DIR ?? join(cwd, ".ouroboros") }).values; } catch { /* no units */ }
  for (const u of partList(values)) node("Unit", u.name, `The ${u.name} unit, at ${u.paths.join(", ")}`, { paths: u.paths });

  const files = execFileSync("git", ["ls-files", "-s"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter(Boolean)
    .map((l) => { const [meta, path] = l.split("\t"); return { path: path!, hash: meta!.split(" ")[1]! }; });
  const paths = new Set(files.map((f) => f.path));

  const docs = DOCS_DIR;
  const areas = existsSync(join(records, docs)) ? readdirSync(join(records, docs)) : [];
  const tests = new Map<string, Set<string>>();
  for (const area of areas) {
    const v = join(records, docs, area, "verification.json");
    if (!existsSync(v)) continue;
    for (const row of readJson(v).rows ?? []) for (const a of row.asserts ?? []) {
      if (!tests.has(row.test)) tests.set(row.test, new Set());
      tests.get(row.test)!.add(a.requirement);
    }
  }

  for (const f of files) {
    node("File", f.path, f.path, { hash: f.hash, test: tests.has(f.path) });
    const unit = partOf(f.path, values);
    if (unit !== PROJECT) link(f.path, "PART_OF", unit);
  }

  for (const area of areas) {
    const file = ["design.yaml", "design.md"].map((n) => join(docs, area, n)).find((n) => existsSync(join(records, n)));
    if (!file) continue;
    const parts = readDesign(file, records);
    node("Design", designId(area), `The design of ${area}, in ${file}`, { area, file });
    for (const p of parts) {
      node("Design", designId(area, p.address), p.text, { area, address: joinAddress(p.address), hash: p.hash });
      link(designId(area, p.address), "PART_OF", designId(area, p.address.slice(0, -1)));
    }
    const map = join(records, docs, area, "paths.json");
    if (!existsSync(map)) continue;
    const counts = new Map<string, number>();
    for (const entry of readJson(map).paths ?? []) {
      const re = globRegex(entry.glob);
      const matched = [...paths].filter((p) => re.test(p));
      for (const address of entry.parts ?? []) {
        const part = resolvePart(parts, address);
        if ("dead" in part) { pass.skipped.push(`${area} paths.json: no design part ${address}`); continue; }
        for (const p of matched) {
          link(p, "IMPLEMENTS", designId(area, part.address));
          const unit = partOf(p, values);
          if (unit !== PROJECT) counts.set(unit, (counts.get(unit) ?? 0) + 1);
        }
      }
    }
    // The area belongs to the unit that holds most of the files implementing its design: its design, and its documents
    // in the repository, which no unit's paths hold, are part of that unit.
    const unit = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!unit) continue;
    link(designId(area), "PART_OF", unit);
    for (const p of paths) if (p.startsWith(`${docs}/${area}/`) && partOf(p, values) === PROJECT) link(p, "PART_OF", unit);
  }

  const requirements = new Set((await known(driver, "MATCH (n:Entity:Requirement {group_id: $g}) RETURN n.ob_id AS id")).map((r) => r.id as string));
  for (const [test, reqs] of tests) {
    if (!test) continue;
    if (!paths.has(test)) { pass.skipped.push(`verification.json: ${test} is not a tracked file`); continue; }
    for (const r of reqs) requirements.has(r) ? link(test, "VERIFIES", r) : pass.skipped.push(`verification.json: requirement ${r} is not in the graph`);
  }

  const asked = new Map((await known(driver, "MATCH (n:Entity:WorkRecord {group_id: $g}) RETURN n.ob_id AS id, n.changed AS changed"))
    .map((r) => [r.id as string, JSON.parse((r.changed as string | null) ?? "{}") as Record<string, string[] | null>]));
  const designs = new Map(pass.nodes.filter((n) => n.type === "Design" && typeof n.attributes?.file === "string").map((n) => [n.attributes!.file as string, n.id]));
  const dir = join(records, "work-records");
  for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []) {
    const w = readJson(join(dir, name));
    const changed: Record<string, string[] | null> = {};
    for (const url of (w.prs ?? []) as string[]) {
      const before = asked.get(w.id)?.[url];
      if (before) { changed[url] = before; continue; }
      // A pull request GitHub can't be asked about now is asked again on the next pass.
      try { changed[url] = mergedFiles(url, cwd, env); } catch (e) { pass.skipped.push(`${w.id}: cannot ask GitHub about ${url}: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().split("\n")[0]}`); }
    }
    const ask = typeof w.requirements === "string" ? w.requirements.split("\n")[0] : "";
    node("WorkRecord", w.id, [w.ticket, w.stage, ask].filter(Boolean).join(": "), { ticket: w.ticket ?? null, file: `work-records/${name}`, changed: JSON.stringify(changed), sessions: JSON.stringify(w.sessions ?? []) });
    for (const p of new Set(Object.values(changed).flat().filter((x): x is string => Boolean(x)))) if (paths.has(p)) link(p, "CHANGED_IN", w.id);
    // A design doc the build names: an area's design, or any other document in the records, as prose with no parts.
    for (const d of (w.designs ?? []) as { title?: string; url?: string }[]) {
      const segments = /\/blob\/(.+)$/.exec(d.url ?? "")?.[1]?.split("/") ?? [];
      const file = segments.map((_, i) => segments.slice(i).join("/")).find((f) => designs.has(f) || existsSync(join(records, f)));
      if (!file) { pass.skipped.push(`${w.id}: design ${d.url} is not in the records`); continue; }
      if (!designs.has(file)) { node("Design", `${file} design`, d.title || file, { file }); designs.set(file, `${file} design`); }
      link(w.id, "FOLLOWS", designs.get(file)!);
    }
  }
  return pass;
}

export async function graphSync(io: Io, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const driver = await connect(graphAddress(env));
    try {
      const records = env.OB_STORE_ROOT || storeRoot(cwd);
      const key = syncKey(cwd, records);
      const last = (await known(driver, "MATCH (s:SyncState {group_id: $g}) RETURN s.key AS key"))[0]?.key;
      if (last === key) { io.out("nothing changed since the last sync"); return 0; }
      const pass = await collect(driver, cwd, env, records);
      const had = new Set((await known(driver, "MATCH (n:Entity {group_id: $g, by: 'worker'}) RETURN n.ob_id + ' ' + n.sync_hash AS key")).map((r) => r.key as string));
      const linked = new Set((await known(driver, "MATCH (a:Entity {group_id: $g})-[r:RELATES_TO {by: 'worker'}]->(b:Entity) RETURN a.ob_id + ' ' + r.name + ' ' + b.ob_id AS key")).map((r) => r.key as string));
      const nodes = pass.nodes.filter((n) => !had.has(`${n.id} ${n.attributes!.sync_hash}`));
      const links = pass.links.filter((l) => !linked.has(`${l.source} ${l.type} ${l.target}`));
      for (let i = 0; i < nodes.length; i += BATCH) await writeGraph(env, nodes.slice(i, i + BATCH), []);
      for (let i = 0; i < links.length; i += BATCH) await writeGraph(env, [], links.slice(i, i + BATCH));
      const gone = await driver.executeQuery(
        `MATCH (n:Entity {group_id: $g}) WHERE any(l IN labels(n) WHERE l IN $owned) AND n.by = 'worker' AND NOT n.ob_id IN $ids
         DETACH DELETE n RETURN count(*) AS n`, { g: GROUP, owned: OWNED, ids: pass.nodes.map((n) => n.id) });
      const dropped = await driver.executeQuery(
        "MATCH (a:Entity {group_id: $g})-[r:RELATES_TO {by: 'worker'}]->(b:Entity) WHERE NOT a.ob_id + ' ' + r.name + ' ' + b.ob_id IN $keys DELETE r RETURN count(*) AS n",
        { g: GROUP, keys: pass.links.map((l) => `${l.source} ${l.type} ${l.target}`) });
      await driver.executeQuery("MERGE (s:SyncState {group_id: $g}) SET s.key = $key", { g: GROUP, key });
      io.out([
        `synced ${pass.nodes.length} nodes and ${pass.links.length} links, of which ${nodes.length} nodes and ${links.length} links were new or changed; removed ${gone.records[0]!.get("n").toNumber()} nodes and ${dropped.records[0]!.get("n").toNumber()} links an earlier sync wrote`,
        ...[...counted(pass.skipped)].map(([s, n]) => `skipped ${s}${n > 1 ? ` (${n} times)` : ""}`),
      ].join("\n"));
      return 0;
    } finally {
      await driver.close();
    }
  } catch (e) {
    if (!(e instanceof GraphError)) throw e;
    io.err(e.message);
    return 2;
  }
}
