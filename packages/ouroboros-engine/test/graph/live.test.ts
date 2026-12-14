// The context graph's lookups and sync (docs/project-context/design.yaml, "Lookups" and "Graph model"), on fixture
// repos. They need a graph and its Graphiti service: OB_GRAPH_BOLT, OB_GRAPH_PASSWORD and OB_GRAPH_SERVICE, which
// the ob environment sets. Each group empties the graph first, so the groups share one file to run in turn, and
// these must never point at a real graph.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import neo4j from "neo4j-driver";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";

const live = Boolean(process.env.OB_GRAPH_BOLT && process.env.OB_GRAPH_SERVICE);
const ontology = new URL("../../src/graph/ontology.default.yaml", import.meta.url);

/** A repo with one commit that changes src/invoice.ts, the profile's units, and the ontology file in its records. */
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-graph-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, ".ouroboros"));
  writeFileSync(join(root, ".ouroboros/profile.yaml"), "schema_version: 7\nproject:\n  name: shop\nunits:\n  billing:\n    paths: [\"src/**\"]\n");
  mkdirSync(join(root, "context"));
  cpSync(ontology, join(root, "context/ontology.yaml"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/invoice.ts"), "export const total = 1;\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  writeFileSync(join(root, "src/invoice.ts"), "export const total = 2;\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "two");
  // A new file, not yet added to git.
  writeFileSync(join(root, "src/new.ts"), "export {};\n");
  return root;
}

const root = live ? fixture() : "";
const env = () => ({ ...process.env, OB_STORE_ROOT: root, OB_PROFILE_DIR: join(root, ".ouroboros") });
const run = async (argv: string[], stdin?: string) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await contextCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => stdin ?? "" }, root, env());
  return { code, out: out.join("\n"), err: err.join("\n") };
};

const graph = {
  nodes: [
    { type: "Unit", id: "billing", text: "The billing unit: invoices and discounts" },
    { type: "File", id: "src/invoice.ts", text: "src/invoice.ts" },
    { type: "Requirement", id: "R1", text: "Discounts are computed when an invoice is made, never stored" },
    { type: "Design", id: "billing / Discounts", text: "Discounts are a function of the price list at invoice time" },
    { type: "GeneralContext", id: "D1", text: "Decided to compute discounts at invoice time because price lists change mid-cycle. Decided by the owner; reviewed by the owner." },
    { type: "GeneralContext", id: "S1", text: "The owner said: prices change every month, so never store a discount" },
  ],
  links: [
    { from: "src/invoice.ts", type: "PART_OF", to: "billing" },
    { from: "src/invoice.ts", type: "IMPLEMENTS", to: "R1" },
    { from: "src/invoice.ts", type: "IMPLEMENTS", to: "billing / Discounts", by: "inferred", confidence: 0.7 },
    { from: "billing / Discounts", type: "ADDRESSES", to: "R1" },
    { from: "R1", type: "BELONGS_TO", to: "billing" },
    { from: "R1", type: "RESTS_ON", to: "D1" },
    { from: "D1", type: "RESTS_ON", to: "S1" },
  ],
};

describe.runIf(live)("the context graph's lookups", () => {
  beforeAll(async () => {
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    while ((await driver.executeQuery("MATCH (n) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n")).records[0]!.get("n").toNumber() > 0);
    await driver.close();
    const r = await run(["record"], JSON.stringify(graph));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  }, 120_000);

  it("impact --diff walks up from the changed files to the requirements, designs, decisions and the owner's words, with each chain", async () => {
    const r = await run(["impact", "--diff", "HEAD~1"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("src/invoice.ts IMPLEMENTS R1 RESTS_ON D1 RESTS_ON S1");
    expect(r.out).toMatch(/## Requirement\n- R1 /);
    expect(r.out).toMatch(/## GeneralContext\n- D1 [^\n]*\n[^\n]*\n- S1 /);
    // A file the graph doesn't hold yet is placed in its unit by the profile's globs.
    expect(r.out).toContain("src/new.ts: not in the graph; in unit billing");
  });

  it("lists a chain through an inferred link apart from the written ones", async () => {
    const r = await run(["impact", "--file", "src/invoice.ts"]);
    const [written, inferred] = r.out.split("## Inferred links");
    expect(written).not.toContain("billing / Discounts");
    expect(inferred).toContain("src/invoice.ts IMPLEMENTS(inferred 0.7) billing / Discounts");
  });

  it("context walks up and down from what the text matches", async () => {
    const r = await run(["context", "why", "are", "discounts", "not", "stored"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("- R1 ");
    // Up from the requirement to the decision, though the decision matches the text too.
    expect(r.out).toContain("R1 RESTS_ON D1");
    // Down from the requirement: the file that implements it.
    expect(r.out).toContain("R1 <-IMPLEMENTS- src/invoice.ts");
  });

  it("context marks a decision another one replaced", async () => {
    const r = await run(["record"], JSON.stringify({
      nodes: [
        { type: "GeneralContext", id: "SHIP-1", text: "Shipping is free on orders over 50 dollars. Decided by the owner." },
        { type: "GeneralContext", id: "SHIP-2", text: "Shipping is free on orders over 80 dollars, no longer 50. Decided by the owner." },
      ],
      links: [{ from: "SHIP-2", type: "SUPERSEDES", to: "SHIP-1" }],
    }));
    expect(r.code).toBe(0);
    const c = await run(["context", "free", "shipping", "order", "threshold"]);
    expect(c.out).toContain("SHIP-1 (GeneralContext) [replaced by SHIP-2]");
    expect(c.out).not.toContain("SHIP-2 (GeneralContext) [replaced");
    // The replacing decision's text sits right under the replaced one, so the reader needn't open its id.
    expect(c.out).toMatch(/- SHIP-1 [^\n]*\n  replaced by SHIP-2: Shipping is free on orders over 80 dollars, no longer 50\. Decided by the owner\.\n/);
  });

  it("a lookup's walk shows the text of the decision that replaces one it reaches", async () => {
    const r = await run(["record"], JSON.stringify({
      nodes: [
        { type: "Requirement", id: "CHK-R", text: "Checkout asks for a phone number" },
        { type: "GeneralContext", id: "CHK-1", text: "The phone number is required at checkout. Decided by the owner." },
        { type: "GeneralContext", id: "CHK-2", text: "The phone number is optional at checkout, no longer required. Decided by the owner." },
      ],
      links: [{ from: "CHK-R", type: "RESTS_ON", to: "CHK-1" }, { from: "CHK-2", type: "SUPERSEDES", to: "CHK-1" }],
    }));
    expect(r.code).toBe(0);
    const c = await run(["context", "checkout", "asks", "for", "a", "phone", "number"]);
    const above = c.out.split("# Below")[0]!.split("# Above")[1]!;
    expect(above).toMatch(/- CHK-1 \[replaced by CHK-2\][^\n]*\n  replaced by CHK-2: The phone number is optional at checkout, no longer required\. Decided by the owner\.\n  CHK-R RESTS_ON CHK-1/);
  });

  it("context lists at most 30 nodes each way, closest first, and says how many it left out (teeth)", async () => {
    const notes = Array.from({ length: 40 }, (_, i) => ({ type: "GeneralContext", id: `GIFT-${i}`, text: `Gift card note ${i}: a reason gift cards are kept.` }));
    const r = await run(["record"], JSON.stringify({
      nodes: [{ type: "Requirement", id: "GIFT", text: "Gift cards never expire" }, ...notes],
      links: notes.map((n) => ({ from: "GIFT", type: "RESTS_ON", to: n.id })),
    }));
    expect(r.code).toBe(0);
    const c = await run(["context", "do", "gift", "cards", "expire"]);
    const above = c.out.split("# Below")[0]!.split("# Above")[1]!;
    expect(above.match(/^- GIFT-\d+/gm)!.length).toBeLessThanOrEqual(30);
    expect(above).toMatch(/\d+ more, further away, not listed/);
  });

  it("get shows one node with its links each way", async () => {
    const r = await run(["get", "D1"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("GeneralContext D1");
    expect(r.out).toContain("R1 RESTS_ON D1");
    expect(r.out).toContain("D1 RESTS_ON S1");
  });

  it("search lists the nodes the text matches, with their ids", async () => {
    const r = await run(["search", "discount", "price", "list"]);
    expect(r.out).toMatch(/^Requirement R1|Design billing \/ Discounts|GeneralContext D1/m);
  });

  it("refuses a link the ontology does not allow, writing nothing", async () => {
    const r = await run(["record"], JSON.stringify({ nodes: [], links: [{ from: "R1", type: "PART_OF", to: "billing" }] }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("PART_OF does not join Requirement to Unit");
  });

  it("refuses a quote no session of the project holds as a person's words", async () => {
    const r = await run(["record"], JSON.stringify({ nodes: [{ type: "GeneralContext", id: "S2", text: "The owner said: ship it on Fridays", said: "ship it on Fridays only, never Mondays 7f3e" }] }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("S2: no session of this project holds");
  });

  it("takes a new entity type from the ontology file with no change to ob", async () => {
    const file = join(root, "context/ontology.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("entities:\n", "entities:\n  Persona: A kind of user.\n").replace("links:\n", "links:\n  SERVES: { pairs: [[Requirement, Persona]], walked: true }\n"));
    expect((await run(["record"], JSON.stringify({ nodes: [{ type: "Persona", id: "finance-admin", text: "A finance admin who predicts renewal costs" }], links: [{ from: "R1", type: "SERVES", to: "finance-admin" }] }))).code).toBe(0);
    const r = await run(["get", "finance-admin"]);
    expect(r.out).toContain("Persona finance-admin");
    expect(r.out).toContain("R1 SERVES finance-admin");
  });
});

const PR = "https://github.com/acme/shop/pull/7";

function syncFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-sync-"));
  const put = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
  put(".ouroboros/profile.yaml", "schema_version: 7\nproject:\n  name: shop\nunits:\n  billing:\n    paths: [\"src/**\", \"test/**\"]\n");
  put("context/ontology.yaml", readFileSync(ontology, "utf8"));
  put("src/invoice.ts", "export const total = 1;\n");
  put("src/old.ts", "export {};\n");
  put("test/invoice.test.ts", "// R1\n");
  put("docs/billing/design.md", "# Billing\n\n## Discounts\n\nDiscounts are a function of the price list at invoice time.\n\n### Rounding\n\nRound half up.\n");
  put("docs/billing/paths.json", JSON.stringify({ schema: "ouroboros/paths@1", area: "billing", paths: [{ glob: "src/invoice.ts", parts: ["Discounts / Rounding"] }] }));
  put("docs/billing/verification.json", JSON.stringify({ schema: "ouroboros/verification@1", area: "billing", rows: [{ id: "R1-t1", asserts: [{ requirement: "R1", hash: "x" }], test: "test/invoice.test.ts" }] }));
  put("work-records/2026-12-01-build-gh-7.json", JSON.stringify({ id: "2026-12-01-build-gh-7", ticket: "GH-7", stage: "delivered", requirements: "Problem: discounts drift", prs: [PR], sessions: ["s-7"],
    designs: [{ title: "Billing", url: "https://github.com/acme/shop/blob/gh-7/design/docs/billing/design.md" }, { title: "Rounding notes", url: "https://github.com/acme/shop/blob/ob-records/docs/billing/rounding.md" }] }));
  put("docs/billing/rounding.md", "# Rounding notes\n\nRound half up, per line.\n");
  // GitHub, as far as the sync asks it: the pull request is merged and changed src/invoice.ts.
  put("bin/gh", "#!/bin/sh\necho src/invoice.ts\n");
  chmodSync(join(root, "bin/gh"), 0o755);
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  put("docs/billing/notes.md", "Why discounts round half up.\n");
  execFileSync("git", ["-C", root, "add", "src", "test", ".ouroboros", "docs/billing/notes.md"]);
  return root;
}

const syncRoot = live ? syncFixture() : "";
const runSync = async (argv: string[], stdin?: string) => {
  const out: string[] = [];
  const err: string[] = [];
  const env = { ...process.env, OB_STORE_ROOT: syncRoot, OB_PROFILE_DIR: join(syncRoot, ".ouroboros"), PATH: `${join(syncRoot, "bin")}:${process.env.PATH}` };
  const code = await contextCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => stdin ?? "" }, syncRoot, env);
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe.runIf(live)("ob context sync", () => {
  beforeAll(async () => {
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    while ((await driver.executeQuery("MATCH (n) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n")).records[0]!.get("n").toNumber() > 0);
    await driver.close();
    expect((await runSync(["record"], JSON.stringify({ nodes: [{ type: "Requirement", id: "R1", text: "Discounts round half up" }] }))).code).toBe(0);
    const r = await runSync(["sync"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  }, 120_000);

  it("ingestion links what a session's lines hold MADE_IN the work record that lists the session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-ingest-"));
    const log = join(dir, "s.jsonl");
    writeFileSync(log, JSON.stringify({ owner: "Round discounts half up, as accountants expect." }) + "\n");
    const claude = join(dir, "claude");
    writeFileSync(claude, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ result: JSON.stringify({ context: [{ text: "Discounts round half up, as accountants expect.", confidence: 0.8 }] }) })}'\n`);
    chmodSync(claude, 0o755);
    process.env.OB_CLAUDE_BIN = claude;
    try { expect((await runSync(["ingest", log, "--lines", "0:1", "--session", "s-7"])).code).toBe(0); }
    finally { delete process.env.OB_CLAUDE_BIN; }
    expect((await runSync(["get", "2026-12-01-build-gh-7"])).out).toMatch(/C-[0-9a-f]{8} MADE_IN\(inferred 0\.8\) 2026-12-01-build-gh-7/);
  });

  it("links a work record to each design doc it names, and rests what its sessions said on them (teeth)", async () => {
    const w = (await runSync(["get", "2026-12-01-build-gh-7"])).out;
    expect(w).toContain("2026-12-01-build-gh-7 FOLLOWS billing design");
    expect(w).toContain("2026-12-01-build-gh-7 FOLLOWS docs/billing/rounding.md design");
    expect((await runSync(["get", "billing design"])).out).toMatch(/billing design RESTS_ON\(inferred 0\.8\) C-[0-9a-f]{8}/);
    expect((await runSync(["get", "docs/billing/rounding.md design"])).out).toMatch(/docs\/billing\/rounding\.md design RESTS_ON\(inferred 0\.8\) C-[0-9a-f]{8}/);
  });

  it("writes each file PART_OF its unit, the design parts it IMPLEMENTS, and the work records it CHANGED_IN", async () => {
    const r = await runSync(["get", "src/invoice.ts"]);
    expect(r.out).toContain("src/invoice.ts PART_OF billing");
    expect(r.out).toContain("src/invoice.ts IMPLEMENTS billing design / Discounts / Rounding");
    expect(r.out).toContain("src/invoice.ts CHANGED_IN 2026-12-01-build-gh-7");
  });

  it("puts an area's design and its documents in the unit holding the files that implement it (teeth)", async () => {
    expect((await runSync(["get", "billing design"])).out).toContain("billing design PART_OF billing");
    expect((await runSync(["get", "docs/billing/notes.md"])).out).toContain("docs/billing/notes.md PART_OF billing");
  });

  it("rests what a session said about an area's documents on the area's unit, tracked by git or not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-ingest-"));
    const log = join(dir, "s.jsonl");
    const files = ["docs/billing/notes.md", "docs/billing/requirements.json"];
    writeFileSync(log, [{ owner: "Discounts belong in the billing notes." }, { files }].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const claude = join(dir, "claude");
    writeFileSync(claude, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ result: JSON.stringify({ context: [{ text: "The billing notes explain why discounts round half up.", files, confidence: 0.6 }] }) })}'\n`);
    chmodSync(claude, 0o755);
    process.env.OB_CLAUDE_BIN = claude;
    try { expect((await runSync(["ingest", log, "--lines", "0:2", "--session", "s-8"])).code).toBe(0); }
    finally { delete process.env.OB_CLAUDE_BIN; }
    expect((await runSync(["get", "billing"])).out).toMatch(/billing RESTS_ON\(inferred 0\.6\) C-[0-9a-f]{8}/);
  });

  it("links a test file to the requirement it VERIFIES, and each design part to the one above it", async () => {
    expect((await runSync(["get", "R1"])).out).toContain("test/invoice.test.ts VERIFIES R1");
    expect((await runSync(["get", "billing design / Discounts / Rounding"])).out).toContain("billing design / Discounts / Rounding PART_OF billing design / Discounts");
  });

  it("does nothing on a sync when neither the files, the records nor ob changed (teeth)", async () => {
    expect((await runSync(["sync"])).out).toBe("nothing changed since the last sync");
  });

  it("removes a file git no longer tracks on the next sync, and keeps what agents recorded", async () => {
    execFileSync("git", ["-C", syncRoot, "rm", "-q", "--cached", "src/old.ts"]);
    unlinkSync(join(syncRoot, "src/old.ts"));
    const r = await runSync(["sync"]);
    expect(r.out).toMatch(/removed 1 nodes/);
    expect((await runSync(["get", "src/old.ts"])).code).toBe(1);
    expect((await runSync(["get", "R1"])).code).toBe(0);
  });

  it("backs up what sync didn't write but other links need, and takes up another machine's changed lines by difference, keeping the rest", async () => {
    const git = (...a: string[]) => execFileSync("git", ["-C", syncRoot, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
    expect((await runSync(["backup"])).code).toBe(0);
    const file = join(syncRoot, "context/graph/entities.jsonl");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    // Sync's nodes stay out, apart from those another link touches: the work record a session's context was MADE_IN.
    expect(lines.some((l) => l.startsWith('{"id":"test/invoice.test.ts"'))).toBe(false);
    expect(lines.some((l) => l.startsWith('{"id":"2026-12-01-build-gh-7"'))).toBe(true);
    expect(lines.some((l) => l.startsWith('{"id":"R1"'))).toBe(true);
    git("add", "context/graph");
    git("commit", "-qm", "backup");
    const base = git("rev-parse", "HEAD:context/graph");
    // Another machine recorded R2 and removed R1.
    const r2 = { id: "R2", type: "Requirement", name: "R2: Carts expire after a day", text: "Carts expire after a day", attributes: {} };
    writeFileSync(file, [...lines.filter((l) => !l.startsWith('{"id":"R1"')), JSON.stringify(r2)].join("\n") + "\n");
    git("add", "context/graph");
    git("commit", "-qm", "theirs");
    expect((await runSync(["restore", "--since", base])).out).toBe("took up 1 entities and 0 links, and removed 1 entities and 0 links");
    expect((await runSync(["get", "R2"])).out).toContain("Carts expire after a day");
    expect((await runSync(["get", "R1"])).code).toBe(1);
    expect((await runSync(["get", "src/invoice.ts"])).code).toBe(0);
  });
});

function loadFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-load-"));
  const put = (path: string, value: unknown) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value)); };
  put(".ouroboros/profile.yaml", "schema_version: 7\nproject:\n  name: shop\nunits:\n  billing:\n    paths: [\"src/**\"]\n");
  put("context/ontology.yaml", readFileSync(ontology, "utf8"));
  put("src/invoice.ts", "export const total = 1;\n");
  put("docs/billing/design.md", "# Billing\n\n## Discounts\n\nDiscounts are a function of the price list at invoice time.\n");
  put("docs/billing/paths.json", { schema: "ouroboros/paths@1", area: "billing", paths: [{ glob: "src/**", parts: ["Discounts"] }] });
  put("docs/billing/requirements.json", { schema: "ouroboros/requirements@1", area: "billing", requirements: [
    { id: "R1", kind: "behavior", title: "Discounts are computed at invoice time", sources: [{ kind: "conversation", ref: "S-1" }, { kind: "design-doc", ref: "Discounts", hash: "x" }] },
  ] });
  put("docs/billing/sources/S-1.json", { schema: "ouroboros/source@1", area: "billing", id: "S-1", kind: "said", by: "owner", at: "2026-12-01T10:00:00Z", where: { session: "s1" }, quote: "never store a discount" });
  put("docs/billing/decisions/D-1.json", { schema: "ouroboros/decision@1", area: "billing", id: "D-1", kind: "choice", about: "requirement", text: "Added R1", reason: "The owner asked for it", decidedBy: "owner", decidedOn: "2026-12-01", said: "S-1", work: "GH-7", basis: [{ role: "read-from", source: "S-1" }], produced: [{ requirement: "R1", to: "h" }], reviews: [] });
  put("docs/billing/decisions/D-2.json", { schema: "ouroboros/decision@1", area: "billing", id: "D-2", kind: "choice", about: "requirement", text: "Kept R1", reason: "Still true", decidedBy: "agent", decidedOn: "2026-12-02", work: "GH-7", supersedes: ["D-1"], produced: [], reviews: [] });
  // An id another area uses too.
  put("docs/shipping/requirements.json", { schema: "ouroboros/requirements@1", area: "shipping", requirements: [{ id: "R1", kind: "behavior", title: "Parcels ship within a day", sources: [] }] });
  put("work-records/2026-12-01-build-gh-7.json", { id: "2026-12-01-build-gh-7", ticket: "GH-7", stage: "delivered", requirements: "Problem: discounts drift", prs: [] });
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", root, "add", "src", ".ouroboros"]);
  return root;
}

const loadRoot = live ? loadFixture() : "";
const runLoad = async (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await contextCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, loadRoot, { ...process.env, OB_STORE_ROOT: loadRoot, OB_PROFILE_DIR: join(loadRoot, ".ouroboros") });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

const runLoadIn = async (argv: string[], stdin: string) => {
  const err: string[] = [];
  const code = await contextCli(argv, { out: () => {}, err: (x) => err.push(x), stdin: () => stdin }, loadRoot, { ...process.env, OB_STORE_ROOT: loadRoot, OB_PROFILE_DIR: join(loadRoot, ".ouroboros") });
  return { code, err: err.join("\n") };
};

describe.runIf(live)("ob context load", () => {
  let loaded: Awaited<ReturnType<typeof runLoad>>;
  beforeAll(async () => {
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    while ((await driver.executeQuery("MATCH (n) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n")).records[0]!.get("n").toNumber() > 0);
    await driver.close();
    expect((await runLoad(["sync"])).code).toBe(0);
    loaded = await runLoad(["load"]);
  }, 120_000);

  it("writes every row, decision and quote, then removes their files and keeps the rest", () => {
    expect(loaded.err).toBe("");
    expect(loaded.code).toBe(0);
    expect(loaded.out).toContain("loaded 2 requirement rows and 3 decisions and quotes, 5 entities in all");
    for (const gone of ["docs/billing/requirements.json", "docs/billing/decisions", "docs/billing/sources", "docs/shipping/requirements.json"]) expect(existsSync(join(loadRoot, gone))).toBe(false);
    for (const kept of ["docs/billing/design.md", "docs/billing/paths.json", "work-records/2026-12-01-build-gh-7.json"]) expect(existsSync(join(loadRoot, kept))).toBe(true);
  });

  it("links a requirement to its unit, its design part, its quote and the decision that produced it", async () => {
    const r = await runLoad(["get", "billing/R1"]);
    expect(r.out).toContain("billing/R1 BELONGS_TO billing");
    expect(r.out).toContain("billing design / Discounts ADDRESSES billing/R1");
    expect(r.out).toContain("billing/R1 RESTS_ON S-1");
    expect(r.out).toContain("billing/R1 RESTS_ON D-1");
    expect(r.out).toContain("2026-12-01-build-gh-7 ADDRESSES billing/R1");
  });

  it("links a decision to its work record and to the one it replaced, and keeps who decided in its text", async () => {
    const r = await runLoad(["get", "D-2"]);
    expect(r.out).toContain("Decided by agent on 2026-12-02; nobody reviewed it.");
    expect(r.out).toContain("D-2 MADE_IN 2026-12-01-build-gh-7");
    expect(r.out).toContain("D-2 SUPERSEDES D-1");
  });

  it("exports an area's requirements in the shape the coverage engine reads", async () => {
    const r = await runLoad(["export", "--area", "billing"]);
    expect(JSON.parse(r.out)).toEqual({ schema: "ouroboros/requirements@1", area: "billing", requirements: [
      { id: "R1", kind: "behavior", title: "Discounts are computed at invoice time", sources: [{ kind: "conversation", ref: "S-1" }, { kind: "design-doc", ref: "Discounts", hash: "x" }] },
    ] });
  });

  it("exports a requirement an agent recorded in an area, citing the words it rests on", async () => {
    const doc = { nodes: [{ type: "Requirement", id: "BIL-R2", area: "billing", text: "Invoices show the discount on each line" }], links: [{ from: "BIL-R2", type: "RESTS_ON", to: "S-1" }] };
    const r = await runLoadIn(["record"], JSON.stringify(doc));
    expect(r.err).toBe("");
    const exported = JSON.parse((await runLoad(["export", "--area", "billing"])).out);
    expect(exported.requirements[0]).toEqual({ id: "BIL-R2", kind: "behavior", title: "Invoices show the discount on each line", sources: [{ kind: "conversation", ref: "S-1" }] });
    expect(exported.requirements).toHaveLength(2);
  });
});

describe.runIf(live)("ob context backup and restore", () => {
  const counts = async () => {
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    try {
      const n = (await driver.executeQuery("MATCH (n:Entity) RETURN count(n) AS n")).records[0]!.get("n").toNumber();
      const l = (await driver.executeQuery("MATCH (:Entity)-[r:RELATES_TO]->(:Entity) RETURN count(r) AS n")).records[0]!.get("n").toNumber();
      return { n, l };
    } finally { await driver.close(); }
  };

  it("writes the graph to the records, and leaves the files as they were when nothing changed", async () => {
    const first = await runLoad(["backup"]);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/^backed up \d+ entities and \d+ links/);
    const before = readFileSync(join(loadRoot, "context/graph/entities.jsonl"), "utf8");
    expect(before).toContain('"id":"billing/R1"');
    expect((await runLoad(["backup"])).out).toMatch(/^nothing changed since the last backup of/);
  });

  it("restores the backup into an empty graph, which sync then completes to the same counts, and refuses a graph that isn't empty", async () => {
    const before = await counts();
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    while ((await driver.executeQuery("MATCH (n) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n")).records[0]!.get("n").toNumber() > 0);
    await driver.close();
    const r = await runLoad(["restore"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect((await runLoad(["sync"])).code).toBe(0);
    expect(await counts()).toEqual(before);
    expect((await runLoad(["get", "D-2"])).out).toContain("D-2 SUPERSEDES D-1");
    const again = await runLoad(["restore"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("restore writes only into an empty graph");
  });

  it("with --replace, empties the project's graph and restores the backup into it", async () => {
    const before = await counts();
    expect((await runLoadIn(["record"], JSON.stringify({ nodes: [{ type: "GeneralContext", id: "X-9", text: "Not in the backup" }] }))).code).toBe(0);
    const r = await runLoad(["restore", "--replace"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect((await runLoad(["sync"])).code).toBe(0);
    expect(await counts()).toEqual(before);
    expect((await runLoad(["get", "X-9"])).out).not.toContain("Not in the backup");
  });
});

describe.runIf(live)("one graph on a machine, a group per project", () => {
  it("keeps what one project records out of another project's lookups and counts", async () => {
    vi.stubEnv("OB_GRAPH_GROUP", "other__project");
    vi.resetModules();
    const other = (await import("../../src/graph/cli.ts")).contextCli;
    const runOther = async (argv: string[], stdin?: string) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await other(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => stdin ?? "" }, root, env());
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const doc = { nodes: [{ type: "GeneralContext", id: "X-1", text: "Only the other project knows this" }], links: [] };
    expect((await runOther(["record"], JSON.stringify(doc))).code).toBe(0);
    expect((await runOther(["get", "X-1"])).out).toContain("Only the other project knows this");
    expect((await runOther(["search", "what only the other project knows"])).out).toContain("X-1");
    expect((await runOther(["status"])).out).toMatch(/\n  GeneralContext 1\n/);
    vi.unstubAllEnvs();
    expect((await run(["get", "X-1"])).out).not.toContain("Only the other project knows this");
    expect((await run(["status"])).out).not.toMatch(/\n  GeneralContext 1\n/);
  }, 120_000);
});

describe.runIf(live)("ingestion", () => {
  it("records the context a model names in a session's new lines, which the changed file rests on through inferred links", async () => {
    const driver = neo4j.driver(process.env.OB_GRAPH_BOLT!, neo4j.auth.basic(process.env.OB_GRAPH_USER || "neo4j", process.env.OB_GRAPH_PASSWORD ?? ""));
    while ((await driver.executeQuery("MATCH (n) WITH n LIMIT 2000 DETACH DELETE n RETURN count(*) AS n")).records[0]!.get("n").toNumber() > 0);
    await driver.close();
    expect((await run(["record"], JSON.stringify({ nodes: [{ type: "Requirement", id: "R1", text: "Discounts are computed when an invoice is made, never stored" }] }))).code).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), "ob-ingest-"));
    const log = join(dir, "s.jsonl");
    writeFileSync(log, [
      { owner: "Invoices round each line to cents before the sum, as R1's discounts need." },
      { agent: "Rounding per line." },
      { files: ["src/invoice.ts"] },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const reply = { context: [{ text: "Invoices round each line to cents before summing.", files: ["src/invoice.ts"], requirements: ["R1"], confidence: 0.7 }] };
    const claude = join(dir, "claude");
    writeFileSync(claude, `#!/bin/sh\ncat > /dev/null\necho '${JSON.stringify({ result: JSON.stringify(reply) })}'\n`);
    chmodSync(claude, 0o755);
    process.env.OB_CLAUDE_BIN = claude;
    try {
      const r = await run(["ingest", log, "--lines", "0:3", "--session", "s-9"]);
      expect(r).toMatchObject({ code: 0, out: "recorded 2 nodes and 2 links" });
    } finally { delete process.env.OB_CLAUDE_BIN; }
    const got = await run(["get", "src/invoice.ts"]);
    expect(got.out).toMatch(/src\/invoice\.ts RESTS_ON\(inferred 0\.7\) C-[0-9a-f]{8}/);
    expect(got.out).toContain("src/invoice.ts IMPLEMENTS(inferred 0.7) R1");
  });

  it("refuses lines that aren't a range", async () => {
    expect((await run(["ingest", "/tmp/x.jsonl", "--lines", "5", "--session", "s"])).code).toBe(64);
  });
});
