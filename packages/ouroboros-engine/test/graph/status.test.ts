// `ob-engine context status`: whether the shared context graph can be reached, and what it holds.
import { describe, expect, it } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";
import { graphAddress } from "../../src/graph/connect.ts";

const run = async (env: NodeJS.ProcessEnv) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await contextCli(["status"], { out: (s) => out.push(s), err: (s) => err.push(s) }, process.cwd(), env);
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("ob-engine context status", () => {
  it("prints one plain line naming the graph it could not reach, and exits 2", async () => {
    const r = await run({ OB_GRAPH_BOLT: "bolt://127.0.0.1:1", OB_GRAPH_PASSWORD: "x" });
    expect(r.code).toBe(2);
    expect(r.err).toBe("ob context: cannot reach the graph at bolt://127.0.0.1:1");
  });

  it("reaches the graph on this machine when no address is set", () => {
    expect(graphAddress({})).toEqual({ bolt: "bolt://127.0.0.1:7687", user: "neo4j", password: "" });
  });
});
