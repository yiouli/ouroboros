// Ingestion: what a session's log holds between two lines, and the record a model's reply on it becomes, with every
// link marked inferred.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingest, ingestDoc, readChunk, type LogEntry } from "../../src/graph/ingest.ts";

const repo = "/work/shop";
const LOG: LogEntry[] = [
  { owner: "Earlier words, before this run" },
  { owner: "Keep the total in cents; SHOP-R1 says each unit counts once." },
  { agent: "I'll store cents and format at print." },
  { files: ["src/cart.js", "test/cart.test.js"] },
];

function log(entries: LogEntry[] = LOG) {
  const f = join(mkdtempSync(join(tmpdir(), "ob-ingest-")), "s.jsonl");
  writeFileSync(f, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return f;
}

describe("ingestion", () => {
  it("reads what was said and the files the session changed", () => {
    expect(readChunk(LOG.slice(1))).toEqual({
      text: "Owner: Keep the total in cents; SHOP-R1 says each unit counts once.\nAgent: I'll store cents and format at print.",
      files: ["src/cart.js", "test/cart.test.js"],
      owner: "Keep the total in cents; SHOP-R1 says each unit counts once.",
    });
  });

  it("asks no model when the lines hold nothing said", async () => {
    const asked: string[] = [];
    const out = await ingest({ log: log(), from: 3, to: 4, session: "s-1", cwd: repo, env: {}, write: async () => "", known: async () => new Set(), related: async () => [], work: async () => [], implemented: async () => [], units: async () => new Map(), runner: (_a, o) => { asked.push(o.input); return { ok: true, stdout: "{}" }; } });
    expect(out).toBe("nothing to ingest in lines 3 to 4");
    expect(asked).toEqual([]);
  });

  it("asks Sonnet unless OB_INGEST_MODEL names another model (teeth)", async () => {
    const models: string[] = [];
    const opts = (env: NodeJS.ProcessEnv) => ({ log: log(), from: 1, to: 4, session: "s-1", cwd: repo, env, write: async () => "", known: async () => new Set<string>(), related: async () => [], work: async () => [], implemented: async () => [], units: async () => new Map<string, string>(),
      runner: (a: string[]) => { models.push(a[a.indexOf("--model") + 1]!); return { ok: true, stdout: JSON.stringify({ result: '{"context": []}' }) }; } });
    await ingest(opts({}));
    await ingest(opts({ OB_INGEST_MODEL: "haiku" }));
    expect(models).toEqual(["sonnet", "haiku"]);
  });

  it("turns the model's reply into context nodes the edited files rest on, with links marked inferred", () => {
    const chunk = readChunk(LOG.slice(1));
    const reply = { context: [
      { text: "The cart keeps its total in cents and formats it only when printing.", files: ["src/cart.js", "src/other.js"], requirements: ["SHOP-R1", "SHOP-R9"], confidence: 0.8 },
      { text: "  ", files: [] },
    ] };
    const doc = ingestDoc(chunk, reply, "s-1", new Set(["src/cart.js", "SHOP-R1", "SHOP-R9"]), []);
    const id = doc.nodes[0]!.id;
    expect(id).toMatch(/^C-[0-9a-f]{8}$/);
    expect(doc).toEqual({
      nodes: [{ type: "GeneralContext", id, text: "The cart keeps its total in cents and formats it only when printing.\n\nInferred from session s-1." }],
      links: [
        { from: "src/cart.js", type: "RESTS_ON", to: id, by: "inferred", confidence: 0.8 },
        { from: "src/cart.js", type: "IMPLEMENTS", to: "SHOP-R1", by: "inferred", confidence: 0.8 },
      ],
    });
  });

  it("adds a node for an edited file the graph doesn't hold yet", () => {
    const chunk = readChunk(LOG.slice(1));
    const doc = ingestDoc(chunk, { context: [{ text: "Tests run the printed total.", files: ["test/cart.test.js"], confidence: 0.6 }] }, "s-1", new Set(), []);
    expect(doc.nodes[1]).toEqual({ type: "File", id: "test/cart.test.js", text: "test/cart.test.js" });
    expect(doc.links).toEqual([{ from: "test/cart.test.js", type: "RESTS_ON", to: doc.nodes[0]!.id, by: "inferred", confidence: 0.6 }]);
  });

  it("links each piece to the graph's nodes it concerns, marks the decision it replaces, and says who decided", () => {
    const chunk = readChunk(LOG.slice(1));
    const graph = [
      { id: "shop", type: "Unit", text: "The shop" },
      { id: "SHOP-R1", type: "Requirement", text: "Each unit counts once" },
      { id: "D-1", type: "GeneralContext", text: "The cart keeps its total in floats" },
    ];
    const reply = { context: [{ text: "The owner decided the cart keeps its total in cents.", about: ["shop", "SHOP-R1", "NOT-THERE"], supersedes: ["D-1", "SHOP-R1"], decidedBy: "owner", confidence: 0.9 }] };
    const doc = ingestDoc(chunk, reply, "s-1", new Set(), graph);
    const id = doc.nodes[0]!.id;
    expect(doc).toEqual({
      nodes: [{ type: "GeneralContext", id, text: "The owner decided the cart keeps its total in cents.\n\nDecided by the owner. Inferred from session s-1." }],
      links: [
        { from: "shop", type: "RESTS_ON", to: id, by: "inferred", confidence: 0.9 },
        { from: "SHOP-R1", type: "RESTS_ON", to: id, by: "inferred", confidence: 0.9 },
        { from: id, type: "SUPERSEDES", to: "D-1", by: "inferred", confidence: 0.9 },
      ],
    });
  });

  it("links a piece to the unit of each file it explains, though the model names no unit, and only to a unit the graph holds (teeth)", () => {
    const chunk = { text: "Totals stay in cents.", files: ["src/total.ts", "docs/notes.md"], owner: "" };
    const reply = { context: [{ text: "Totals stay in cents, because rounding lost a cent.", files: ["src/total.ts", "docs/notes.md"], decidedBy: "owner", confidence: 0.8 }] };
    const units = new Map([["src/total.ts", "billing"], ["docs/notes.md", "project"]]);
    const doc = ingestDoc(chunk, reply, "s-1", new Set(["src/total.ts", "docs/notes.md", "billing"]), [], [], units);
    const id = doc.nodes[0]!.id;
    expect(doc.links).toContainEqual({ from: "billing", type: "RESTS_ON", to: id, by: "inferred", confidence: 0.8 });
    // The graph holds no unit named project, so no link goes to it.
    expect(doc.links.some((l) => l.from === "project")).toBe(false);
  });

  it("rests a piece on the design parts the most of its files implement, each of them on a tie (teeth)", () => {
    const chunk = { text: "Totals stay in cents.", files: ["src/total.ts", "src/round.ts", "src/print.ts"], owner: "" };
    const piece = (files: string[]) => ({ context: [{ text: `Totals stay in cents: ${files.join(", ")}.`, files, confidence: 0.7 }] });
    const designs = new Map([["src/total.ts", ["shop / Totals", "shop / Printing"]], ["src/round.ts", ["shop / Totals"]], ["src/print.ts", ["shop / Printing"]]]);
    const known = new Set(chunk.files);
    const restsOn = (files: string[]) => ingestDoc(chunk, piece(files), "s-1", known, [], [], new Map(), designs).links.filter((l) => l.type === "RESTS_ON" && l.from.startsWith("shop")).map((l) => l.from);
    expect(restsOn(["src/total.ts", "src/round.ts"])).toEqual(["shop / Totals"]);
    expect(restsOn(["src/total.ts"]).sort()).toEqual(["shop / Printing", "shop / Totals"]);
  });

  it("rests every piece of a build session on the designs its work record follows (teeth)", () => {
    const chunk = { text: "The graph runs on each machine.", files: [], owner: "" };
    const doc = ingestDoc(chunk, { context: [{ text: "The graph runs on each machine.", confidence: 0.8 }] }, "s-1", new Set(), [], [{ id: "w-1", designs: ["shop design"] }]);
    expect(doc.links.map((l) => `${l.from} ${l.type} ${l.to}`)).toEqual(expect.arrayContaining([expect.stringMatching(/^shop design RESTS_ON C-/), expect.stringMatching(/^C-[0-9a-f]{8} MADE_IN w-1$/)]));
  });

  it("marks an earlier piece of the same answer replaced, when the part changed its mind after it (teeth)", () => {
    const reply = { context: [
      { text: "Checks run in envd by default.", decidedBy: "owner", confidence: 0.8 },
      { text: "Checks offer three places, none recommended.", supersedes: ["#1", "#2", "#9"], decidedBy: "owner", confidence: 0.9 },
    ] };
    const doc = ingestDoc(readChunk(LOG.slice(1)), reply, "s-1", new Set(), []);
    const [first, second] = doc.nodes.map((n) => n.id);
    expect(doc.links).toEqual([{ from: second, type: "SUPERSEDES", to: first, by: "inferred", confidence: 0.9 }]);
  });

  it("shows the model the graph's nodes the session's words match, to link to", async () => {
    const asked: string[] = [];
    const queries: string[] = [];
    await ingest({
      log: log(), from: 1, to: 4, session: "s-1", cwd: repo, env: {}, write: async () => "", known: async () => new Set(), work: async () => [], implemented: async () => [], units: async () => new Map(),
      related: async (q) => { queries.push(q); return [{ id: "SHOP-R1", type: "Requirement", text: "Each unit counts once" }]; },
      runner: (_a, o) => { asked.push(o.input); return { ok: true, stdout: JSON.stringify({ result: '{"context": []}' }) }; },
    });
    expect(queries[0]).toContain("Keep the total in cents");
    expect(queries[1]).toContain("I'll store cents and format at print.");
    expect(asked[0]).toContain("SHOP-R1 (Requirement) Each unit counts once");
  });

  it("shows the model the design parts the changed files implement, ahead of what the words match (teeth)", async () => {
    const asked: string[] = [];
    const seen: string[][] = [];
    await ingest({
      log: log(), from: 1, to: 4, session: "s-1", cwd: repo, env: {}, write: async () => "", known: async () => new Set(), work: async () => [],
      related: async () => [{ id: "SHOP-R1", type: "Requirement", text: "Each unit counts once" }],
      units: async () => new Map(), implemented: async (files) => { seen.push(files); return [{ file: files[0]!, node: { id: "shop / Totals", type: "Design", text: "Totals are kept in cents" } }]; },
      runner: (_a, o) => { asked.push(o.input); return { ok: true, stdout: JSON.stringify({ result: '{"context": []}' }) }; },
    });
    expect(seen[0]!.length).toBeGreaterThan(0);
    expect(asked[0]!.indexOf("shop / Totals (Design) Totals are kept in cents")).toBeGreaterThan(-1);
    expect(asked[0]!.indexOf("shop / Totals")).toBeLessThan(asked[0]!.indexOf("SHOP-R1"));
  });

  it("reads a stretch too long for one model call in parts, in order, so none of it is cut", async () => {
    const long = (word: string): LogEntry => ({ owner: `${word} `.repeat(4_000) });
    const asked: string[] = [];
    const out = await ingest({
      log: log([long("first"), long("second"), long("third"), long("beyond")]), from: 0, to: 3, session: "s-1", cwd: repo, env: {},
      write: async () => "", known: async () => new Set(), related: async () => [], work: async () => [], implemented: async () => [], units: async () => new Map(),
      runner: (_a, o) => { asked.push(o.input); return { ok: true, stdout: JSON.stringify({ result: '{"context": []}' }) }; },
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("first first");
    expect(asked[0]).toContain("second second");
    expect(asked[0]).not.toContain("third");
    expect(asked[1]).toContain("third third");
    expect(asked[1]).not.toContain("beyond");
    expect(out).toBe("no lasting context in lines 0 to 3\nno lasting context in lines 0 to 3");
  });

  it("shows each part what the earlier parts recorded, so it can mark it replaced", async () => {
    const long = (word: string): LogEntry => ({ owner: `${word} `.repeat(4_000) });
    const replies = [
      { context: [{ text: "Checks run in the environment first.", decidedBy: "owner", confidence: 0.8 }] },
      { context: [{ text: "Checks offer three places, none recommended.", supersedes: ["FIRST"], decidedBy: "owner", confidence: 0.9 }] },
    ];
    const asked: string[] = [];
    const written: { nodes: { id: string }[]; links: { type: string; to: string }[] }[] = [];
    await ingest({
      log: log([long("first"), long("second"), long("third")]), from: 0, to: 3, session: "s-1", cwd: repo, env: {},
      write: async (doc) => { written.push(doc); return ""; }, known: async () => new Set(), related: async () => [], work: async () => [], implemented: async () => [], units: async () => new Map(),
      runner: (_a, o) => { asked.push(o.input); const r = replies[asked.length - 1]!; return { ok: true, stdout: JSON.stringify({ result: JSON.stringify(r).replace("FIRST", written[0]?.nodes[0]?.id ?? "") }) }; },
    });
    const first = written[0]!.nodes[0]!.id;
    expect(asked[1]).toContain(`${first} (GeneralContext) Checks run in the environment first.`);
    expect(written[1]!.links).toContainEqual(expect.objectContaining({ type: "SUPERSEDES", to: first }));
  });

  it("links each piece MADE_IN the work record of the session it came from", async () => {
    const written: { links: { from: string; type: string; to: string }[] }[] = [];
    const sessions: string[] = [];
    await ingest({
      log: log(), from: 1, to: 4, session: "s-1", cwd: repo, env: {},
      write: async (doc) => { written.push(doc); return ""; }, known: async () => new Set(), related: async () => [], implemented: async () => [], units: async () => new Map(),
      work: async (s) => { sessions.push(s); return [{ id: "2026-12-01-build-gh-7", designs: [] }]; },
      runner: () => ({ ok: true, stdout: JSON.stringify({ result: '{"context": [{"text": "The cart keeps cents.", "confidence": 0.8}]}' }) }),
    });
    expect(sessions).toEqual(["s-1"]);
    expect(written[0]!.links).toContainEqual({ from: expect.stringMatching(/^C-/), type: "MADE_IN", to: "2026-12-01-build-gh-7", by: "inferred", confidence: 0.8 });
  });
});
