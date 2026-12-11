/**
 * The context graph's backup (docs/project-context/design.yaml, "Backup"):
 *
 *   backup    writes every entity and link of the graph to context/graph/entities.jsonl and links.jsonl in the
 *             records, one per line in a fixed order, so a backup with nothing changed leaves the files as they were
 *             and `ob` has nothing to commit on ob-records. It leaves out what `ob context sync` wrote, which each
 *             machine rebuilds from the repository and its records, apart from the nodes another link touches.
 *   restore   writes those files back into an empty graph through the Graphiti service, which embeds them again;
 *             with --replace, it first empties the project's group of the graph
 *   restore --since <tree>
 *             applies only the lines that changed in the backup since the git tree <tree>, which this machine's graph
 *             last matched: it writes the added and changed ones and removes the removed ones, keeping everything
 *             else in the graph, so a machine takes up what others pushed (docs/project-context/resource-footprint.md)
 *
 * Embeddings and Graphiti's own bookkeeping stay out of the files: restore makes them again.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import neo4j from "neo4j-driver";
import { storeRoot } from "./store.ts";
import { connect, graphAddress, GraphError } from "./connect.ts";
import { GROUP, writeGraph, type ServiceLink, type ServiceNode } from "./service.ts";

type Io = { out: (s: string) => void; err: (s: string) => void };

const BATCH = 400;
const NODE_OWN = new Set(["uuid", "group_id", "created_at", "name", "summary", "name_embedding", "ob_id", "labels"]);
const LINK_OWN = new Set(["uuid", "group_id", "created_at", "name", "fact", "fact_embedding", "episodes", "expired_at", "valid_at", "invalid_at", "reference_time"]);

const folder = (env: NodeJS.ProcessEnv, cwd: string) => join(env.OB_STORE_ROOT || storeRoot(cwd), "context", "graph");
/** A property as JSON: a Neo4j integer as a number, a time as its ISO text. */
const plain = (v: unknown): unknown => (neo4j.isInt(v) ? v.toNumber() : neo4j.isDateTime(v) ? v.toString() : Array.isArray(v) ? v.map(plain) : v);
const rest = (props: Record<string, unknown>, own: Set<string>) =>
  Object.fromEntries(Object.entries(props).filter(([k]) => !own.has(k)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, plain(v)]));

/** A restore refused: exit 1. */
class Refusal extends Error {}

async function guarded(io: Io, act: () => Promise<string>): Promise<number> {
  try { io.out(await act()); return 0; } catch (e) {
    if (e instanceof GraphError) { io.err(e.message); return 2; }
    if (e instanceof Refusal) { io.err(e.message); return 1; }
    throw e;
  }
}

export const graphBackup = (io: Io, cwd: string, env: NodeJS.ProcessEnv) => guarded(io, async () => {
  const driver = await connect(graphAddress(env));
  try {
    const nodes = await driver.executeQuery(
      `MATCH (n:Entity {group_id: $g}) WHERE n.ob_id IS NOT NULL AND (coalesce(n.by, '') <> 'worker'
        OR EXISTS { MATCH (n)-[r:RELATES_TO]-(:Entity) WHERE r.expired_at IS NULL AND coalesce(r.by, '') <> 'worker' })
       RETURN n.ob_id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS type, n.name AS name, n.summary AS text, properties(n) AS props ORDER BY id`,
      { g: GROUP });
    const links = await driver.executeQuery(
      `MATCH (a:Entity {group_id: $g})-[r:RELATES_TO]->(b:Entity) WHERE a.ob_id IS NOT NULL AND b.ob_id IS NOT NULL AND r.expired_at IS NULL AND coalesce(r.by, '') <> 'worker'
       RETURN a.ob_id AS source, r.name AS type, b.ob_id AS target, r.fact AS fact, properties(r) AS props ORDER BY source, type, target`,
      { g: GROUP });
    const entities = nodes.records.map((r) => JSON.stringify({ id: r.get("id"), type: r.get("type"), name: r.get("name"), text: r.get("text"), attributes: rest(r.get("props"), NODE_OWN) }));
    const linked = links.records.map((r) => JSON.stringify({ source: r.get("source"), type: r.get("type"), target: r.get("target"), fact: r.get("fact"), attributes: rest(r.get("props"), LINK_OWN) }));
    const dir = folder(env, cwd);
    mkdirSync(dir, { recursive: true });
    let changed = false;
    for (const [name, lines] of [["entities.jsonl", entities], ["links.jsonl", linked]] as const) {
      const file = join(dir, name);
      const text = lines.length ? `${lines.join("\n")}\n` : "";
      if (existsSync(file) && readFileSync(file, "utf8") === text) continue;
      writeFileSync(file, text);
      changed = true;
    }
    return `${changed ? "backed up" : "nothing changed since the last backup of"} ${entities.length} entities and ${linked.length} links, in ${dir}`;
  } finally {
    await driver.close();
  }
});

export const graphRestore = (io: Io, cwd: string, env: NodeJS.ProcessEnv, replace = false) => guarded(io, async () => {
  const dir = folder(env, cwd);
  const read = (name: string) => { const f = join(dir, name); if (!existsSync(f)) throw new Refusal(`ob context restore: no backup at ${f}`); return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); };
  const nodes = read("entities.jsonl") as ServiceNode[];
  const links = (read("links.jsonl") as { source: string; type: string; target: string; fact: string; attributes: Record<string, unknown> }[])
    .map((l): ServiceLink => ({ source: l.source, target: l.target, type: l.type, fact: l.fact, attributes: l.attributes }));
  const driver = await connect(graphAddress(env));
  try {
    // In batches: one transaction over a large group can pass Neo4j's limit on a transaction's memory.
    if (replace) while ((await driver.executeQuery("MATCH (n {group_id: $g}) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n", { g: GROUP })).records[0]!.get("n").toNumber() > 0);
    const held = (await driver.executeQuery("MATCH (n:Entity {group_id: $g}) RETURN count(n) AS n", { g: GROUP })).records[0]!.get("n").toNumber();
    if (held) throw new Refusal(`ob context restore: the graph already holds ${held} entities; restore writes only into an empty graph`);
  } finally {
    await driver.close();
  }
  for (let i = 0; i < nodes.length; i += BATCH) await writeGraph(env, nodes.slice(i, i + BATCH), []);
  for (let i = 0; i < links.length; i += BATCH) await writeGraph(env, [], links.slice(i, i + BATCH));
  return `restored ${nodes.length} entities and ${links.length} links from ${dir}`;
});

type Line = { id?: string; source?: string; type: string; target?: string; attributes?: Record<string, unknown> };
const linkKey = (l: Line) => `${l.source} ${l.type} ${l.target}`;

export const graphApply = (io: Io, cwd: string, env: NodeJS.ProcessEnv, since: string) => guarded(io, async () => {
  const diff = execFileSync("git", ["diff", "--unified=0", "--no-color", since, "HEAD:context/graph"], { cwd: env.OB_STORE_ROOT || storeRoot(cwd), encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const lines = { entities: { added: [] as Line[], removed: [] as Line[] }, links: { added: [] as Line[], removed: [] as Line[] } };
  let file: keyof typeof lines = "entities";
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) file = l.endsWith("links.jsonl") ? "links" : "entities";
    else if (l.startsWith("+++ ") || l.startsWith("--- ")) continue;
    else if (l[0] === "+" || l[0] === "-") lines[file][l[0] === "+" ? "added" : "removed"].push(JSON.parse(l.slice(1)) as Line);
  }
  const nodes = lines.entities.added as unknown as ServiceNode[];
  const links = (lines.links.added as Required<Line>[]).map((l): ServiceLink => ({ source: l.source, target: l.target, type: l.type, fact: (l as { fact?: string }).fact ?? "", attributes: l.attributes }));
  for (let i = 0; i < nodes.length; i += BATCH) await writeGraph(env, nodes.slice(i, i + BATCH), []);
  for (let i = 0; i < links.length; i += BATCH) await writeGraph(env, [], links.slice(i, i + BATCH));
  // A line that changed shows as removed and added; what sync wrote is each machine's own.
  const kept = new Set([...lines.entities.added.map((n) => n.id), ...lines.links.added.map(linkKey)]);
  const mine = (l: Line) => l.attributes?.by === "worker";
  const ids = lines.entities.removed.filter((n) => !kept.has(n.id) && !mine(n)).map((n) => n.id);
  const gone = lines.links.removed.filter((l) => !kept.has(linkKey(l)) && !mine(l)).map((l) => ({ source: l.source, type: l.type, target: l.target }));
  const driver = await connect(graphAddress(env));
  try {
    if (ids.length) await driver.executeQuery("UNWIND $ids AS id MATCH (n:Entity {group_id: $g, ob_id: id}) DETACH DELETE n", { g: GROUP, ids });
    if (gone.length) await driver.executeQuery("UNWIND $links AS l MATCH (:Entity {group_id: $g, ob_id: l.source})-[r:RELATES_TO {name: l.type}]->(:Entity {group_id: $g, ob_id: l.target}) DELETE r", { g: GROUP, links: gone });
  } finally {
    await driver.close();
  }
  return `took up ${nodes.length} entities and ${links.length} links, and removed ${ids.length} entities and ${gone.length} links`;
});
