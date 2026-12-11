/**
 * `ob context`: the project's context graph on this machine (docs/project-context/design.yaml), whose commands run in the engine,
 * so this runs `bin/ob-engine context` with the same arguments and returns its exit code. When the project keeps its
 * records on `ob-records`, that branch is the graph's storage (docs/project-context/resource-footprint.md). A write
 * goes into this machine's graph at once, and a lookup reads only that graph. At most once an hour, a write also takes
 * up what other machines pushed, by the lines their backup changed, then backs the graph up, commits the backup there
 * and pushes it in the background (records.ts).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pluginRoot } from "./mcpconfig.js";
import { commitRecords, freshen, pushInBackground, RECORDS_BRANCH, recordsHome, withRecordsLock } from "./records.js";
import { repoStateDir } from "./work.js";

/** The engine to run: `OB_ENGINE_BIN` when set, else `bin/ob-engine` under the plugin's directory. */
export function engineBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.OB_ENGINE_BIN || join(pluginRoot(env), "bin", "ob-engine");
}

/** The engine's commands that change files in the records. */
const WRITES = new Set(["init", "backup"]);
/** The engine's commands that change the graph: one an hour ends with the graph's backup committed on ob-records. */
const GRAPH_WRITES = new Set(["record", "ingest", "sync", "load"]);

/** The git tree of the graph's backup on the records' HEAD, or "" when they hold none. */
const backupTree = (home: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD:context/graph"], { cwd: home, encoding: "utf8" }).stdout?.trim() ?? "";
/** The backup this machine's graph of `group` last matched: one it restored, or one it wrote. */
const loaded = (home: string, group: string) => { try { return readFileSync(`${home}.${group}.graph`, "utf8"); } catch { return ""; } };

/** The empty git tree: what a machine's graph matched before it took up any backup. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Whether the last backup of `group` is an hour old, or OB_FLUSH_MS old when set. */
const due = (home: string, group: string) => {
  try { return Date.now() - statSync(`${home}.${group}.flushed`).mtimeMs >= Number(process.env.OB_FLUSH_MS ?? 3_600_000); } catch { return true; }
};

/** Runs `ob-engine context <args>`, prints what it prints, and returns its exit code. */
export function storeCommand(args: string[], io: { out: (s: string) => void; err: (s: string) => void }): number {
  const group = "context";
  const bin = engineBin();
  if (!existsSync(bin)) { io.err(`ob: no engine at ${bin}; ob ${group} runs the plugin's bin/ob-engine (set OB_ENGINE_BIN to name another)`); return 2; }
  const home = recordsHome();
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || process.cwd();
  const profileDir = process.env.OB_PROFILE_DIR ?? join(top, ".ouroboros");
  // One graph on a machine holds each project in its own group, named by its repository as its state folder is
  // (<owner>__<repo>), in the only characters the graph's search accepts: letters, digits, dashes and underscores.
  const graphGroup = process.env.OB_GRAPH_GROUP || basename(repoStateDir()).replace(/[^A-Za-z0-9_-]/g, "-");
  let env: NodeJS.ProcessEnv = { ...process.env, OB_GRAPH_GROUP: graphGroup };
  if (home) {
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: top, encoding: "utf8" }).stdout?.trim();
    env = { ...env, OB_STORE_ROOT: home, OB_PROFILE_DIR: profileDir, ...(head ? { OB_CODE_HEAD: head } : {}) };
  }
  const engine = (argv: string[], input: "inherit" | "ignore" = "ignore") =>
    spawnSync(process.execPath, [bin, group, ...argv], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: [input, "pipe", "pipe"], env });
  /** Takes up what other machines pushed, then commits this machine's backup; an error when it couldn't. */
  const flush = (): { saved: boolean; error?: string } => {
    const tree = backupTree(home!);
    if (tree && tree !== loaded(home!, graphGroup)) {
      // A group this machine never backed up, such as one a project's graph was renamed to, takes up the whole backup.
      const took = engine(["restore", "--since", loaded(home!, graphGroup) || EMPTY_TREE]);
      // This machine's backup would drop what the branch holds and its graph lacks, so it waits for the next write.
      if (took.status !== 0) return { saved: false, error: `ob: could not take up the graph's backup from ${RECORDS_BRANCH}, so this machine's backup waits: ${(took.stderr || took.stdout).trim()}\n` };
      writeFileSync(`${home}.${graphGroup}.graph`, tree);
    }
    const backup = engine(["backup"]);
    if (backup.status !== 0) return { saved: false, error: `ob: the graph changed, but its backup failed: ${backup.stderr.trim()}\n` };
    const saved = commitRecords(home!, "ob context backup");
    writeFileSync(`${home}.${graphGroup}.graph`, backupTree(home!));
    writeFileSync(`${home}.${graphGroup}.flushed`, "");
    return { saved };
  };
  // Standard input passes through, so `record` reads what was piped to ob. A write holds the records lock, so a
  // background push's rebase never changes the records under it.
  // The fetch's rebase takes the records lock itself, so it runs before the write takes it.
  const flushing = Boolean(home) && GRAPH_WRITES.has(args[0] ?? "") && due(home!, graphGroup);
  if (flushing) freshen(home!, true);
  const r = home && (WRITES.has(args[0] ?? "") || GRAPH_WRITES.has(args[0] ?? "")) ? withRecordsLock(home, () => {
    const done = engine(args, "inherit");
    if (done.status !== 0) return { ...done, saved: false };
    if (!GRAPH_WRITES.has(args[0]!)) return { ...done, saved: commitRecords(home, `ob context ${args[0]}`) };
    if (!flushing) return { ...done, saved: false };
    const f = flush();
    return { ...done, stderr: `${done.stderr}${f.error ?? ""}`, saved: f.saved };
  }) : { ...engine(args, "inherit"), saved: false };
  if (r.stdout) io.out(r.stdout.replace(/\n$/, ""));
  if (r.stderr) io.err(r.stderr.replace(/\n$/, ""));
  if (r.error || r.status === null) { io.err(`ob: ${bin} did not finish: ${r.error?.message ?? `signal ${r.signal}`}`); return 2; }
  if (home && r.saved) pushInBackground(home);
  return r.status;
}
