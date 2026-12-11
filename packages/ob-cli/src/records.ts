/**
 * The records home: a worktree of the project's orphan `ob-records` branch, in the repo's state folder, where ob keeps
 * the context store, the design docs and the work records once a project has that branch
 * (docs/project-context/records-branch.md). ob commits each write there and pushes it in the background, and fetches
 * before a read when the last fetch is older than FRESH_MS, so every machine sees the others' records within about a
 * minute.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pluginRoot } from "./mcpconfig.js";
import { ProfileError } from "./profile.js";
import { claudeRunner, replyObject, resultText } from "./session.js";
import { repoStateDir } from "./work.js";

export const RECORDS_BRANCH = "ob-records";
const REMOTE = `origin/${RECORDS_BRANCH}`;
const FRESH_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const LOCK_WAIT_MS = 120_000;
const PUSH_TRIES = 3;

const git = (cwd: string, args: string[], timeout?: number) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(timeout ? { timeout } : {}) });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const has = (cwd: string, ref: string) => git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;

/** Where the worktree sits for the checkout at `cwd`. */
export const recordsDir = (cwd = process.cwd()): string => join(repoStateDir(cwd), "records");

/**
 * The records worktree when the project keeps its records on `ob-records`, locally or on `origin`, adding the worktree
 * on first use; null when the project has no such branch, so its records stay in the checkout.
 */
export function recordsHome(cwd = process.cwd()): string | null {
  const dir = recordsDir(cwd);
  if (existsSync(join(dir, ".git"))) return dir;
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return null;
  const local = has(top.out, `refs/heads/${RECORDS_BRANCH}`);
  if (!local && !has(top.out, `refs/remotes/${REMOTE}`)) return null;
  git(top.out, ["worktree", "prune"]);
  const add = git(top.out, local ? ["worktree", "add", dir, RECORDS_BRANCH] : ["worktree", "add", "--track", "-b", RECORDS_BRANCH, dir, REMOTE]);
  // Another ob process may have added it at the same moment.
  if (!add.ok && !existsSync(join(dir, ".git"))) throw new ProfileError(`could not add the records worktree at ${dir}: ${add.err.split("\n").pop()}`);
  return dir;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether the process that wrote a lock file is gone, so the lock can be taken. */
function abandoned(lock: string): boolean {
  try { process.kill(Number(readFileSync(lock, "utf8")), 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Runs `fn` holding this machine's lock on the records worktree, so two ob processes never change it at once. */
export function withRecordsLock<T>(home: string, fn: () => T): T {
  const lock = `${home}.lock`;
  for (const end = Date.now() + LOCK_WAIT_MS; ;) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch {
      if (abandoned(lock)) { try { unlinkSync(lock); } catch { /* another process took it first */ } continue; }
      if (Date.now() > end) throw new ProfileError(`the records worktree's lock ${lock} has been held over ${LOCK_WAIT_MS / 1000} s`);
      sleep(100);
    }
  }
  try { return fn(); } finally { try { unlinkSync(lock); } catch { /* already gone */ } }
}

/** The record files that hold many rows, each with the field of its rows and the field that names a row. */
const ROW_FILES: Record<string, [list: string, key: string]> = {
  "requirements.json": ["requirements", "id"],
  "inventory.json": ["requirements", "id"],
  "verification.json": ["rows", "id"],
  "catalog.json": ["rows", "flowId"],
  "scenarios.json": ["scenarios", "title"],
  "decisions.json": ["decisions", "id"],
  "paths.json": ["paths", "glob"],
};

/** A value as JSON with its keys in order, so a row reformatted reads the same. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
      : JSON.stringify(v) ?? "null";

/**
 * `ob records merge-rows <base> <current> <other> <path>`, git's merge driver for ROW_FILES: merges row by row, so
 * two machines that changed different rows of one area keep both. A row both changed takes `other`'s version, which
 * in a rebase is this machine's newer write, and a row one side removed and the other changed is kept as changed.
 * Writes the result over `current`; false when a file isn't JSON.
 */
export function mergeRows(base: string, current: string, other: string, name: string): boolean {
  const [list, key] = ROW_FILES[name.split("/").pop()!] ?? [];
  let docs: Record<string, unknown>[];
  try { docs = [base, current, other].map((f) => JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>); } catch { return false; }
  if (!list || !key || !docs.every((d) => Array.isArray(d[list]))) return false;
  const rows = (d: Record<string, unknown>) => new Map((d[list] as Record<string, unknown>[]).map((r) => [String(r[key]), r]));
  const [o, a, b] = docs.map(rows) as [Map<string, unknown>, Map<string, unknown>, Map<string, unknown>];
  const same = (x: unknown, y: unknown) => canonical(x) === canonical(y);
  const out: unknown[] = [];
  for (const id of new Set([...a.keys(), ...b.keys(), ...o.keys()])) {
    const was = o.get(id), mine = a.get(id), theirs = b.get(id);
    const row = same(theirs, was) ? mine : theirs === undefined && !same(mine, was) ? mine : theirs;
    if (row !== undefined) out.push(row);
  }
  writeFileSync(current, JSON.stringify({ ...docs[2], [list]: out }, null, 2) + "\n");
  return true;
}

const rebasing = (home: string) => existsSync(resolve(home, git(home, ["rev-parse", "--git-path", "rebase-merge"]).out));

/**
 * Two machines' work records with one id are two builds: the other machine's keeps the id, and this machine's takes
 * the id with its machine's name added. In a rebase, stage 2 is the other machine's and stage 3 is this machine's.
 */
function keepBoth(home: string, file: string): boolean {
  if (!file.startsWith("work-records/")) return false;
  const read = (stage: number) => { try { return JSON.parse(git(home, ["show", `:${stage}:${file}`]).out) as { id?: string; machine?: string }; } catch { return null; } };
  const [theirs, mine] = [read(2), read(3)];
  if (!theirs || !mine?.id || !mine.machine || theirs.machine === mine.machine) return false;
  const id = `${mine.id}-${mine.machine}`;
  writeFileSync(join(home, "work-records", `${id}.json`), JSON.stringify({ ...mine, id }, null, 2) + "\n");
  git(home, ["checkout", "--ours", "--", file]);
  git(home, ["add", "--", file, `work-records/${id}.json`]);
  return true;
}

const CONFLICT = /^<<<<<<< [^\n]*\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>> [^\n]*\n/gm;

/**
 * Merges the conflicts git left in `file` with a Sonnet agent, and stages the file; false when the agent gave no
 * whole answer. In a rebase, `a` is the other machines' side and `b` this machine's.
 */
function agentMerge(home: string, file: string): boolean {
  const path = join(home, file);
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  const conflicts = [...text.matchAll(CONFLICT)].map((m) => ({ a: m[1]!, b: m[2]!}));
  if (!conflicts.length) return false;
  const input = `Two machines changed the same lines of ${file}, a file on a project's ${RECORDS_BRANCH} branch, where ob keeps the project's records. In each conflict, "a" is what other machines pushed and "b" is this machine's newer change.

Merge each conflict so that neither machine's change is lost: keep every line either side added, and where both sides changed one record, keep one record that holds both changes, preferring "b" where they disagree. In a JSON Lines file, each line is one record, and two lines with the same "id" are the same record. Keep the order the file uses, such as lines sorted by id.

Answer only with JSON: {"merged": ["<the merged lines of conflict 1>", ...]}, one string per conflict, in order, each ending with a newline.

Conflicts: ${JSON.stringify(conflicts)}`;
  const r = claudeRunner(["-p", "--model", "sonnet", "--output-format", "json", "--tools", "", "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--setting-sources", ""], { input, timeoutMs: 300_000, env: { ...process.env, OB_NESTED: "1" } });
  const merged = r.ok ? replyObject(resultText(r.stdout))?.merged : undefined;
  if (!Array.isArray(merged) || merged.length !== conflicts.length || !merged.every((m) => typeof m === "string")) return false;
  let i = 0;
  writeFileSync(path, text.replace(CONFLICT, () => merged[i++] as string));
  return git(home, ["add", "--", file]).ok;
}

/**
 * Puts this machine's commits on top of `origin/ob-records`. A file both machines changed that the row merge can't
 * merge goes to a Sonnet agent; when the agent can't merge it, the file keeps this machine's version, so the records
 * never stop syncing, and it is noted in `<home>.clashes`.
 */
function rebase(home: string): void {
  if (!has(home, REMOTE)) return;
  git(home, ["config", "merge.ob-rows.driver", `"${process.execPath}" "${join(pluginRoot(), "bin", "ob")}" records merge-rows %O %A %B %P`]);
  if (git(home, ["-c", "merge.conflictStyle=merge", "rebase", "--autostash", REMOTE]).ok) return;
  const kept: string[] = [];
  for (let i = 0; i < 1000 && rebasing(home); i++) {
    for (const f of git(home, ["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean)) {
      if (keepBoth(home, f) || agentMerge(home, f)) continue;
      git(home, git(home, ["checkout", "--theirs", "--", f]).ok ? ["add", "--", f] : ["rm", "--quiet", "--", f]);
      kept.push(f);
    }
    if (!git(home, ["-c", "core.editor=true", "-c", "merge.conflictStyle=merge", "rebase", "--continue"]).ok && !git(home, ["diff", "--name-only", "--diff-filter=U"]).out) git(home, ["rebase", "--skip"]);
  }
  if (rebasing(home)) { git(home, ["rebase", "--abort"]); throw new ProfileError(`this machine's records could not be put on ${REMOTE}; they stay local`); }
  if (kept.length) appendFileSync(`${home}.clashes`, kept.map((f) => `${new Date().toISOString()} kept this machine's ${f} over another machine's change\n`).join(""));
}

/** Fetches and rebases onto what other machines pushed, at most once every FRESH_MS unless `now`; a slow or failed fetch reads what is here. */
export function freshen(home: string, now = false): void {
  const stamp = `${home}.fetched`;
  try { if (!now && Date.now() - statSync(stamp).mtimeMs < FRESH_MS) return; } catch { /* never fetched */ }
  writeFileSync(stamp, "");
  if (!git(home, ["fetch", "--quiet", "origin", RECORDS_BRANCH], FETCH_TIMEOUT_MS).ok) return;
  try { withRecordsLock(home, () => rebase(home)); } catch { /* reads what is here; the next push says why */ }
}

/** Commits the worktree's changes, or only `paths` when given; true when there was one. The caller holds the lock. */
export function commitRecords(home: string, message: string, paths: string[] = []): boolean {
  git(home, ["add", "-A", "--", ...paths]);
  if (git(home, ["diff", "--cached", "--quiet", "--", ...paths]).ok) return false;
  const c = git(home, ["commit", "--quiet", "-m", message, "--", ...paths]);
  if (!c.ok) throw new ProfileError(`could not commit the records: ${c.err}`);
  return true;
}

/** Pushes this machine's commits, rebasing onto another machine's push and trying again; the reason when it can't. */
export function pushRecords(home: string): string | null {
  let why = "";
  for (let i = 0; i < PUSH_TRIES; i++) {
    git(home, ["fetch", "--quiet", "origin", RECORDS_BRANCH]);
    try { withRecordsLock(home, () => rebase(home)); } catch (e) { return (e as Error).message; }
    const p = git(home, ["push", "--quiet", "-u", "origin", `HEAD:${RECORDS_BRANCH}`]);
    if (p.ok) return null;
    why = p.err.split("\n").pop() ?? "";
  }
  return `the push was refused ${PUSH_TRIES} times: ${why}`;
}

/** Starts `ob records push` on its own, so the command that wrote a record doesn't wait for the network. */
export function pushInBackground(home: string): void {
  spawn(process.execPath, [join(pluginRoot(), "bin", "ob"), "records", "push"], { cwd: home, detached: true, stdio: "ignore" }).unref();
}

/** The commits this machine hasn't pushed yet. */
export function unpushed(home: string): number {
  const r = git(home, ["rev-list", "--count", has(home, REMOTE) ? `${REMOTE}..HEAD` : "HEAD"]);
  return r.ok ? Number(r.out) : 0;
}

/** The GitHub page of a file on `ob-records`, from the clone's `origin`. */
export function recordUrl(home: string, path: string): string {
  const url = git(home, ["remote", "get-url", "origin"]).out;
  const repo = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1];
  return repo ? `https://github.com/${repo}/blob/${RECORDS_BRANCH}/${path}` : `${RECORDS_BRANCH}:${path}`;
}

/** What `rebase` noted about files it kept over another machine's change. */
export const clashes = (home: string): string => { try { return readFileSync(`${home}.clashes`, "utf8"); } catch { return ""; } };


