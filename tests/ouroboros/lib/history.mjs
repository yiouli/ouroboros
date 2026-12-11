// A copy of this repository as it stood at a past moment, for the context evals: a clone at that moment's commit of
// main (and of ob-records, once the records moved there), pushing only to a temporary remote, with a fake gh, and
// the graph group the case's records and code load into. The commits come from OB_HISTORY_REPO when set: a clone of
// this repository's recent history holding each case's commit as branch c-<commit>, for an environment with no clone
// of this one.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fakeGh, PLUGIN, REPO } from "./ob-eval.mjs";

export const OB = join(PLUGIN, "bin/ob");
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Clones the case's commit, and its records commit as ob-records, into a fresh folder with its own state. */
export function clone(c) {
  const base = mkdtempSync(join(tmpdir(), `ob-history-${c.id}-`));
  const remote = join(base, "remote.git");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  const from = process.env.OB_HISTORY_REPO;
  const ref = (commit) => (from ? `refs/heads/c-${commit}` : git(REPO, "rev-parse", `${commit}^{commit}`));
  git(remote, "fetch", "-q", "--update-shallow", from || REPO, `${ref(c.commit)}:refs/heads/main`, ...(c.records ? [`${ref(c.records)}:refs/heads/ob-records`] : []));
  git(base, "clone", "-q", `file://${remote}`, "repo");
  const state = join(base, "state");
  mkdirSync(state);
  return { repo: join(base, "repo"), state };
}

/** The case's environment: its graph group and state, this checkout's ob first on the PATH, the fake gh before it. */
export function envFor(group, { state }) {
  const env = {
    ...process.env, OB_GRAPH_GROUP: group, OB_STATE_HOME: state, PATH: `${join(PLUGIN, "bin")}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "eval", GIT_AUTHOR_EMAIL: "eval@x", GIT_COMMITTER_NAME: "eval", GIT_COMMITTER_EMAIL: "eval@x",
  };
  // This session's own Claude Code markers go, but not the sign-in token an environment's sessions use.
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete env[k];
  const { PATH_PREPEND, ...gh } = fakeGh({ state });
  return { ...env, ...gh, PATH: `${PATH_PREPEND}:${env.PATH}` };
}

/** Runs `ob context <args>` in the clone and returns what it printed. */
export const context = (at, env, ...args) =>
  execFileSync(OB, ["context", ...args], { cwd: at.repo, env, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });

/**
 * Loads the clone's records and code into the (empty) group, as /ob:hello does: the ontology, the code, the record
 * files (whose links reach the code's units and designs), then the code again (whose tests reach the requirements).
 */
export function seed(at, env) {
  for (const cmd of ["init", "sync", "load", "sync"]) context(at, env, cmd);
}

/** Where the clone keeps its records: the ob-records checkout once the records moved there, else the clone itself. */
export function recordsRoot(at, env) {
  try { return execFileSync(OB, ["records", "path"], { cwd: at.repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || at.repo; } catch { return at.repo; }
}

/**
 * Puts in the clone's records what a case's session had written by its end, which the case's moment predates: the
 * work record of the build the session ran, and the design docs it wrote, each at the commit the case names.
 */
export function baseline(at, env, c) {
  const root = recordsRoot(at, env);
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  if (c.work) put(`work-records/${c.work.id}.json`, JSON.stringify({ ...c.work, stage: "building", sessions: [c.session] }, null, 2));
  for (const [path, rev] of Object.entries(c.docs ?? {})) put(path, git(REPO, "show", `${rev}:${path}`));
}

/** Has Opus answer a grading prompt with a JSON object, with no tools, hooks or saved session. */
export function judge(prompt) {
  const r = spawnSync("claude", ["-p", "--model", "opus", "--output-format", "json", "--tools", "", "--disable-slash-commands", "--strict-mcp-config",
    "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--setting-sources", ""], { input: prompt, encoding: "utf8", maxBuffer: 64 << 20, timeout: 600_000 });
  const text = JSON.parse(r.stdout).result;
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

/** Most of what was said that one ingestion reads, below the 60,000 characters it keeps. */
const CHUNK_CHARS = 50_000;

/**
 * The line ranges of the owner's sessions in `dir` from before `before`, leaving out the session `skip`, in the order
 * they happened: what the session-end ingestion would have put in the graph by then. Each range holds at most
 * CHUNK_CHARS of what was said, so ingestion reads all of it.
 */
export function pastRanges(dir, before, skip) {
  const ranges = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== `${skip}.jsonl`)) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    let from = 0, chars = 0, last = "";
    const close = (to) => { if (chars) ranges.push({ transcript: join(dir, f), session: f.slice(0, -6), from, to, at: last }); from = to; chars = 0; };
    for (let i = 0; i < lines.length; i++) {
      let e; try { e = JSON.parse(lines[i]); } catch { continue; }
      if (!e.timestamp) continue;
      if (e.timestamp >= before) { close(i); from = lines.length; break; }
      const c = e.message?.content;
      const n = typeof c === "string" ? c.length : Array.isArray(c) ? c.reduce((a, b) => a + (b.text?.length ?? 0), 0) : 0;
      if (chars && chars + n > CHUNK_CHARS) close(i);
      chars += n; last = e.timestamp;
    }
    if (from < lines.length) close(lines.length);
  }
  return ranges.sort((a, b) => a.at.localeCompare(b.at));
}

const EDITS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

/**
 * Turns transcript lines [from, to) into the session log ob's hooks would have kept over them: what the owner said,
 * the agent's last words before each of the owner's messages, and the repository files it edited. Returns the log's
 * path and its line count, to hand to `ob context ingest`.
 */
/**
 * A path's place in the session's checkout or in a worktree beside it (`git worktree add ../<name>`), where ob's
 * sessions work, or "" for a path elsewhere.
 */
function inCheckout(cwd, path) {
  const rel = relative(dirname(cwd), path);
  if (rel.startsWith("..") || rel.startsWith("/")) return "";
  return rel.split("/").slice(1).join("/");
}

/**
 * The files of the commits the session made, found in this repository by their messages within the stretch's time:
 * what ob's session-end hook takes from the worktrees the session moved into.
 */
function committed(subjects, start, end) {
  if (!subjects.size || !start) return [];
  const pad = (t, m) => new Date(Date.parse(t) + m * 60_000).toISOString();
  return [...subjects].flatMap((s) => {
    const hashes = git(REPO, "log", "--all", "--no-merges", "-F", `--grep=${s}`, `--since=${pad(start, -10)}`, `--until=${pad(end, 10)}`, "--format=%H").split("\n").filter(Boolean);
    return hashes.length ? git(REPO, "show", "--name-only", "--format=", hashes[0]).split("\n").filter(Boolean) : [];
  });
}

export function sessionLogOf(transcript, from, to) {
  const out = [];
  const files = new Set();
  const subjects = new Set();
  let start, end;
  let reply = "";
  const flush = () => { if (reply.trim()) out.push({ agent: reply.trim() }); reply = ""; };
  for (const line of readFileSync(transcript, "utf8").split("\n").slice(from, to)) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const c = e.message?.content;
    if (e.type === "user" && !e.isMeta && !e.isCompactSummary) {
      const text = typeof c === "string" ? c : Array.isArray(c) && !c.some((b) => b.type === "tool_result") ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n") : "";
      if (text.trim()) { flush(); out.push({ owner: text.trim() }); }
    }
    if (e.type !== "assistant" || !Array.isArray(c)) continue;
    const text = c.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    if (text.trim()) reply = text;
    for (const b of c) {
      if (b.type !== "tool_use") continue;
      const path = EDITS.includes(b.name) ? String(b.input?.file_path ?? b.input?.notebook_path ?? "") : "";
      const rel = path && e.cwd ? inCheckout(e.cwd, path) : "";
      if (rel) files.add(rel);
      const message = b.name === "Bash" ? /\bgit\b[^\n]*?\bcommit\b[^\n]*?-q?m\s*["']([^"'\n]+)/.exec(String(b.input?.command ?? ""))?.[1] : "";
      if (message) subjects.add(message.trim());
    }
    if (e.timestamp) (start ??= e.timestamp, end = e.timestamp);
  }
  flush();
  for (const f of committed(subjects, start, end)) files.add(f);
  out.push({ files: [...files] });
  const log = join(mkdtempSync(join(tmpdir(), "ob-session-log-")), "log.jsonl");
  writeFileSync(log, out.map((x) => JSON.stringify(x)).join("\n") + "\n");
  return { log, lines: out.length };
}
