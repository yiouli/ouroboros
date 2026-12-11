/**
 * The Graphiti service of this machine's graph (plugins/ouroboros/context-graph/graphiti/app.py), at OB_GRAPH_SERVICE
 * unless set otherwise: it writes the
 * entities and links `ob context record` sends, with their embeddings, and answers the hybrid search lookups start from.
 */
import { GraphError } from "./connect.ts";

/** Every node and link of a project's graph is in its Graphiti group, OB_GRAPH_GROUP, which `ob context` sets to the
 * project's repository: one graph on a machine holds each project apart. */
export const GROUP = process.env.OB_GRAPH_GROUP || "project";

export interface ServiceNode { id: string; type: string; name: string; text: string; attributes?: Record<string, unknown> }
export interface ServiceLink { source: string; target: string; type: string; fact: string; attributes?: Record<string, unknown> }
export interface Found { nodes: string[]; facts: { source: string; target: string; fact: string }[] }

async function call<T>(env: NodeJS.ProcessEnv, path: string, body: unknown): Promise<T> {
  const base = env.OB_GRAPH_SERVICE || "http://127.0.0.1:8765";
  let res: Response;
  try {
    res = await fetch(new URL(path, base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ group: GROUP, ...(body as object) }) });
  } catch {
    throw new GraphError(`ob context: cannot reach the graph service at ${base}`);
  }
  if (!res.ok) throw new GraphError(`ob context: the graph service at ${base} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

export const writeGraph = (env: NodeJS.ProcessEnv, nodes: ServiceNode[], links: ServiceLink[]) => call<{ nodes: number; links: number }>(env, "/write", { nodes, links });
export const searchGraph = (env: NodeJS.ProcessEnv, query: string, types: string[] = []) => call<Found>(env, "/search", { query, types });
