// `ob-engine context browser`: where the command center's Context tab opens Neo4j Browser.
import { describe, expect, it } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";

const run = async (env: NodeJS.ProcessEnv) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await contextCli(["browser"], { out: (s) => out.push(s), err: (s) => err.push(s) }, process.cwd(), env);
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("ob-engine context browser", () => {
  it("prints the Browser's address with the graph's Bolt address filled in", async () => {
    const r = await run({ OB_GRAPH_BROWSER: "https://graph.example.net:7473", OB_GRAPH_BOLT: "neo4j+s://graph.example.net:7687" });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ url: "https://graph.example.net:7473/browser/?connectURL=neo4j%2Bs%3A%2F%2Fgraph.example.net%3A7687" });
  });

  it("opens the Browser on this machine when no address is set", async () => {
    const r = await run({});
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ url: "http://127.0.0.1:7474/browser/?connectURL=bolt%3A%2F%2F127.0.0.1%3A7687" });
  });
});
