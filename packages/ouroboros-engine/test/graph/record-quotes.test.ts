// `ob-engine context record` checks the owner's words a node quotes (`said`) before it writes anything: words typed
// in a session of the project, or a Slack reply the command center passed into one. A quote it accepts goes on to
// the graph, which these tests leave unset, so an accepted quote ends in "cannot reach the graph".
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";

const S1 = "0f3c2a9e-5b1d-4c7a-9e21-6a0d3f4b8c12";
const slug = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");
const message = "Keep the shelf to twenty items a page.\nAnd no paging controls yet.";
const said = "Keep the shelf to twenty items a page.";

/** A checkout with the ontology, a build session S1 the command center passed `message` into, and its log of that delivery. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ob-record-")));
  mkdirSync(join(root, "context"), { recursive: true });
  copyFileSync(new URL("../../src/graph/ontology.default.yaml", import.meta.url), join(root, "context", "ontology.yaml"));
  const config = mkdtempSync(join(tmpdir(), "ob-claude-"));
  const own = join(config, "projects", slug(root));
  mkdirSync(own, { recursive: true });
  const prompt = { type: "user", isSidechain: false, uuid: "00000000-0000-4000-8000-000000000005", timestamp: "2026-05-02T09:15:44.118Z", sessionId: S1, entrypoint: "sdk-cli", promptSource: "sdk", turnOrigin: "sdk", message: { role: "user", content: message } };
  writeFileSync(join(own, `${S1}.jsonl`), `${JSON.stringify(prompt)}\n`);
  const state = realpathSync(mkdtempSync(join(tmpdir(), "ob-cc-state-")));
  const db = new DatabaseSync(join(state, "chat.db"));
  db.exec("CREATE TABLE deliveries (session_id TEXT NOT NULL, entry_uuid TEXT, text_hash TEXT NOT NULL, delivered_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'chat')");
  db.prepare("INSERT INTO deliveries VALUES (?, NULL, ?, ?, 'chat')").run(S1, createHash("sha256").update(message).digest("hex"), Date.parse(prompt.timestamp));
  db.close();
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

describe("ob-engine context record, on the owner's Slack reply passed into another session", () => {
  it("accepts a quote of the reply from a session other than the build's", async () => {
    const { root, env } = setup();
    const r = await record(root, env, { nodes: [node({ said })] });
    expect(r.err).toBe("ob context: cannot reach the graph at bolt://127.0.0.1:1");
    expect(r.code).toBe(2);
  });

  it("refuses words the reply doesn't hold, and writes nothing", async () => {
    const { root, env } = setup();
    const r = await record(root, env, { nodes: [node({ said: "Show forty items a page." })] });
    expect(r.code).toBe(1);
    expect(r.err).toBe('ob context record: nothing was written: Q-1: no session of this project holds "Show forty items a page." as words a person typed or answered');
  });
});

describe("ob-engine context record, on a field it doesn't know", () => {
  it("refuses a document, a node or a link with a field it doesn't know, and writes nothing", async () => {
    const { root, env } = setup();
    for (const [doc, why] of [
      [{ said, nodes: [node({})] }, "the document has a field said, which record doesn't know; it takes nodes and links"],
      [{ session: S1, nodes: [node({ said })] }, "the document has a field session, which record doesn't know; it takes nodes and links"],
      [{ nodes: [node({ relayed: said })] }, "Q-1 has a field relayed, which record doesn't know; a node takes type, id, text, name, said and area"],
      [{ nodes: [node({ quote: said })] }, "Q-1 has a field quote, which record doesn't know; a node takes type, id, text, name, said and area"],
      [{ nodes: [node({})], links: [{ from: "Q-1", type: "RESTS_ON", to: "Q-1", why: "it does" }] }, "a link from Q-1 has a field why, which record doesn't know; a link takes from, type, to, by and confidence"],
    ] as const) {
      const r = await record(root, env, doc);
      expect(r.err).toBe(`ob context record: nothing was written: ${why}`);
      expect(r.code).toBe(1);
    }
  });
});
