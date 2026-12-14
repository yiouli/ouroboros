// The ob-records branch as the context graph's storage (docs/project-context/design.yaml, "Architecture", and
// docs/project-context/resource-footprint.md): at most once an hour a write to the graph takes up what other machines
// pushed and backs the graph up there, a lookup reads only this machine's graph, and a backup two machines changed at
// once is merged by a Sonnet agent. Two clones of one bare remote stand in for two machines, and
// a stand-in engine keeps each machine's graph in a JSON file.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/index.js";
import { pushRecords, recordsHome } from "../src/records.js";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `ob-graph-storage-${name}-`));
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...IDENTITY } }).trim();

const ENGINE = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const file = process.env.OB_FAKE_GRAPH + "." + process.env.OB_GRAPH_GROUP;
const read = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
const write = (g) => fs.writeFileSync(file, JSON.stringify(g));
const [, cmd, ...rest] = process.argv.slice(2);
const dir = path.join(process.env.OB_STORE_ROOT, "context", "graph");
const backup = path.join(dir, "entities.jsonl");
if (cmd === "record") { const g = read(); for (const n of JSON.parse(fs.readFileSync(rest[0], "utf8")).nodes) g[n.id] = n; write(g); console.log("recorded"); }
else if (cmd === "get") { const n = read()[rest[0]]; if (!n) { console.error("no node " + rest[0]); process.exit(1); } console.log(n.id + " " + n.text); }
else if (cmd === "backup") { fs.mkdirSync(dir, { recursive: true }); const g = read(); fs.writeFileSync(backup, Object.keys(g).sort().map((k) => JSON.stringify(g[k]) + "\\n").join("")); console.log("backed up"); }
else if (cmd === "restore" && rest[0] === "--since") {
  if (process.env.OB_FAKE_RESTORE_FAILS) { console.error("the graph service is down"); process.exit(1); }
  const diff = require("child_process").execFileSync("git", ["diff", "--unified=0", rest[1], "HEAD:context/graph"], { cwd: process.env.OB_STORE_ROOT, encoding: "utf8" });
  const g = read();
  const added = new Set(diff.split("\\n").filter((l) => l.startsWith("+{")).map((l) => JSON.parse(l.slice(1)).id));
  for (const l of diff.split("\\n")) if (/^[-+][{]/.test(l)) { const n = JSON.parse(l.slice(1)); if (l[0] === "+") g[n.id] = n; else if (!added.has(n.id)) delete g[n.id]; }
  write(g); console.log("took up");
}
else if (cmd === "restore") {
  if (!rest.includes("--replace") && Object.keys(read()).length) { console.error("restore writes only into an empty graph"); process.exit(1); }
  const g = {}; for (const l of fs.readFileSync(backup, "utf8").split("\\n").filter(Boolean)) { const n = JSON.parse(l); g[n.id] = n; } write(g); console.log("restored");
}
`;

// A stand-in for claude: it answers each conflict with both sides' lines, sorted.
const CLAUDE = `#!/usr/bin/env node
const input = require("fs").readFileSync(0, "utf8");
const conflicts = JSON.parse(input.slice(input.indexOf("[", input.indexOf("Conflicts:"))));
const merged = conflicts.map((c) => [...new Set((c.a + c.b).split("\\n").filter(Boolean))].sort().map((l) => l + "\\n").join(""));
process.stdout.write(JSON.stringify({ result: JSON.stringify({ merged }) }));
`;

let saved: NodeJS.ProcessEnv;
let cwd: string;
// The fixtures and the backup commit, so they need an identity on a machine with none set, such as a CI runner.
beforeEach(() => {
  saved = { ...process.env };
  cwd = process.cwd();
  Object.assign(process.env, { GIT_AUTHOR_NAME: "ob test", GIT_AUTHOR_EMAIL: "ob@test", GIT_COMMITTER_NAME: "ob test", GIT_COMMITTER_EMAIL: "ob@test" });
});
afterEach(() => { process.env = saved; process.chdir(cwd); });

function setup() {
  const remote = tmp("remote");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("seed");
  git(seed, "clone", "-q", remote, ".");
  git(seed, "commit", "-q", "--allow-empty", "-m", "code");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(seed, "checkout", "-q", "--orphan", "ob-records");
  execFileSync("mkdir", ["-p", join(seed, "context")]);
  writeFileSync(join(seed, "context/ontology.yaml"), "entities: {}\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "records");
  git(seed, "push", "-q", "origin", "ob-records");
  const bin = tmp("bin");
  writeFileSync(join(bin, "ob-engine"), ENGINE);
  writeFileSync(join(bin, "claude"), CLAUDE);
  chmodSync(join(bin, "claude"), 0o755);
  const machine = (name: string) => {
    const dir = tmp(name);
    git(dir, "clone", "-q", remote, ".");
    return { dir, state: tmp(`${name}-state`), graph: join(tmp(`${name}-graph`), "graph.json") };
  };
  return { remote, bin, a: machine("a"), b: machine("b") };
}

type Machine = { dir: string; state: string; graph: string };

/** Runs `ob <argv>` as `m`: in its clone, with its state folder and its graph. */
function ob(m: Machine, bin: string, ...argv: string[]) {
  process.chdir(m.dir);
  Object.assign(process.env, {
    OB_STATE_HOME: m.state, OB_FAKE_GRAPH: m.graph, OB_ENGINE_BIN: join(bin, "ob-engine"), OB_CLAUDE_BIN: join(bin, "claude"), ...IDENTITY,
  });
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function record(m: Machine, bin: string, id: string, text: string) {
  const doc = join(tmp("doc"), "doc.json");
  writeFileSync(doc, JSON.stringify({ nodes: [{ type: "GeneralContext", id, text }] }));
  return ob(m, bin, "context", "record", doc);
}

/** Pushes `m`'s records commits, as the background push does. */
function push(m: Machine, bin: string) {
  ob(m, bin, "records", "status");
  expect(pushRecords(recordsHome(m.dir)!)).toBeNull();
}

/** Lets `m`'s next command fetch, which ob otherwise skips within 30 s of the last fetch. */
const stale = (m: Machine) => { process.env.OB_STATE_HOME = m.state; rmSync(`${recordsHome(m.dir)}.fetched`, { force: true }); };

const remoteBackup = (remote: string) => git(remote, "show", "ob-records:context/graph/entities.jsonl");

describe("the ob-records branch as the context graph's storage", () => {
  it("commits the graph's backup on ob-records at the first write, and the push carries it to the remote", () => {
    const { remote, bin, a } = setup();
    expect(record(a, bin, "C-1", "Prices are in cents").code).toBe(0);
    const home = recordsHome(a.dir)!;
    expect(git(home, "log", "-1", "--format=%s")).toBe("ob context backup");
    expect(git(home, "show", "HEAD:context/graph/entities.jsonl")).toContain('"id":"C-1"');
    push(a, bin);
    expect(remoteBackup(remote)).toContain('"id":"C-1"');
  });

  it("puts a write in this machine's graph at once, and commits no backup until an hour after the last (teeth)", () => {
    const { bin, a } = setup();
    record(a, bin, "C-1", "Prices are in cents");
    const home = recordsHome(a.dir)!;
    const first = git(home, "rev-parse", "HEAD");
    expect(record(a, bin, "C-2", "Carts expire after a day").code).toBe(0);
    expect(ob(a, bin, "context", "get", "C-2").out).toBe("C-2 Carts expire after a day");
    expect(git(home, "rev-parse", "HEAD")).toBe(first);
    process.env.OB_FLUSH_MS = "0";
    record(a, bin, "C-3", "Refunds go to the original card");
    expect(git(home, "show", "HEAD:context/graph/entities.jsonl")).toContain('"id":"C-2"');
  });

  it("moves a graph stored under an earlier name onto the project's name at its next write, from the backup (teeth)", () => {
    const { bin, a } = setup();
    process.env.OB_GRAPH_GROUP = "an-earlier-name";
    expect(record(a, bin, "C-1", "Prices are in cents").code).toBe(0);
    delete process.env.OB_GRAPH_GROUP;
    expect(ob(a, bin, "context", "get", "C-1").code).toBe(1);
    expect(record(a, bin, "C-2", "Carts expire after a day").code).toBe(0);
    expect(ob(a, bin, "context", "get", "C-1").out).toBe("C-1 Prices are in cents");
    expect(ob(a, bin, "context", "get", "C-2").out).toBe("C-2 Carts expire after a day");
  });

  it("takes up another machine's updates at its next backup, keeping what its own graph holds", () => {
    const { bin, a, b } = setup();
    record(a, bin, "C-1", "Prices are in cents");
    push(a, bin);
    expect(ob(b, bin, "context", "get", "C-1").code).toBe(1);
    record(b, bin, "C-2", "Carts expire after a day");
    expect(ob(b, bin, "context", "get", "C-1")).toMatchObject({ code: 0, out: "C-1 Prices are in cents" });
    expect(ob(b, bin, "context", "get", "C-2").code).toBe(0);
  });

  it("keeps a write in the graph but holds its backup while it can't take up the branch's, so the backup drops nothing", () => {
    const { remote, bin, a, b } = setup();
    record(a, bin, "C-1", "Prices are in cents");
    push(a, bin);
    process.env.OB_FAKE_RESTORE_FAILS = "1";
    const held = record(b, bin, "C-2", "Carts expire after a day");
    expect(held.code).toBe(0);
    expect(held.err).toContain("this machine's backup waits");
    expect(ob(b, bin, "context", "get", "C-2").code).toBe(0);
    expect(remoteBackup(remote)).not.toContain('"id":"C-2"');
    const home = recordsHome(b.dir)!;
    expect(git(home, "rev-parse", "HEAD")).toBe(git(home, "rev-parse", "origin/ob-records"));
  });

  it("merges a backup both machines changed at once with an agent, keeping both machines' entities", () => {
    const { remote, bin, a, b } = setup();
    process.env.OB_FLUSH_MS = "0";
    record(a, bin, "C-1", "Prices are in cents");
    push(a, bin);
    record(a, bin, "C-2", "Carts expire after a day");
    record(b, bin, "C-3", "Refunds go to the original card");
    push(a, bin);
    push(b, bin);
    const merged = remoteBackup(remote);
    for (const id of ["C-1", "C-2", "C-3"]) expect(merged).toContain(`"id":"${id}"`);
    expect(merged).not.toContain("<<<<<<<");
    record(a, bin, "C-4", "Invoices are monthly");
    record(b, bin, "C-5", "Coupons stack once");
    expect(ob(a, bin, "context", "get", "C-3").out).toBe("C-3 Refunds go to the original card");
    expect(ob(b, bin, "context", "get", "C-2").out).toBe("C-2 Carts expire after a day");
  });
});
