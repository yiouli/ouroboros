/**
 * `ob context load`: the one-time move of the record files into the graph (docs/project-context/design.yaml,
 * "Moving the records"). For every area of the records it writes each requirement row as a Requirement, and each
 * decision and quote as a GeneralContext entity, as text that says what the record held, with the record itself kept
 * whole on the entity. Then it writes their links:
 *
 *   - a requirement RESTS_ON each quote it cites, and the design part each row names ADDRESSES it;
 *   - a requirement BELONGS_TO the unit that holds most of its area's files;
 *   - what a decision produced (a requirement, a design part, a file) RESTS_ON it;
 *   - a decision RESTS_ON its basis and the owner's words; it is MADE_IN the work records of its ticket, and each of
 *     them ADDRESSES the requirements it produced;
 *   - a decision SUPERSEDES each one it replaced.
 *
 * It checks that the graph holds every record, and only then removes the areas' requirements.json, decisions/ and
 * sources/. `ob` commits the removal on ob-records. Run `ob context sync` first, so the designs, files and work
 * records the links point at are in the graph. An id that two areas share becomes `<area>/<id>` in the graph.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Driver } from "neo4j-driver";
import { DOCS_DIR, storeRoot } from "./store.ts";
import { connect, graphAddress, GraphError } from "./connect.ts";
import { pairProblem } from "./lookups.ts";
import { readOntology } from "./ontology.ts";
import { GROUP, writeGraph, type ServiceLink, type ServiceNode } from "./service.ts";

type Io = { out: (s: string) => void; err: (s: string) => void };
type Json = Record<string, any>;

const BATCH = 400;
const SOURCE_VERB: Record<string, string> = {
  said: "said", conversation: "said", answer: "answered", document: "wrote in a document",
  comment: "wrote in a comment", file: "a file of the repository says", run: "a command printed",
};

interface Record_ { area: string; id: string; kind: "Requirement" | "GeneralContext"; record: Json; text: string }

const readJson = (file: string): Json => JSON.parse(readFileSync(file, "utf8"));
const day = (at?: string) => (at ? at.slice(0, 10) : "an unknown day");

function decisionText(d: Json): string {
  const reviews = (d.reviews ?? []) as Json[];
  return [
    d.text,
    d.reason && `Reason: ${d.reason}`,
    `Decided by ${d.decidedBy} on ${d.decidedOn}; ${reviews.length ? reviews.map((r) => `reviewed by ${r.by} on ${r.on}`).join(", ") : "nobody reviewed it"}.`,
    d.question && `Question for the ${d.question.of}: ${d.question.text}`,
    d.withdrawn && "Withdrawn.",
  ].filter(Boolean).join("\n");
}

function sourceText(s: Json): string {
  const w = s.where ?? {};
  const where = w.url ?? (w.path ? `${w.path} at ${w.commit}` : w.command ? `${w.command} at ${w.commit}` : w.session ? `session ${w.session}` : w.title ?? "");
  return [
    `${s.by ? `The ${s.by}` : "Someone"} ${SOURCE_VERB[s.kind] ?? s.kind} on ${day(s.at)}: "${s.quote}"`,
    s.question && `Asked: ${s.question}`,
    where && `Where: ${where}`,
  ].filter(Boolean).join("\n");
}

/** Every record of every area, in file order. */
function readRecords(root: string): Record_[] {
  const docs = join(root, DOCS_DIR);
  const out: Record_[] = [];
  for (const area of existsSync(docs) ? readdirSync(docs).sort() : []) {
    const dir = join(docs, area);
    const req = join(dir, "requirements.json");
    if (existsSync(req)) for (const row of readJson(req).requirements ?? []) out.push({ area, id: row.id, kind: "Requirement", record: row, text: row.title });
    for (const [folder, text] of [["decisions", decisionText], ["sources", sourceText]] as const) {
      const f = join(dir, folder);
      for (const name of existsSync(f) ? readdirSync(f).filter((n) => n.endsWith(".json")).sort() : []) {
        const record = readJson(join(f, name));
        out.push({ area, id: record.id, kind: "GeneralContext", record, text: text(record) });
      }
    }
  }
  return out;
}

async function graphNodes(driver: Driver): Promise<Map<string, Json>> {
  const { records } = await driver.executeQuery(
    "MATCH (n:Entity {group_id: $g}) WHERE n.ob_id IS NOT NULL RETURN n.ob_id AS id, [l IN labels(n) WHERE l <> 'Entity'][0] AS type, n.ticket AS ticket",
    { g: GROUP });
  return new Map(records.map((r) => [r.get("id") as string, { type: r.get("type"), ticket: r.get("ticket") }]));
}

/** The unit that holds most of the files that implement the area's design, if any do. */
async function areaUnits(driver: Driver): Promise<Map<string, string>> {
  const { records } = await driver.executeQuery(
    `MATCH (f:Entity {group_id: $g})-[:RELATES_TO {name: 'IMPLEMENTS'}]->(d:Design), (f)-[:RELATES_TO {name: 'PART_OF'}]->(u:Unit)
     RETURN d.area AS area, u.ob_id AS unit, count(*) AS n ORDER BY area, n DESC`, { g: GROUP });
  const out = new Map<string, string>();
  for (const r of records) if (!out.has(r.get("area"))) out.set(r.get("area"), r.get("unit"));
  return out;
}

export async function graphLoad(io: Io, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const root = env.OB_STORE_ROOT || storeRoot(cwd);
  try {
    const o = readOntology(root);
    const records = readRecords(root);
    if (!records.length) { io.err("ob context load: the records hold no requirement rows, decisions or quotes to load"); return 1; }
    const driver = await connect(graphAddress(env));
    try {
      // An id two areas share is qualified with its area; a reference is read in its own area first.
      const areasOf = new Map<string, Set<string>>();
      for (const r of records) areasOf.set(r.id, (areasOf.get(r.id) ?? new Set()).add(r.area));
      const graphId = (area: string, id: string) => ((areasOf.get(id)?.size ?? 0) > 1 ? `${area}/${id}` : id);
      const ref = (area: string, id: string) => (areasOf.get(id)?.has(area) ? graphId(area, id) : areasOf.get(id)?.size === 1 ? id : undefined);

      const nodes: ServiceNode[] = records.map((r) => ({
        id: graphId(r.area, r.id), type: r.kind, name: `${graphId(r.area, r.id)}: ${r.text.split("\n")[0]!.slice(0, 120)}`, text: r.text,
        attributes: { area: r.area, record: JSON.stringify(r.record), loaded: true },
      }));
      const known = await graphNodes(driver);
      const units = await areaUnits(driver);
      const types = new Map([...[...known].map(([id, n]) => [id, n.type as string] as const), ...nodes.map((n) => [n.id, n.type] as const)]);
      const ticketWork = new Map<string, string[]>();
      for (const [id, n] of known) if (n.type === "WorkRecord" && n.ticket) ticketWork.set(n.ticket, [...(ticketWork.get(n.ticket) ?? []), id]);

      const links: ServiceLink[] = [];
      const skipped = new Map<string, number>();
      const skip = (why: string) => skipped.set(why, (skipped.get(why) ?? 0) + 1);
      const link = (source: string | undefined, type: string, target: string | undefined, what: string) => {
        if (!source || !target || !types.has(source) || !types.has(target)) return skip(`${what}: an end is not in the graph`);
        const problem = pairProblem(o, type, types.get(source)!, types.get(target)!);
        if (problem) return skip(`${what}: ${problem}`);
        links.push({ source, target, type, fact: `${source} ${type} ${target}`, attributes: { by: "agent", confidence: 1, loaded: true } });
      };
      const design = (area: string, address: string) => `${area} design / ${address}`;

      for (const r of records) {
        const me = graphId(r.area, r.id);
        const d = r.record;
        if (r.kind === "Requirement") {
          const unit = units.get(r.area);
          if (unit) link(me, "BELONGS_TO", unit, "a requirement's unit");
          for (const s of d.sources ?? []) {
            if (s.kind === "design-doc") link(design(r.area, s.ref), "ADDRESSES", me, "a requirement's design part");
            else if (s.kind === "doc" || s.kind === "conversation") link(me, "RESTS_ON", ref(r.area, s.ref), "a requirement's quote");
          }
          continue;
        }
        if (d.schema !== "ouroboros/decision@1") continue;
        const work = [...(ticketWork.get(d.work) ?? []), ...(types.get(d.work) === "WorkRecord" ? [d.work] : [])];
        for (const w of work) link(me, "MADE_IN", w, "a decision's work record");
        for (const p of d.produced ?? []) {
          if (p.removed) continue;
          if (p.requirement) {
            const req = ref(r.area, p.requirement);
            link(req, "RESTS_ON", me, "what a decision produced");
            for (const w of work) link(w, "ADDRESSES", req, "a work record's requirement");
          } else if (p.part) link(design(r.area, p.part), "RESTS_ON", me, "what a decision produced");
          else if (p.path) link(p.path, "RESTS_ON", me, "what a decision produced");
        }
        for (const b of d.basis ?? []) {
          if (b.ended) continue;
          const target = b.source ? ref(r.area, b.source) : b.requirement ? ref(r.area, b.requirement) : b.decision ? ref(r.area, b.decision) : b.part ? design(r.area, b.part) : undefined;
          link(me, "RESTS_ON", target, "a decision's basis");
        }
        if (d.said) link(me, "RESTS_ON", ref(r.area, d.said), "a decision's quote");
        for (const s of d.supersedes ?? []) link(me, "SUPERSEDES", ref(r.area, typeof s === "string" ? s : s.decision), "a decision it replaced");
      }
      const unique = [...new Map(links.map((l) => [`${l.source} ${l.type} ${l.target}`, l])).values()];

      for (let i = 0; i < nodes.length; i += BATCH) await writeGraph(env, nodes.slice(i, i + BATCH), []);
      for (let i = 0; i < unique.length; i += BATCH) await writeGraph(env, [], unique.slice(i, i + BATCH));

      const held = (await driver.executeQuery("MATCH (n:Entity {group_id: $g}) WHERE n.ob_id IN $ids RETURN count(n) AS n", { g: GROUP, ids: nodes.map((n) => n.id) })).records[0]!.get("n").toNumber();
      const counts = `${records.filter((r) => r.kind === "Requirement").length} requirement rows and ${records.length - records.filter((r) => r.kind === "Requirement").length} decisions and quotes`;
      if (held !== nodes.length) {
        io.err(`ob context load: the graph holds ${held} of the ${nodes.length} records written, so no file was removed`);
        return 1;
      }
      const docs = join(root, DOCS_DIR);
      for (const area of new Set(records.map((r) => r.area))) for (const f of ["requirements.json", "decisions", "sources"]) rmSync(join(docs, area, f), { recursive: true, force: true });
      io.out([
        `loaded ${counts}, ${nodes.length} entities in all, with ${unique.length} links; the graph holds every one, so their files are removed`,
        ...[...skipped].sort((a, b) => b[1] - a[1]).map(([why, n]) => `skipped ${n} link${n === 1 ? "" : "s"}: ${why}`),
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

/**
 * `ob context export --area <area>`: the area's requirements as the coverage engine and ob's cases read them, an
 * `ouroboros/requirements@1` inventory, rebuilt from the graph: each loaded row with its text as the graph holds it now.
 */
export async function graphExport(area: string, io: Io, env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const driver = await connect(graphAddress(env));
    try {
      const { records } = await driver.executeQuery(
        `MATCH (n:Entity:Requirement {group_id: $g, area: $area})
         OPTIONAL MATCH (n)-[r:RELATES_TO {name: 'RESTS_ON'}]->(q:Entity:GeneralContext) WHERE r.expired_at IS NULL
         RETURN n.ob_id AS id, n.record AS record, n.summary AS text, [x IN collect(q.ob_id) WHERE x IS NOT NULL] AS rests ORDER BY id`, { g: GROUP, area });
      // A loaded row keeps the record it came from; a row an agent recorded cites the words and decisions it rests on.
      const requirements = records.map((r) => {
        const record = r.get("record") as string | null;
        return record ? { ...JSON.parse(record), title: r.get("text") }
          : { id: r.get("id"), kind: "behavior", title: r.get("text"), sources: (r.get("rests") as string[]).sort().map((ref) => ({ kind: "conversation", ref })) };
      });
      io.out(JSON.stringify({ schema: "ouroboros/requirements@1", area, requirements }, null, 2));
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
