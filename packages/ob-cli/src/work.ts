/**
 * Work records: one JSON file per /ob:build in flight, under the per-repo state home. The record is how the build
 * agent tells the command center's supervisor what only the agent knows: the stage it is in, its reading of the
 * requirements, its designs, its completion criteria with their verification status, its tasks, its pull requests
 * and the hard blockers it waits on. The supervisor reads everything else (session status, titles, PR state) from
 * its own sources. Records live outside the plugin's data directory because they must survive an uninstall.
 *
 * The agent writes its record one moment of the build at a time, through the `work` MCP server (work-mcp.ts): each
 * function below acts on the build the calling session has in flight. Criteria, tasks and blockers get ids that are
 * never reused within a build, so a call naming a wrong id, or one from a list since replaced, is refused.
 *
 * A project that keeps its records on the `ob-records` branch (records.ts) keeps every machine's work records there,
 * in `work-records/`, each naming the machine that started it; each write is committed and pushed in the background.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { loadProfile, mainCheckout, ProfileError } from "./profile.js";
import { commitRecords, freshen, pushInBackground, recordsHome, withRecordsLock } from "./records.js";
import { syncTicket } from "./tracker/index.js";

export const STAGES = ["understanding", "setting_criteria", "designing", "planning_tasks", "building", "delivering", "delivered", "abandoned"] as const;
export type Stage = (typeof STAGES)[number];
/** The stages the build agent sets; only the owner abandons a build, through `ob work abandon`. */
export const AGENT_STAGES = STAGES.filter((s): s is Exclude<Stage, "abandoned"> => s !== "abandoned");
export const CRITERION_RESULTS = ["passed", "failed", "skipped_by_owner"] as const;
export const TASK_STATES = ["building", "verifying", "done"] as const;
/** What a record tracks: a build, or a /ob:hello setup, which the supervisor reports in the same thread form (GH-1153). */
export const KINDS = ["build", "setup"] as const;
export type CriterionResult = (typeof CRITERION_RESULTS)[number];
export type TaskState = (typeof TASK_STATES)[number];

export interface Design { title: string; url: string }
/** A build's own checkout: its path and the branch it is on. */
export interface Worktree { path: string; branch: string }
export interface Criterion { id: string; text: string; status: "pending" | CriterionResult }
export interface Task { id: string; title: string; state: "pending" | TaskState }
/** A question only the owner can answer, with the options to pick from, the recommended one first. */
export interface BlockerQuestion { text: string; options: string[] }
/**
 * `needs`: the actions the owner takes to clear it; `why`: what stays blocked without it, and what the build tried
 * (absent on a blocker an earlier ob wrote); `question`: the question it holds, when only the owner can answer one;
 * `by`: "supervisor" on the one blocker the command center's supervisor records when its nudges fail (GH-38).
 */
export interface Blocker { id: string; needs: string; why?: string; question?: BlockerQuestion; by?: "supervisor"; opened_at: string; cleared_at: string | null }
/** An item as a call returns it, so the agent never pairs ids with their text itself. */
export interface Item { id: string; text: string }

export interface WorkRecord {
  id: string;
  /** The machine that started the build: OB_MACHINE, else the host name. A record written before machines were named has none. */
  machine?: string;
  /** Claude Code session ids that wrote this record, oldest first, no repeats. */
  sessions: string[];
  ticket?: string;
  /** "setup" for a /ob:hello setup; a build's record has no kind. */
  kind?: "setup";
  stage: Stage;
  /** The agent's reading of the request, as it stated it. */
  requirements: string;
  designs: Design[];
  criteria: Criterion[];
  tasks: Task[];
  /** URLs of every pull request the build opened. */
  prs: string[];
  /** The worktree ob made for the build, from the trunk; a setup's record, and one an earlier ob wrote, has none. */
  worktree?: Worktree;
  blockers: Blocker[];
  /** How many criteria and tasks the build has numbered, so a replaced list's ids are never given out again. */
  issued: { criteria: number; tasks: number };
  updated_at: string;
}

/** The stages after which a build is no longer in flight. */
const ENDED: ReadonlySet<Stage> = new Set(["delivered", "abandoned"]);

/**
 * <state home>/<owner>__<repo>, from the git remote, else the repo directory's name. OB_PROFILE_ROOT
 * names the checkout whose state folder is read, as it names the profile's.
 */
export function repoStateDir(cwd = process.env.OB_PROFILE_ROOT || process.cwd()): string {
  const home = process.env.OB_STATE_HOME ?? join(homedir(), ".ouroboros");
  let id: string | undefined;
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    id = url.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/)?.slice(1, 3).join("__");
  } catch {
    // no remote
  }
  if (!id) {
    try { id = basename(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim()); } catch { id = basename(cwd); }
  }
  return join(home, id);
}

/** This machine's name, which every record it starts carries. */
export const thisMachine = (): string => process.env.OB_MACHINE || hostname();

/** The state folder of the checkout ob runs in, with its ob-records worktree added when the project has that branch. */
function workState(): string {
  recordsHome(process.env.OB_PROFILE_ROOT || process.cwd());
  return repoStateDir();
}
/** The records worktree in a state folder, when the project keeps its records on ob-records. */
const recordsIn = (state: string): string | null => (existsSync(join(state, "records", ".git")) ? join(state, "records") : null);
const workDir = (state: string) => { const home = recordsIn(state); return home ? join(home, "work-records") : join(state, "work"); };
const pathOf = (state: string, id: string) => join(workDir(state), `${id}.json`);
/** Writes the record whole, through a temporary file renamed over it, so a reader never sees half a record. */
const writeFile = (state: string, rec: WorkRecord) => {
  mkdirSync(workDir(state), { recursive: true });
  const tmp = `${pathOf(state, rec.id)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
  renameSync(tmp, pathOf(state, rec.id));
};
/** Writes the record; on ob-records, commits it and pushes it in the background. */
const write = (state: string, rec: WorkRecord) => {
  const home = recordsIn(state);
  if (!home) return writeFile(state, rec);
  const path = relative(home, pathOf(state, rec.id));
  if (withRecordsLock(home, () => { writeFile(state, rec); return commitRecords(home, `ob work ${rec.id}: ${rec.stage}`, [path]); })) pushInBackground(home);
};

/** On ob-records, fetches what other machines pushed before a read. */
function sync(state: string, now = false): void {
  const home = recordsIn(state);
  if (home) freshen(home, now);
}
/** Why the ticket syncs since the last call failed; each failure is also kept out of the record's write. */
const syncFailures: string[] = [];
export const takeSyncFailures = (): string[] => syncFailures.splice(0);

/** Writes the record, then brings its ticket in line with it (tracker/index.ts). */
const save = (state: string, before: WorkRecord | undefined, rec: WorkRecord) => {
  write(state, rec);
  const failed = syncTicket(before, rec);
  if (failed) syncFailures.push(failed);
};
/** Appends a Claude Code session id unless it is unset or already listed. */
const withSession = (list: string[], id: string | undefined): string[] => (id && !list.includes(id) ? [...list, id] : list);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const isQuestion = (v: unknown): boolean => isObj(v) && isText(v.text) && Array.isArray(v.options) && v.options.length > 0 && v.options.every(isText);
const listOf = (v: unknown, item: (x: Record<string, unknown>) => boolean): boolean => Array.isArray(v) && v.every((x) => isObj(x) && item(x));
/** A pull request's URL, as GitHub prints it. */
const PR_URL = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/;

/** Whether a parsed file holds a whole record in this shape, as `ob work` writes it. */
function isRecord(v: unknown): v is WorkRecord {
  return isObj(v) && isText(v.id) && (v.machine === undefined || isText(v.machine)) && isText(v.updated_at) && typeof v.requirements === "string" && isTexts(v.sessions) && isTexts(v.prs)
    && (!("ticket" in v) || isText(v.ticket)) && (v.worktree === undefined || (isObj(v.worktree) && isText(v.worktree.path) && isText(v.worktree.branch))) && (v.kind === undefined || v.kind === "setup") && oneOf(STAGES, v.stage)
    && isObj(v.issued) && typeof v.issued.criteria === "number" && typeof v.issued.tasks === "number"
    && listOf(v.designs, (d) => isText(d.title) && isText(d.url))
    && listOf(v.criteria, (c) => isText(c.id) && isText(c.text) && typeof c.status === "string")
    && listOf(v.tasks, (t) => isText(t.id) && isText(t.title) && typeof t.state === "string")
    && listOf(v.blockers, (b) => isText(b.id) && isText(b.needs) && (b.why === undefined || isText(b.why)) && (b.question === undefined || isQuestion(b.question)) && (b.by === undefined || b.by === "supervisor") && isText(b.opened_at) && (b.cleared_at === null || isText(b.cleared_at)));
}

/** A record in this shape, or undefined for a file an earlier ob wrote, or one cut short, which no reader can use. */
function readRecord(p: string): WorkRecord | undefined {
  try {
    const rec: unknown = JSON.parse(readFileSync(p, "utf8"));
    return isRecord(rec) ? rec : undefined;
  } catch { return undefined; }
}

export function getWork(id: string, state = workState()): WorkRecord {
  sync(state);
  const rec = existsSync(pathOf(state, id)) ? readRecord(pathOf(state, id)) : undefined;
  if (!rec) throw new ProfileError(`no work record ${id} in ${workDir(state)}`);
  return rec;
}

/** This machine's builds in flight, or every record with `all`, the most recently updated first; `machine` names another machine, or "all". */
export function listWork(state = workState(), all = false, machine = thisMachine()): WorkRecord[] {
  sync(state);
  if (!existsSync(workDir(state))) return [];
  return readdirSync(workDir(state)).filter((f) => f.endsWith(".json"))
    .flatMap((f) => readRecord(join(workDir(state), f)) ?? [])
    .filter((r) => (all || !ENDED.has(r.stage)) && (machine === "all" || (r.machine ?? thisMachine()) === machine))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** The build in flight whose sessions hold this Claude Code session id, or undefined. */
export function workForSession(session: string | undefined, state = workState()): WorkRecord | undefined {
  if (!session) return undefined;
  return listWork(state).find((r) => r.sessions.includes(session));
}

/**
 * Starts a build's record at the understanding stage, or returns the build this session already has in flight,
 * so a resumed session picks up where it left off.
 */
export function startWork(ticket: string | undefined, state = workState(), now = new Date(), session = process.env.CLAUDE_CODE_SESSION_ID, kindGiven: unknown = "build"): WorkRecord {
  const kind = needOneOf(KINDS, kindGiven, "kind");
  const held = workForSession(session, state);
  if (held) return held;
  // Another machine may have just started a build with the same id.
  sync(state, true);
  const base = `${now.toISOString().slice(0, 10)}-${kind}${ticket ? `-${ticket.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}` : ""}`;
  let id = base;
  for (let n = 2; existsSync(pathOf(state, id)); n++) id = `${base}-${n}`;
  const rec: WorkRecord = {
    id, machine: thisMachine(), sessions: withSession([], session), ...(ticket ? { ticket } : {}), ...(kind === "setup" ? { kind } : {}), stage: "understanding", requirements: "",
    designs: [], criteria: [], tasks: [], prs: [], blockers: [], issued: { criteria: 0, tasks: 0 }, updated_at: now.toISOString(),
  };
  save(state, undefined, rec);
  return rec;
}

/** Where a moment's change is made: the build, the clock and the session that calls. */
export interface Moment { state?: string; now?: Date; session?: string | undefined }

/** Applies one moment's change to the calling session's build in flight, stamps it and writes it. */
function onBuild<T>(m: Moment, change: (rec: WorkRecord, stamp: string) => T): T {
  const state = m.state ?? workState();
  const session = "session" in m ? m.session : process.env.CLAUDE_CODE_SESSION_ID;
  const rec = workForSession(session, state);
  if (!rec) {
    const ended = session ? listWork(state, true).find((r) => r.sessions.includes(session)) : undefined;
    throw new ProfileError(ended
      ? `this session's build ${ended.id} is ${ended.stage}, so it records nothing more`
      : "this session has no build in flight: call work_start first");
  }
  const stamp = (m.now ?? new Date()).toISOString();
  const before = structuredClone(rec);
  const out = change(rec, stamp);
  rec.updated_at = stamp;
  save(state, before, rec);
  return out;
}

/**
 * Makes the calling session's build its worktree, beside the main checkout, on a new branch `ob/<record id>` cut
 * from origin/<source_control.trunk>, and records both; returns the recorded pair when the worktree is there.
 */
export function openWorktree(m: Moment & { cwd?: string } = {}): Worktree {
  const cwd = m.cwd ?? (process.env.OB_PROFILE_ROOT || process.cwd());
  return onBuild(m, (rec) => {
    if (rec.worktree && existsSync(rec.worktree.path)) return rec.worktree;
    const main = mainCheckout(cwd);
    if (!main) throw new ProfileError(`${cwd} is not in a git repository`);
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const trunk = loadProfile({ dir: join(top, ".ouroboros") }).values["source_control.trunk"];
    if (!isText(trunk)) throw new ProfileError("the profile names no source_control.trunk, the branch every build starts from: set it with ob profile set source_control.trunk <branch>");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: main, stdio: ["ignore", "pipe", "pipe"] });
    try { git("fetch", "-q", "origin", trunk); } catch { throw new ProfileError(`origin has no branch ${trunk}, the profile's source_control.trunk, or this repository has no remote origin`); }
    const wt = { path: join(dirname(main), `${basename(main)}-${rec.id}`), branch: `ob/${rec.id}` };
    git("worktree", "add", "-q", "--no-track", "-b", wt.branch, wt.path, `origin/${trunk}`);
    rec.worktree = wt;
    return wt;
  });
}

/** The one item with this id, or a refusal that lists the ids the build has now. */
function find<T extends { id: string }>(list: T[], id: unknown, what: [string, string], text: (x: T) => string): T {
  const hit = list.find((x) => x.id === id);
  if (hit) return hit;
  const known = list.length ? list.map((x) => `${x.id} (${text(x)})`).join(", ") : "none yet";
  throw new ProfileError(`no ${what[0]} ${String(id)} in this build; its ${what[1]} are: ${known}`);
}

const needText = (v: unknown, what: string): string => {
  if (!isText(v)) throw new ProfileError(`${what} must be non-empty text`);
  return v.trim();
};
const needTexts = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || v.length === 0 || !v.every(isText)) throw new ProfileError(`${what} must be a list of one or more non-empty texts`);
  return v.map((x) => x.trim());
};
const needQuestion = (v: unknown): BlockerQuestion => {
  if (!isObj(v)) throw new ProfileError("question must be an object with text and options");
  return { text: needText(v.text, "question text"), options: needTexts(v.options, "question options") };
};
const needOneOf = <T extends string>(list: readonly T[], v: unknown, what: string): T => {
  if (!oneOf(list, v)) throw new ProfileError(`${what} must be one of ${list.join(", ")}`);
  return v;
};

export function setStage(stage: unknown, m: Moment = {}): Stage {
  const s = needOneOf(AGENT_STAGES, stage, "stage");
  return onBuild(m, (rec) => (rec.stage = s));
}

export function setRequirements(text: unknown, m: Moment = {}): string {
  const t = needText(text, "requirements");
  return onBuild(m, (rec) => (rec.requirements = t));
}

/** Replaces the build's criteria, each pending, with ids no earlier criterion had. */
export function setCriteria(texts: unknown, m: Moment = {}): Item[] {
  const list = needTexts(texts, "criteria");
  return onBuild(m, (rec) => {
    rec.criteria = list.map((text) => ({ id: `C${++rec.issued.criteria}`, text, status: "pending" }));
    return rec.criteria.map(({ id, text }) => ({ id, text }));
  });
}

export function verifyCriterion(id: unknown, result: unknown, m: Moment = {}): Item & { status: CriterionResult } {
  const r = needOneOf(CRITERION_RESULTS, result, "result");
  return onBuild(m, (rec) => {
    const c = find(rec.criteria, id, ["criterion", "criteria"], (x) => x.text);
    c.status = r;
    return { id: c.id, text: c.text, status: r };
  });
}

export function addDesign(title: unknown, url: unknown, m: Moment = {}): Design {
  const d = { title: needText(title, "title"), url: needText(url, "url") };
  if (!/^https?:\/\//.test(d.url)) throw new ProfileError("url must be the design file's URL, such as https://github.com/<owner>/<repo>/blob/<branch>/<path>");
  return onBuild(m, (rec) => {
    rec.designs = [...rec.designs.filter((x) => x.url !== d.url), d];
    return d;
  });
}

/** Replaces the build's tasks, each pending, with ids no earlier task had. */
export function setTasks(titles: unknown, m: Moment = {}): Item[] {
  const list = needTexts(titles, "tasks");
  return onBuild(m, (rec) => {
    rec.tasks = list.map((title) => ({ id: `T${++rec.issued.tasks}`, title, state: "pending" }));
    return rec.tasks.map(({ id, title }) => ({ id, text: title }));
  });
}

export function setTaskState(id: unknown, state: unknown, m: Moment = {}): Item & { state: TaskState } {
  const s = needOneOf(TASK_STATES, state, "state");
  return onBuild(m, (rec) => {
    const t = find(rec.tasks, id, ["task", "tasks"], (x) => x.title);
    t.state = s;
    return { id: t.id, text: t.title, state: s };
  });
}

export function addPr(url: unknown, m: Moment = {}): string {
  const u = needText(url, "url");
  if (!PR_URL.test(u)) throw new ProfileError("url must be a pull request's URL, such as https://github.com/<owner>/<repo>/pull/<n>");
  return onBuild(m, (rec) => {
    if (!rec.prs.includes(u)) rec.prs.push(u);
    return u;
  });
}

/**
 * Opens a blocker, with the actions that clear it and why it is worth clearing, or returns the open one
 * that already needs the same actions.
 */
export function block(needs: unknown, m: Moment = {}, why?: unknown, question?: unknown): Item {
  const n = needText(needs, "actions");
  const w = why === undefined ? undefined : needText(why, "why");
  const q = question === undefined ? undefined : needQuestion(question);
  return onBuild(m, (rec, stamp) => {
    const open = rec.blockers.find((b) => b.cleared_at === null && b.needs === n);
    const b: Blocker = open ?? { id: `B${rec.blockers.length + 1}`, needs: n, ...(w === undefined ? {} : { why: w }), ...(q === undefined ? {} : { question: q }), opened_at: stamp, cleared_at: null };
    if (!open) rec.blockers.push(b);
    return { id: b.id, text: b.needs };
  });
}

export function unblock(id: unknown, m: Moment = {}): Item {
  return onBuild(m, (rec, stamp) => {
    const b = find(rec.blockers.filter((x) => x.cleared_at === null), id, ["open blocker", "open blockers"], (x) => x.needs);
    b.cleared_at = stamp;
    return { id: b.id, text: b.needs };
  });
}

const MANUAL_DIVE = {
  needs: 'Press Resume, or Dive in and send "continue", to get the session going; Abandon drops the build.',
  why: "The session stopped with its work unfinished and didn't move after the supervisor's nudges.",
};

/**
 * The supervisor records that its nudges didn't get the build's session going (GH-38): one open blocker of its own,
 * or the one already open. The build's own blockers stay as they are.
 */
export function supervisorBlock(id: string, state = workState(), now = new Date()): Blocker {
  const rec = getWork(id, state);
  const open = rec.blockers.find((b) => b.by === "supervisor" && b.cleared_at === null);
  if (open) return open;
  const before = structuredClone(rec);
  const b: Blocker = { id: `B${rec.blockers.length + 1}`, ...MANUAL_DIVE, by: "supervisor", opened_at: now.toISOString(), cleared_at: null };
  rec.blockers.push(b);
  rec.updated_at = now.toISOString();
  save(state, before, rec);
  return b;
}

/** Clears the supervisor's open blocker once the session works again; undefined when none is open. */
export function supervisorUnblock(id: string, state = workState(), now = new Date()): Blocker | undefined {
  const rec = getWork(id, state);
  const b = rec.blockers.find((x) => x.by === "supervisor" && x.cleared_at === null);
  if (!b) return undefined;
  const before = structuredClone(rec);
  b.cleared_at = now.toISOString();
  rec.updated_at = b.cleared_at;
  save(state, before, rec);
  return b;
}

/** The owner drops a build: it leaves the builds in flight, and the supervisor stops watching it. */
export function abandonWork(id: string, state = workState(), now = new Date()): WorkRecord {
  const rec = getWork(id, state);
  if (ENDED.has(rec.stage)) throw new ProfileError(`build ${id} is already ${rec.stage}`);
  const before = structuredClone(rec);
  rec.stage = "abandoned";
  rec.updated_at = now.toISOString();
  save(state, before, rec);
  return rec;
}

export function renderWorkList(records: WorkRecord[]): string {
  if (!records.length) return "no work in flight";
  return records.map((r) => {
    const open = r.blockers.filter((b) => !b.cleared_at).length;
    const done = r.tasks.filter((t) => t.state === "done").length;
    const passed = r.criteria.filter((c) => c.status === "passed").length;
    return `${r.id}  ${r.stage}${r.ticket ? `  ticket: ${r.ticket}` : ""}` +
      `\n    tasks ${done}/${r.tasks.length} done, criteria ${passed}/${r.criteria.length} passed, ${r.prs.length} PRs${open ? `, ${open} blocker${open > 1 ? "s" : ""} open` : ""}`;
  }).join("\n");
}
