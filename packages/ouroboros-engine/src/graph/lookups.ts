/**
 * The context graph's write and lookups (docs/project-context/design.yaml, "Lookups"):
 *
 *   record [<file>]              writes the nodes and links of a JSON document, from the file or standard input,
 *                                once every type and pair is one the ontology allows and every quote is found
 *   get <id>                     one node, its whole text and every link it has, each way
 *   search <text>                the nodes the text matches, best first
 *   context <text>               what the text matches, the reasons above it and what rests on it below
 *   impact --diff <base> | --file <path>
 *                                from changed files up to the requirements, designs and decisions they serve
 *
 * Walks follow only the links the ontology marks walked, the way each link points: from a thing to the reason it
 * exists. A chain through a link the worker inferred is listed apart from the chains people and agents wrote.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import neo4j, { type Driver } from "neo4j-driver";
import { loadProfile } from "@pixie/ob-cli/profile";
import { partOf, PROJECT, repoPath } from "@pixie/ob-cli/parts";
import { DOCS_DIR, storeRoot } from "./store.ts";
import { personSaid, relayedWords } from "./quotes.ts";
import { connect, graphAddress, GraphError } from "./connect.ts";
import { readOntology, walkedLinks, type Ontology } from "./ontology.ts";
import { GROUP, searchGraph, writeGraph } from "./service.ts";
import { ingest } from "./ingest.ts";

type Io = { out: (s: string) => void; err: (s: string) => void; stdin?: () => string };

/** A write refused, or a lookup that found nothing: exit 1. */
class Refused extends Error {}

const BY = ["agent", "worker", "inferred"];
const DOC_FIELDS = ["session", "nodes", "links"];
const NODE_FIELDS = ["type", "id", "text", "name", "said", "relayed", "area"];
const LINK_FIELDS = ["from", "type", "to", "by", "confidence"];
const UP = 8;
const DOWN = 2;
const ANCHORS = 5;
/** The most nodes a context lookup lists each way, closest first: a match near a busy node reaches thousands. */
const REPORTED = 30;

interface Hop { from: string; type: string; to: string; by: string; confidence: number }
interface GraphNode { id: string; type: string; text: string }
interface Reached { chain: Hop[]; inferred: boolean }

const num = (v: unknown) => (neo4j.isInt(v) ? v.toNumber() : typeof v === "number" ? v : 1);
const hopName = (h: Hop) => (h.by === "inferred" ? `${h.type}(inferred ${h.confidence})` : h.type);
const upChain = (start: string, chain: Hop[]) => [start, ...chain.map((h) => `${hopName(h)} ${h.to}`)].join(" ");
const downChain = (start: string, chain: Hop[]) => [start, ...chain.map((h) => `<-${hopName(h)}- ${h.from}`)].join(" ");
const firstLine = (text: string) => { const l = text.split("\n")[0]!; return l.length > 160 ? `${l.slice(0, 157)}...` : l; };

/** The project's graph, open for the length of `use`. */
async function withGraph<T>(env: NodeJS.ProcessEnv, use: (driver: Driver) => Promise<T>): Promise<T> {
  const driver = await connect(graphAddress(env));
  try { return await use(driver); } finally { await driver.close(); }
}

async function nodesById(driver: Driver, ids: string[]): Promise<Map<string, GraphNode>> {
  const { records } = await driver.executeQuery(
    "MATCH (n:Entity {group_id: $g}) WHERE n.ob_id IN $ids RETURN n.ob_id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS type, n.summary AS text",
    { g: GROUP, ids });
  return new Map(records.map((r) => [r.get("id") as string, { id: r.get("id"), type: r.get("type"), text: r.get("text") ?? "" }]));
}

/** The links one step from `ids`: up follows each link the way it points, down against it. */
async function step(driver: Driver, ids: string[], links: string[], up: boolean): Promise<Hop[]> {
  const pattern = up ? "(a)-[r:RELATES_TO]->(b)" : "(b)-[r:RELATES_TO]->(a)";
  const { records } = await driver.executeQuery(
    `MATCH ${pattern} WHERE a:Entity AND b:Entity AND a.group_id = $g AND a.ob_id IN $ids AND r.name IN $links AND r.invalid_at IS NULL AND r.expired_at IS NULL
     RETURN a.ob_id AS a, r.name AS type, coalesce(r.by, 'agent') AS by, r.confidence AS confidence, coalesce(b.ob_id, b.name) AS b`,
    { g: GROUP, ids, links });
  return records.map((r) => {
    const [a, b] = [r.get("a") as string, r.get("b") as string];
    return { from: up ? a : b, to: up ? b : a, type: r.get("type"), by: r.get("by"), confidence: num(r.get("confidence")) };
  });
}

/**
 * Every node within `depth` links of the starts, each with its shortest chain. A node reached only through an
 * inferred link keeps that chain, marked inferred; one written chain to it replaces any inferred one.
 */
async function walk(driver: Driver, starts: string[], links: string[], up: boolean, depth: number): Promise<Map<string, Reached>> {
  const reached = new Map<string, Reached>();
  // Each start is walked from on its own, so another start is reached too, with the chain between them.
  let frontier = starts.map((id) => ({ id, origin: id, chain: [] as Hop[], inferred: false }));
  const seen = new Set<string>();
  for (let d = 0; d < depth && frontier.length; d++) {
    const hops = await step(driver, [...new Set(frontier.map((f) => f.id))], links, up);
    const next: typeof frontier = [];
    for (const f of frontier) {
      for (const h of hops) {
        if ((up ? h.from : h.to) !== f.id) continue;
        const id = up ? h.to : h.from;
        const inferred = f.inferred || h.by === "inferred";
        if (id === f.origin || seen.has(`${id} false`) || seen.has(`${id} ${inferred}`)) continue;
        seen.add(`${id} ${inferred}`);
        const r = { id, origin: f.origin, chain: [...f.chain, h], inferred };
        if (!reached.has(id) || reached.get(id)!.inferred) reached.set(id, r);
        next.push(r);
      }
    }
    frontier = next;
  }
  return reached;
}

/** The nodes reached, grouped by entity type in the ontology's order, each with its chain; the inferred ones last. */
interface Replacement { mark: string; lines: string[] }

/**
 * For each of these ids that another node replaces, a mark naming what replaces it and, to print under it, a line
 * with each replacement's first line, never cut, so the reader sees the rule in force without opening its id.
 */
async function replaced(driver: Driver, ids: string[]): Promise<Map<string, Replacement>> {
  const { records } = await driver.executeQuery(
    `MATCH (a:Entity)-[r:RELATES_TO {name: 'SUPERSEDES'}]->(b:Entity) WHERE b.group_id = $g AND b.ob_id IN $ids AND r.expired_at IS NULL
     RETURN b.ob_id AS id, collect({id: a.ob_id, text: coalesce(a.summary, '')}) AS by`, { g: GROUP, ids });
  return new Map(records.map((r) => {
    const by = r.get("by") as { id: string; text: string }[];
    return [r.get("id") as string, { mark: ` [replaced by ${by.map((b) => b.id).join(", ")}]`, lines: by.map((b) => `  replaced by ${b.id}: ${b.text.split("\n")[0]}`) }];
  }));
}

async function report(driver: Driver, o: Ontology, all: Map<string, Reached>, up: boolean, cap = Infinity): Promise<string[]> {
  const reached = new Map([...all].sort((a, b) => a[1].chain.length - b[1].chain.length).slice(0, cap));
  const nodes = await nodesById(driver, [...reached.keys()]);
  const old = await replaced(driver, [...reached.keys()]);
  const chain = (r: Reached) => (up ? upChain(r.chain[0]!.from, r.chain) : downChain(r.chain[0]!.to, r.chain));
  const entry = (id: string, r: Reached, typed: boolean) => {
    const n = nodes.get(id);
    return [`- ${id}${typed ? ` (${n?.type ?? "unknown"})` : ""}${old.get(id)?.mark ?? ""} ${firstLine(n?.text ?? "")}`.trimEnd(), ...old.get(id)?.lines ?? [], `  ${chain(r)}`];
  };
  const byLength = (a: [string, Reached], b: [string, Reached]) => a[1].chain.length - b[1].chain.length;
  const written = [...reached].filter(([, r]) => !r.inferred).sort(byLength);
  const out: string[] = [];
  for (const type of Object.keys(o.entities)) {
    const of = written.filter(([id]) => nodes.get(id)?.type === type);
    if (of.length) out.push(`## ${type}`, ...of.flatMap(([id, r]) => entry(id, r, false)));
  }
  const inferred = [...reached].filter(([, r]) => r.inferred).sort(byLength);
  if (inferred.length) out.push("## Inferred links", ...inferred.flatMap(([id, r]) => entry(id, r, true)));
  if (all.size > reached.size) out.push(`${all.size - reached.size} more, further away, not listed: context_get on a node above lists its own links`);
  return out;
}

/** Why the ontology doesn't allow a link of this type from an entity of type `a` to one of type `b`, or null when it does. */
export function pairProblem(o: Ontology, type: string, a: string, b: string): string | null {
  const allowed = o.links[type];
  if (!allowed) return `${type} is not a link type of the ontology`;
  return allowed.pairs.some(([x, y]) => x === a && y === b) ? null : `${type} does not join ${a} to ${b}`;
}

interface RecordDoc {
  /** The session a `relayed` quote reached: the running one, unless named. */
  session?: string;
  nodes?: { type: string; id: string; text: string; name?: string; said?: string; relayed?: string; area?: string }[];
  links?: { from: string; type: string; to: string; by?: string; confidence?: number }[];
}

async function record(from: string | undefined, io: Io, cwd: string, env: NodeJS.ProcessEnv, o: Ontology): Promise<string> {
  let doc: RecordDoc;
  try { doc = JSON.parse(from ? readFileSync(resolve(cwd, from), "utf8") : (io.stdin ?? (() => readFileSync(0, "utf8")))()) as RecordDoc; }
  catch (e) { throw new Refused(`ob context record: the document is not JSON: ${(e as Error).message}`); }
  const nodes = doc.nodes ?? [];
  const links = doc.links ?? [];
  const refuse = (why: string) => { throw new Refused(`ob context record: nothing was written: ${why}`); };
  // A field record doesn't know is a mistake in the document, such as a quote put where no check reads it.
  const unknown = (o: object, known: string[], who: string, takes: string) => {
    const extra = Object.keys(o).find((k) => !known.includes(k));
    if (extra) refuse(`${who} has a field ${extra}, which record doesn't know; ${takes}`);
  };
  unknown(doc, DOC_FIELDS, "the document", "it takes session, nodes and links");
  for (const n of nodes) unknown(n, NODE_FIELDS, n.id ?? "a node", "a node takes type, id, text, name, said, relayed and area");
  for (const l of links) unknown(l, LINK_FIELDS, `a link from ${l.from}`, "a link takes from, type, to, by and confidence");
  for (const n of nodes) {
    if (!n.id || !n.text?.trim()) refuse(`a node needs an id and a text: ${JSON.stringify(n).slice(0, 120)}`);
    if (!(n.type in o.entities)) refuse(`${n.id}: ${n.type} is not an entity type of the ontology`);
    if (n.said && !personSaid({ root: cwd, cwd, env }, n.said)) refuse(`${n.id}: no session of this project holds "${n.said}" as words a person typed or answered`);
    if (n.relayed) {
      const found = relayedWords({ root: cwd, cwd, env }, n.relayed, doc.session);
      if ("why" in found) refuse(`${n.id}: ${found.why}`);
    }
  }
  return withGraph(env, async (driver) => {
    const types = new Map(nodes.map((n) => [n.id, n.type]));
    const missing = [...new Set(links.flatMap((l) => [l.from, l.to]))].filter((id) => !types.has(id));
    for (const [id, n] of await nodesById(driver, missing)) types.set(id, n.type);
    for (const l of links) {
      const [a, b] = [types.get(l.from), types.get(l.to)];
      if (!a || !b) refuse(`${!a ? l.from : l.to} is neither in the graph nor in the document`);
      const problem = pairProblem(o, l.type, a!, b!);
      if (problem) refuse(problem);
      if (l.by && !BY.includes(l.by)) refuse(`a link's by is one of ${BY.join(", ")}, not ${l.by}`);
    }
    const done = await writeGraph(env,
      nodes.map((n) => ({ id: n.id, type: n.type, name: n.name ?? `${n.id}: ${firstLine(n.text)}`, text: n.text, attributes: { ...(n.said ? { said: n.said } : {}), ...(n.relayed ? { relayed: n.relayed } : {}), ...(n.area ? { area: n.area } : {}) } })),
      links.map((l) => ({ source: l.from, target: l.to, type: l.type, fact: `${l.from} ${l.type} ${l.to}`, attributes: { by: l.by ?? "agent", confidence: l.confidence ?? 1 } })));
    return `recorded ${done.nodes} node${done.nodes === 1 ? "" : "s"} and ${done.links} link${done.links === 1 ? "" : "s"}`;
  });
}

const get = (id: string, env: NodeJS.ProcessEnv) => withGraph(env, async (driver) => {
  const node = (await nodesById(driver, [id])).get(id);
  if (!node) throw new Refused(`ob context: nothing in the graph has the id ${id}`);
  const { records } = await driver.executeQuery(
    `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity) WHERE a.group_id = $g AND (a.ob_id = $id OR b.ob_id = $id) AND r.expired_at IS NULL
     RETURN coalesce(a.ob_id, a.name) AS a, r.name AS type, coalesce(r.by, 'agent') AS by, r.confidence AS confidence, coalesce(b.ob_id, b.name) AS b ORDER BY a, type, b`,
    { g: GROUP, id });
  const links = records.map((r) => `  ${r.get("a")} ${hopName({ from: "", to: "", type: r.get("type"), by: r.get("by"), confidence: num(r.get("confidence")) })} ${r.get("b")}`);
  return [`${node.type} ${node.id}`, node.text, "links", ...links].join("\n");
});

/** The nodes the text matches, best first, from the graph service's hybrid search. */
async function anchors(driver: Driver, text: string, env: NodeJS.ProcessEnv): Promise<GraphNode[]> {
  const found = await searchGraph(env, text);
  const { records } = await driver.executeQuery(
    "MATCH (n:Entity {group_id: $g}) WHERE n.uuid IN $u AND n.ob_id IS NOT NULL RETURN n.uuid AS uuid, n.ob_id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS type, n.summary AS text",
    { g: GROUP, u: found.nodes });
  const byUuid = new Map(records.map((r) => [r.get("uuid") as string, { id: r.get("id"), type: r.get("type"), text: r.get("text") ?? "" } as GraphNode]));
  return found.nodes.flatMap((u) => byUuid.get(u) ?? []);
}

const search = (text: string, env: NodeJS.ProcessEnv) => withGraph(env, async (driver) => {
  const found = await anchors(driver, text, env);
  if (!found.length) throw new Refused(`ob context: nothing in the graph matches "${text}"`);
  return found.map((n) => `${n.type} ${n.id}  ${firstLine(n.text)}`).join("\n");
});

const context = (text: string, env: NodeJS.ProcessEnv, o: Ontology) => withGraph(env, async (driver) => {
  const found = (await anchors(driver, text, env)).slice(0, ANCHORS);
  if (!found.length) throw new Refused(`ob context: nothing in the graph matches "${text}"`);
  const starts = found.map((n) => n.id);
  const links = walkedLinks(o);
  const old = await replaced(driver, starts);
  return [
    "## Matches", ...found.flatMap((n) => [`- ${n.id} (${n.type})${old.get(n.id)?.mark ?? ""} ${firstLine(n.text)}`, ...old.get(n.id)?.lines ?? []]),
    "# Above: what they rest on", ...await report(driver, o, await walk(driver, starts, links, true, UP), true, REPORTED),
    "# Below: what rests on them", ...await report(driver, o, await walk(driver, starts, links, false, DOWN), false, REPORTED),
  ].join("\n");
});

const impact = (files: string[], cwd: string, env: NodeJS.ProcessEnv, o: Ontology) => withGraph(env, async (driver) => {
  let values: Record<string, unknown> = {};
  try { values = loadProfile({ dir: env.OB_PROFILE_DIR ?? join(cwd, ".ouroboros") }).values; } catch { /* no profile: every path is in unit project */ }
  const known = await nodesById(driver, files);
  const out = files.filter((f) => !known.has(f)).map((f) => `${f}: not in the graph; in unit ${partOf(f, values)}`);
  const starts = files.filter((f) => known.has(f));
  if (starts.length) out.push(...await report(driver, o, await walk(driver, starts, walkedLinks(o), true, UP), true));
  return out.join("\n");
});

/** The files a diff from `base` to the working tree changes, and the new files git doesn't track yet, as repo paths. */
function changedFiles(base: string, cwd: string): string[] {
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\n").filter(Boolean);
  try { return [...new Set([...git(["diff", "--name-only", base]), ...git(["ls-files", "--others", "--exclude-standard", "--full-name", ":/"])])]; }
  catch (e) { throw new Refused(`ob context impact: git diff ${base} failed: ${((e as { stderr?: string }).stderr ?? "").trim().split("\n")[0]}`); }
}

export const GRAPH_COMMANDS = ["record", "get", "search", "context", "ingest"];

/** Runs one of the graph's commands: 0 done, 1 refused or nothing found, 2 the graph can't be used, 64 wrong usage. */
export async function graphCli(cmd: string, args: string[], io: Io, cwd: string, env: NodeJS.ProcessEnv, usage: (why?: string) => number): Promise<number> {
  const text = args.join(" ").replace(/\s+/g, " ").trim();
  try {
    const o = readOntology(env.OB_STORE_ROOT || storeRoot(cwd));
    let out: string;
    if (cmd === "record") {
      if (args.length > 1) return usage("ob-engine context record takes at most one file");
      out = await record(args[0], io, cwd, env, o);
    } else if (cmd === "ingest") {
      const [log, f1, lines, f2, session, ...more] = args;
      const range = /^(\d+):(\d+)$/.exec(lines ?? "");
      if (!log || f1 !== "--lines" || !range || f2 !== "--session" || !session || more.length) return usage("ob-engine context ingest takes <session log> --lines <from>:<to> --session <id>");
      let values: Record<string, unknown> = {};
      try { values = loadProfile({ dir: env.OB_PROFILE_DIR ?? join(cwd, ".ouroboros") }).values; } catch { /* no profile: every file is in unit project */ }
      out = await ingest({
        log, from: Number(range[1]), to: Number(range[2]), session, cwd, env,
        write: (doc) => record(undefined, { ...io, stdin: () => JSON.stringify(doc) }, cwd, env, o),
        known: (ids) => withGraph(env, async (driver) => new Set((await nodesById(driver, ids)).keys())),
        work: (session) => withGraph(env, async (driver) => (await driver.executeQuery(
          `MATCH (n:Entity:WorkRecord {group_id: $g}) WHERE n.sessions CONTAINS $s
           OPTIONAL MATCH (n)-[r:RELATES_TO {name: 'FOLLOWS'}]->(d:Entity:Design) WHERE r.expired_at IS NULL
           RETURN n.ob_id AS id, [x IN collect(d.ob_id) WHERE x IS NOT NULL] AS designs`, { g: GROUP, s: `"${session}"` })).records
          .map((r) => ({ id: r.get("id") as string, designs: r.get("designs") as string[] }))),
        // A file's unit: its link in the graph, else the profile's paths, else, for an area's document, the area's unit.
        units: (files) => withGraph(env, async (driver) => {
          const { records } = await driver.executeQuery(
            `MATCH (f:Entity:File {group_id: $g})-[r:RELATES_TO {name: 'PART_OF'}]->(u:Entity:Unit) WHERE f.ob_id IN $files AND r.expired_at IS NULL RETURN f.ob_id AS f, u.ob_id AS u`, { g: GROUP, files });
          const linked = new Map(records.map((r) => [r.get("f") as string, r.get("u") as string]));
          const areas = new Map((await driver.executeQuery(
            `MATCH (d:Entity:Design {group_id: $g})-[r:RELATES_TO {name: 'PART_OF'}]->(u:Entity:Unit) WHERE r.expired_at IS NULL RETURN d.area AS area, u.ob_id AS u`, { g: GROUP })).records
            .map((r) => [r.get("area") as string, r.get("u") as string]));
          const areaOf = (f: string) => areas.get(new RegExp(`^${DOCS_DIR}/([^/]+)/`).exec(f)?.[1] ?? "");
          return new Map(files.flatMap((f) => {
            const unit = linked.get(f) ?? (partOf(f, values) !== PROJECT ? partOf(f, values) : areaOf(f));
            return unit ? [[f, unit] as [string, string]] : [];
          }));
        }),
        implemented: (files) => withGraph(env, async (driver) => (await driver.executeQuery(
          `MATCH (f:Entity:File {group_id: $g})-[r:RELATES_TO]->(d:Entity) WHERE f.ob_id IN $files AND r.name IN ['IMPLEMENTS', 'VERIFIES'] AND r.expired_at IS NULL
           RETURN f.ob_id AS file, d.ob_id AS id, [l IN labels(d) WHERE l <> 'Entity'][0] AS type, d.summary AS text`, { g: GROUP, files })).records
          .map((r) => ({ file: r.get("file") as string, node: { id: r.get("id") as string, type: r.get("type") as string, text: (r.get("text") as string | null) ?? "" } }))),
        related: (q) => withGraph(env, async (driver) => {
          const { records } = await driver.executeQuery("MATCH (n:Entity:Unit {group_id: $g}) RETURN n.ob_id AS id, n.summary AS text", { g: GROUP });
          return [...records.map((r) => ({ id: r.get("id") as string, type: "Unit", text: (r.get("text") as string | null) ?? "" })), ...(q.trim() ? await anchors(driver, q, env) : [])];
        }),
      });
    } else if (cmd === "impact") {
      const [flag, value, ...more] = args;
      if (!value || more.length || (flag !== "--diff" && flag !== "--file")) return usage("ob-engine context impact takes --diff <base> or --file <path>");
      out = await impact(flag === "--diff" ? changedFiles(value, cwd) : [repoPath(value, cwd)], cwd, env, o);
    } else {
      if (!text) return usage(`ob-engine context ${cmd} needs ${cmd === "get" ? "an id" : "some text"}`);
      out = cmd === "get" ? await get(text, env) : cmd === "search" ? await search(text, env) : await context(text, env, o);
    }
    io.out(out);
    return 0;
  } catch (e) {
    if (e instanceof Refused) { io.err(e.message); return 1; }
    if (e instanceof GraphError) { io.err(e.message); return 2; }
    throw e;
  }
}
