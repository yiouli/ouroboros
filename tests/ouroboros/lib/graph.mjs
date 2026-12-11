// The context graph a plugin-session eval records into: the test graph named by OB_GRAPH_BOLT, OB_GRAPH_PASSWORD
// (OB_GRAPH_USER, neo4j unless set) and OB_GRAPH_SERVICE in the environment the evals run in. Scenarios run one at a
// time, and each empties the graph first, so what a grader reads is what its session recorded.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REPO } from "./ob-eval.mjs";

const require = createRequire(join(REPO, "packages/ouroboros-engine/package.json"));
const neo4j = require("neo4j-driver");
const ENGINE = join(REPO, "plugins/ouroboros/bin/ob-engine");
const ONTOLOGY = join(REPO, "packages/ouroboros-engine/src/graph/ontology.default.yaml");

/** The graph settings a session gets; the evals that record need them set. Sessions write into the group the checks below read. */
export function graphEnv() {
  const missing = ["OB_GRAPH_BOLT", "OB_GRAPH_SERVICE"].filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`this eval records into a context graph: set ${missing.join(" and ")} to a test graph`);
  return Object.fromEntries(["OB_GRAPH_BOLT", "OB_GRAPH_USER", "OB_GRAPH_PASSWORD", "OB_GRAPH_SERVICE"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]).concat([["OB_GRAPH_GROUP", "project"]]));
}

/** Runs one Cypher query on the graph and returns its rows as plain objects. */
export async function cypher(query, params = {}) {
  const env = graphEnv();
  const driver = neo4j.driver(env.OB_GRAPH_BOLT, neo4j.auth.basic(env.OB_GRAPH_USER || "neo4j", env.OB_GRAPH_PASSWORD ?? ""));
  try {
    const { records } = await driver.executeQuery(query, params);
    return records.map((r) => r.toObject());
  } finally {
    await driver.close();
  }
}

/**
 * Empties the graph and commits the ontology where ob reads it, as a project's first setup does: on the
 * checkout's ob-records branch when it has one, which a copy of this repository inherits, else on main.
 */
export async function freshGraph(repo) {
  await cypher("MATCH (n) DETACH DELETE n");
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString();
  let records = false;
  try { git(repo, "rev-parse", "--verify", "-q", "refs/remotes/origin/ob-records"); records = true; } catch { /* no records branch */ }
  const tree = records ? mkdtempSync(join(tmpdir(), "ob-eval-records-")) : repo;
  if (records) git(repo, "worktree", "add", "-q", "-B", "ob-records", tree, "origin/ob-records");
  mkdirSync(join(tree, "context"), { recursive: true });
  copyFileSync(ONTOLOGY, join(tree, "context", "ontology.yaml"));
  git(tree, "add", "context/ontology.yaml");
  git(tree, "-c", "user.name=eval", "-c", "user.email=eval@example.com", "commit", "-qm", "eval: the context graph's ontology");
  git(tree, "push", "-q", "origin", records ? "ob-records" : "main");
  if (records) git(repo, "worktree", "remove", "--force", tree);
}

/** Writes a record document into the graph, as `ob context record` does, with the ontology freshGraph commits. */
export function record(repo, doc) {
  const store = mkdtempSync(join(tmpdir(), "ob-eval-ontology-"));
  mkdirSync(join(store, "context"));
  copyFileSync(ONTOLOGY, join(store, "context", "ontology.yaml"));
  execFileSync(ENGINE, ["context", "record"], { cwd: repo, input: JSON.stringify(doc), encoding: "utf8", env: { ...process.env, ...graphEnv(), OB_STORE_ROOT: store, OB_NESTED: "1" } });
}

/** What the graph holds: each requirement of the area (of every area, when none is named) with the ids of what it rests on, and every decision and quote. */
export async function recorded(area) {
  const requirements = await cypher(
    `MATCH (r:Entity:Requirement {group_id: 'project'}) WHERE $area IS NULL OR r.area = $area
     OPTIONAL MATCH (r)-[l:RELATES_TO {name: 'RESTS_ON'}]->(q:Entity) RETURN r.ob_id AS id, r.summary AS text, [x IN collect(q.ob_id) WHERE x IS NOT NULL] AS rests ORDER BY id`, { area: area ?? null });
  const context = await cypher(
    `MATCH (n:Entity:GeneralContext {group_id: 'project'})
     OPTIONAL MATCH (n)-[l:RELATES_TO]->(m:Entity) RETURN n.ob_id AS id, n.summary AS text, n.said AS said, n.relayed AS relayed,
     [x IN collect(CASE WHEN m IS NULL THEN NULL ELSE l.name + ' ' + m.ob_id END) WHERE x IS NOT NULL] AS links ORDER BY id`);
  const quotes = context.filter((c) => c.said || c.relayed);
  return { requirements, quotes, decisions: context.filter((c) => !c.said && !c.relayed) };
}

/** Empties one group of the graph in batches: one transaction over a large group can pass Neo4j's memory limit. */
export async function emptyGroup(g) {
  for (;;) {
    const [{ n }] = await cypher("MATCH (n {group_id: $g}) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n", { g });
    if ((n.toNumber?.() ?? Number(n)) === 0) return;
  }
}
