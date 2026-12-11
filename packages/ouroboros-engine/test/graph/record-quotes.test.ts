// `ob-engine context record` checks the owner's words a node quotes before it writes anything: words typed in a
// session of the project (`said`), or a message the command center's relay carried into one (`relayed`). A quote
// it accepts goes on to the graph, which these tests leave unset, so an accepted quote ends in "no context graph".
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";

const S1 = "0f3c2a9e-5b1d-4c7a-9e21-6a0d3f4b8c12";
const R1 = "5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f";
const slug = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");
const at = (n: number) => `2026-05-02T09:${String(10 + n).padStart(2, "0")}:44.118Z`;
const entry = (n: number, more: Record<string, unknown>) => ({ type: "user", isSidechain: false, uuid: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, timestamp: at(n), ...more });

const message = "Keep the shelf to twenty items a page.\nAnd no paging controls yet.";
const said = "Keep the shelf to twenty items a page.";

/** A checkout with the ontology, a session S1 the relay passed `message` into, and the relay's own session holding it. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ob-record-")));
  mkdirSync(join(root, "context"), { recursive: true });
  copyFileSync(new URL("../../src/graph/ontology.default.yaml", import.meta.url), join(root, "context", "ontology.yaml"));
  const config = mkdtempSync(join(tmpdir(), "ob-claude-"));
  const own = join(config, "projects", slug(root));
  mkdirSync(own, { recursive: true });
  const body = message;
  writeFileSync(join(own, `${S1}.jsonl`), `${JSON.stringify(entry(5, { sessionId: S1, isMeta: true, message: { role: "user", content: body }, origin: { kind: "peer", name: "relay-73", body } }))}\n`);
  const state = realpathSync(mkdtempSync(join(tmpdir(), "ob-relay-state-")));
  const relay = join(config, "projects", slug(join(state, "relay")));
  mkdirSync(relay, { recursive: true });
  writeFileSync(join(relay, `${R1}.jsonl`), `${JSON.stringify(entry(4, { sessionId: R1, promptSource: "sdk", message: { role: "user", content: `<owner-message>\n${message}\n</owner-message>` } }))}\n`);
  return { root, env: { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: state, OB_STORE_ROOT: root, OB_GRAPH_BOLT: "bolt://127.0.0.1:1" } as NodeJS.ProcessEnv };
}

async function record(root: string, env: NodeJS.ProcessEnv, doc: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), stdin: () => JSON.stringify(doc) };
  const code = await contextCli(["record"], io, root, env);
  return { code, err: err.join("\n") };
}

const node = (quote: Record<string, string>) => ({ type: "GeneralContext", id: "Q-1", text: `The owner said: "${said}"`, ...quote });

describe("ob-engine context record, on the owner's relayed words", () => {
  it("accepts a quote the relay carried into the named session", async () => {
    const { root, env } = setup();
    const r = await record(root, env, { session: S1, nodes: [node({ relayed: said })] });
    expect(r.err).toBe("ob context: cannot reach the graph at bolt://127.0.0.1:1");
    expect(r.code).toBe(2);
  });

  it("refuses a quote the relay never carried, and writes nothing", async () => {
    const { root, env } = setup();
    const r = await record(root, env, { session: S1, nodes: [node({ relayed: "Show forty items a page." })] });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^ob context record: nothing was written: Q-1: no peer message from the relay in session 0f3c2a9e-5b1d-4c7a-9e21-6a0d3f4b8c12 holds the quote/);
  });

  it("refuses a relayed quote when the document names no session and none is running", async () => {
    const { root, env } = setup();
    const r = await record(root, env, { nodes: [node({ relayed: said })] });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Q-1: the command names no session/);
  });
});

describe("ob-engine context record, on a field it doesn't know", () => {
  it("refuses a document, a node or a link with a field it doesn't know, and writes nothing", async () => {
    const { root, env } = setup();
    for (const [doc, why] of [
      [{ said, nodes: [node({})] }, "the document has a field said, which record doesn't know; it takes session, nodes and links"],
      [{ nodes: [node({ quote: said })] }, "Q-1 has a field quote, which record doesn't know; a node takes type, id, text, name, said, relayed and area"],
      [{ nodes: [node({})], links: [{ from: "Q-1", type: "RESTS_ON", to: "Q-1", why: "it does" }] }, "a link from Q-1 has a field why, which record doesn't know; a link takes from, type, to, by and confidence"],
    ] as const) {
      const r = await record(root, env, doc);
      expect(r.err).toBe(`ob context record: nothing was written: ${why}`);
      expect(r.code).toBe(1);
    }
  });
});
