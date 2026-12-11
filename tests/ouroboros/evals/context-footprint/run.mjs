// The context graph's memory and IO footprint (requirement PC-F31, docs/project-context/resource-footprint.md),
// measured on this repository's whole graph. It starts a fresh graph from the plugin's compose file on ports of its
// own, loads a clone of this repository and its records into it, and checks:
//   1. Neo4j and the Graphiti service together hold at most 1.5 GB at any moment, sampled every 2 s throughout;
//   2. at most 1 GB together after a restart and 20 lookups;
//   3. a session's end with nothing changed writes nothing to the graph and commits nothing to ob-records;
//   4. no ob process opens the session's transcript at a real headless session's end, traced with strace, and the
//      per-message hook reads at most 2 MB of it;
//   5. two writes within an hour make one commit on ob-records;
//   6. 20 lookups make no commit on ob-records and fetch nothing;
//   7. Neo4j's transaction logs stay under 100 MB.
//   node run.mjs
// Needs Docker, strace and a logged-in Claude Code. Removes its graph, volumes included, when it ends.
// Writes tests/ouroboros/.reports/context-footprint/<time>/results.json.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clone, context, envFor, OB, seed } from "../../lib/history.mjs";
import { PLUGIN, REPO } from "../../lib/ob-eval.mjs";

const GB = 1024;
const LIMITS = { peakMb: 1.5 * GB, restMb: 1 * GB, transcriptHookBytes: 2 * 1024 * 1024, txLogMb: 100 };
const PROJECT = "ob-footprint";
const BOLT = 27687, SERVICE = 28765;
const out = join(REPO, "tests/ouroboros/.reports/context-footprint", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(out, { recursive: true });
const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], ...o });
const log = (s) => console.log(`${new Date().toISOString().slice(11, 19)}  ${s}`);

// The graph, from the plugin's own compose file, with only its ports moved.
const ports = join(out, "ports.yaml");
writeFileSync(ports, `services:\n  neo4j:\n    ports: !override\n      - "127.0.0.1:${BOLT}:7687"\n  graphiti:\n    ports: !override\n      - "127.0.0.1:${SERVICE}:8765"\n`);
const compose = (...a) => sh("docker", ["compose", "-p", PROJECT, "-f", join(PLUGIN, "context-graph/compose.yaml"), "-f", ports, ...a]);
const cypher = (q) => sh("docker", ["exec", `${PROJECT}-neo4j-1`, "cypher-shell", "--format", "plain", q]);
function ready() {
  for (const end = Date.now() + 300_000; Date.now() < end;) {
    try { cypher("RETURN 1"); sh("curl", ["-sf", "-m", "3", `http://127.0.0.1:${SERVICE}/healthz`]); return; } catch { spawnSync("sleep", ["3"]); }
  }
  throw new Error("the graph did not come up within 5 minutes");
}
/** The bytes in Neo4j's transaction logs, which grow on any write to the graph. */
const lastTx = () => sh("docker", ["exec", `${PROJECT}-neo4j-1`, "du", "-sb", "/data/transactions/neo4j"]).split("\t")[0];

const toMb = (v) => parseFloat(v) * (/GiB/.test(v) ? 1024 : /KiB/.test(v) ? 1 / 1024 : /B$/.test(v) && !/[KMG]iB/.test(v) ? 1 / 1048576 : 1);
/** What the two containers hold now, in MB. */
function memoryNow() {
  const lines = sh("docker", ["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}", `${PROJECT}-neo4j-1`, `${PROJECT}-graphiti-1`]).trim().split("\n");
  return Object.fromEntries(lines.map((l) => { const [name, use] = l.split(" "); return [name.replace(`${PROJECT}-`, "").replace("-1", ""), Math.round(toMb(use))]; }));
}

const results = {};
const check = (id, pass, detail) => { results[id] = { pass, ...detail }; log(`${pass ? "PASS" : "FAIL"}  ${id}  ${JSON.stringify(detail)}`); };
let sampler;
try {
  log("starting a fresh graph");
  compose("down", "-v");
  compose("up", "-d", "--build");
  ready();
  // Samples both containers every 2 s for the whole run, with the time of each sample.
  const samples = join(out, "memory.log");
  sampler = spawn("sh", ["-c", `while true; do echo "$(date +%s) $(docker stats --no-stream --format '{{.MemUsage}}' ${PROJECT}-neo4j-1 ${PROJECT}-graphiti-1 | awk '{print $1}' | tr '\\n' ' ')" >> ${samples}; sleep 2; done`], { stdio: "ignore", detached: true });
  const phases = [];
  const phase = (name) => phases.push({ name, at: Math.floor(Date.now() / 1000) });

  const at = clone({ id: "FOOT", commit: "origin/main", records: "origin/ob-records" });
  const env = { ...envFor("footprint", at), OB_GRAPH_BOLT: `bolt://127.0.0.1:${BOLT}`, OB_GRAPH_SERVICE: `http://127.0.0.1:${SERVICE}` };
  const home = sh(OB, ["records", "path"], { cwd: at.repo, env }).trim();
  const commits = () => Number(sh("git", ["-C", home, "rev-list", "--count", "HEAD"]).trim());

  phase("load");
  let t = Date.now();
  seed(at, env);
  log(`loaded the graph in ${Math.round((Date.now() - t) / 1000)} s: ${context(at, env, "status").split("\n").filter((l) => /^\s+\w+ \d+$/.test(l)).join(",").replace(/\s+/g, " ")}`);

  // A real headless session that states a decision and edits a file, traced from its start to the end of the
  // ingestion and sync its end starts. Only process starts and the transcript's opens and reads are kept.
  phase("session");
  const session = randomUUID();
  const transcript = join(homedir(), ".claude/projects", at.repo.replace(/[^a-zA-Z0-9]/g, "-"), `${session}.jsonl`);
  const trace = join(out, "strace");
  t = Date.now();
  // Two turns, so the hook on the second message finds a transcript to read. No setting sources: the repository's own
  // settings would also load the ob plugin this machine installed.
  // A trace file for each process, so no call is split across lines by another process's.
  mkdirSync(trace, { recursive: true });
  const turn = (message, first) => spawnSync("strace", ["-ff", "-qq", "-y", "-s", "200", "-e", "trace=execve,openat,read,pread64", "-o", join(trace, first ? "a" : "b"),
    "claude", "-p", message, ...(first ? ["--session-id", session] : ["--resume", session]),
    "--plugin-dir", PLUGIN, "--setting-sources", "", "--model", "haiku", "--dangerously-skip-permissions", "--output-format", "json"],
  { cwd: at.repo, env, encoding: "utf8", timeout: 900_000 });
  turn("We decided invoices round each line to cents before the sum. Use the Edit tool to add that sentence as the last line of README.md.", true);
  const traced = turn("Also note in README.md, on its last line, that totals are kept in cents.", false);
  const edited = sh("git", ["-C", at.repo, "status", "--short"]).trim();
  log(`the session and the work its end started took ${Math.round((Date.now() - t) / 1000)} s (exit ${traced.status})`);
  const argv = new Map();
  const reads = new Map();
  const openers = new Set();
  for (const file of readdirSync(trace)) {
    const pid = file;
    for (const l of readFileSync(join(trace, file), "utf8").split("\n")) {
      const exec = /^execve\("[^"]*", \[(.*?)\]/.exec(l);
      if (exec && !/ = -1 /.test(l)) argv.set(pid, exec[1].replace(/"/g, ""));
      else if (!l.includes(transcript)) continue;
      else if (l.startsWith("openat(") && !/ = -1 /.test(l)) openers.add(pid);
      else if (/^(read|pread64)\(/.test(l)) reads.set(pid, (reads.get(pid) ?? 0) + Math.max(0, Number(/ = (-?\d+)$/.exec(l)?.[1] ?? 0)));
    }
  }
  const ob = [...openers].map((pid) => ({ pid, argv: argv.get(pid) ?? "?", bytes: reads.get(pid) ?? 0 })).filter((p) => /\/bin\/ob|keep-working/.test(p.argv));
  const atEnd = ob.filter((p) => !/hook, requirements/.test(p.argv));
  const perMessage = ob.filter((p) => /hook, requirements/.test(p.argv));
  // The check has teeth only when the per-message hook did open the transcript and the session did change a file.
  check("4 transcript", atEnd.length === 0 && perMessage.length > 0 && perMessage.every((p) => p.bytes <= LIMITS.transcriptHookBytes) && edited !== "",
    { transcriptBytes: existsSync(transcript) ? statSync(transcript).size : 0, edited, sessionLog: readFileSync(join(at.state, "sessions", `${session}.jsonl`), "utf8").split("\n").filter(Boolean).length, obAtEnd: atEnd, perMessageHook: perMessage.map((p) => p.bytes) });

  // The same session's end again, now with nothing new, and the sync an idle end would run.
  phase("idle end");
  const tx = lastTx(), c0 = commits();
  sh(OB, ["hook", "ingest"], { cwd: at.repo, env, input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: session, cwd: at.repo }), stdio: ["pipe", "pipe", "pipe"] });
  const synced = context(at, env, "sync").trim();
  spawnSync("sleep", ["5"]);
  check("3 idle end", lastTx() === tx && commits() === c0, { sync: synced, lastTx: [tx, lastTx()], commits: commits() - c0 });

  phase("writes");
  spawnSync("rm", ["-f", `${home}.flushed`]);
  const c1 = commits();
  for (const id of [1, 2]) {
    const doc = join(out, `write-${id}.json`);
    writeFileSync(doc, JSON.stringify({ nodes: [{ type: "GeneralContext", id: `C-foot${id}`, text: `Footprint check ${id}: invoices are monthly.` }] }));
    context(at, env, "record", doc);
  }
  check("5 two writes", commits() - c1 === 1, { commits: commits() - c1 });

  phase("lookups");
  const QUESTIONS = ["what are the goals of ob", "supervisor morning summary", "pixie-env secret set", "context graph storage", "ob:hello checks", "command center dashboard", "auto update", "work records", "envd relay", "design revision"];
  const fetched = () => [`${home}.fetched`, join(sh("git", ["-C", home, "rev-parse", "--absolute-git-dir"]).trim(), "FETCH_HEAD")].map((f) => (existsSync(f) ? statSync(f).mtimeMs : 0)).join(",");
  const c2 = commits(), f2 = fetched();
  for (const q of [...QUESTIONS, ...QUESTIONS]) context(at, env, "context", q);
  check("6 lookups", commits() === c2 && fetched() === f2, { commits: commits() - c2, fetched: fetched() !== f2 });

  phase("restart");
  compose("restart");
  ready();
  for (const q of [...QUESTIONS, ...QUESTIONS]) context(at, env, "context", q);
  spawnSync("sleep", ["5"]);
  const rest = memoryNow();
  check("2 at rest", rest.neo4j + rest.graphiti <= LIMITS.restMb, { ...rest, totalMb: rest.neo4j + rest.graphiti });

  const txLog = Number(sh("docker", ["exec", `${PROJECT}-neo4j-1`, "du", "-sm", "/data/transactions/neo4j"]).split("\t")[0]);
  check("7 transaction logs", txLog < LIMITS.txLogMb, { mb: txLog });

  process.kill(-sampler.pid);
  sampler = undefined;
  const rows = readFileSync(samples, "utf8").trim().split("\n").map((l) => { const [ts, a, b] = l.split(" "); return { ts: Number(ts), mb: Math.round(toMb(a ?? "0") + toMb(b ?? "0")) }; }).filter((r) => r.mb > 0);
  const peaks = phases.map((p, i) => ({ phase: p.name, peakMb: Math.max(0, ...rows.filter((r) => r.ts >= p.at && r.ts < (phases[i + 1]?.at ?? Infinity)).map((r) => r.mb)) }));
  const peak = Math.max(...peaks.map((p) => p.peakMb));
  check("1 peak", peak <= LIMITS.peakMb, { peakMb: peak, byPhase: peaks, samples: rows.length });
} finally {
  if (sampler) try { process.kill(-sampler.pid); } catch { /* gone */ }
  try { compose("down", "-v"); } catch { /* not up */ }
}
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
const failed = Object.entries(results).filter(([, r]) => !r.pass).map(([id]) => id);
console.log(`\n${Object.keys(results).length - failed.length} of 7 limits held${failed.length ? `; failed: ${failed.join(", ")}` : ""}. Report: ${out}/results.json`);
process.exit(failed.length || Object.keys(results).length < 7 ? 1 : 0);
