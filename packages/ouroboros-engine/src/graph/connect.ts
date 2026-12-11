/**
 * The connection to the context graph on this machine (docs/project-context/design.yaml, "Architecture"), at
 * OB_GRAPH_BOLT, as OB_GRAPH_USER with OB_GRAPH_PASSWORD; unless set, the local stack's, which needs no password. A
 * graph it can't reach is a plain error. OB_GRAPH_BROWSER is the graph's HTTP address, where Neo4j serves Neo4j
 * Browser for the command center's Context tab.
 */
import neo4j, { type Driver } from "neo4j-driver";

export class GraphError extends Error {}

export interface GraphAddress { bolt: string; user: string; password: string }

export function graphAddress(env: NodeJS.ProcessEnv): GraphAddress {
  return { bolt: env.OB_GRAPH_BOLT || "bolt://127.0.0.1:7687", user: env.OB_GRAPH_USER || "neo4j", password: env.OB_GRAPH_PASSWORD ?? "" };
}

/** Where the Context tab opens Neo4j Browser: the Browser page, with the graph's Bolt address filled in. */
export function graphBrowser(env: NodeJS.ProcessEnv): { url: string } {
  const url = new URL("/browser/", env.OB_GRAPH_BROWSER || "http://127.0.0.1:7474");
  url.searchParams.set("connectURL", graphAddress(env).bolt);
  return { url: url.toString() };
}

/** Opens a driver to the graph and checks it answers, or throws the one line that names the graph it could not reach. */
export async function connect(address: GraphAddress): Promise<Driver> {
  const driver = neo4j.driver(address.bolt, neo4j.auth.basic(address.user, address.password), { connectionTimeout: 5000 });
  try {
    await driver.verifyConnectivity();
    return driver;
  } catch (e) {
    await driver.close();
    if ((e as { code?: string }).code === "Neo.ClientError.Security.Unauthorized") throw new GraphError(`ob context: the graph at ${address.bolt} refused user ${address.user} with the password in OB_GRAPH_PASSWORD`);
    throw new GraphError(`ob context: cannot reach the graph at ${address.bolt}`);
  }
}
