/** `ob context status`: whether the context graph answers, and how many nodes and links of each kind the project's group holds. */
import { connect, graphAddress, GraphError } from "./connect.ts";
import { GROUP } from "./service.ts";

type Io = { out: (s: string) => void; err: (s: string) => void };

export async function graphStatus(io: Io, env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const address = graphAddress(env);
    const driver = await connect(address);
    try {
      const nodes = await driver.executeQuery("MATCH (n {group_id: $g}) UNWIND labels(n) AS label RETURN label, count(*) AS n ORDER BY label", { g: GROUP });
      const links = await driver.executeQuery("MATCH ()-[r {group_id: $g}]->() RETURN coalesce(r.name, type(r)) AS kind, count(*) AS n ORDER BY kind", { g: GROUP });
      const rows = (records: typeof nodes.records, key: string) => records.map((r) => `  ${r.get(key)} ${r.get("n").toNumber()}`);
      io.out([`graph ${address.bolt} reachable`, "nodes", ...rows(nodes.records, "label"), "links", ...rows(links.records, "kind")].join("\n"));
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
