/* oxlint-disable no-restricted-imports */
/* Exception: supervisor.db sits in the relay's state folder and is written on the supervisor's timer, outside any Effect fiber. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sessionFactsSchema, type Snapshot, workFactsSchema } from "./Snapshot.ts";

/** Why the supervisor checks with a session (supervisor design, "Movement checks"). */
export type CheckReason =
  | "no_movement"
  | "stale_record"
  | "stopped"
  | "background_stuck"
  | "background_open"
  | "no_record"
  | "owner_question"
  | "owner_decision";

/** A check: `sent_at` null while it waits to go out, `answered_at` null until its answer is read. */
export type CheckRow = {
  id: number;
  session_id: string;
  work_id: string | null;
  reason: CheckReason;
  text: string;
  due_at: number;
  sent_at: number | null;
  outcome: string | null;
  answer: string | null;
  answered_at: number | null;
  thread: string | null;
};

/**
 * `root`: a build's root, the top-level message its thread replies under; `action`: a message the
 * owner can act on; `blocker`: the one message about a recorded blocker, its cause when it opened,
 * open until it clears; `milestone`: a milestone an earlier release batched; `check`: a nudge the runner
 * couldn't deliver; `signin`: the message that Claude Code is signed out on this machine, open
 * until it works again. Milestones are kept in their own table (`addMilestone`). An
 * earlier release's `needs_you`, `moved` and `overview` rows are read but closed at start.
 */
export type SentKind =
  | "root"
  | "action"
  | "blocker"
  | "milestone"
  | "summary"
  | "answer"
  | "check"
  | "notice"
  | "signin";

/** A milestone kept for the morning summary, its `cause` `m<n>[:<url>]`. */
export type MilestoneRow = { id: number; work_key: string; cause: string; at: number };

/** Something a build did that the owner reads only in its Activity dialog (quiet-slack design). */
export type ActivityRow = {
  work_key: string;
  at: number;
  kind: string;
  text: string;
  link: string | null;
};

/**
 * A message the supervisor sent the owner; `open` is 1 while its cause stands. A blocker kept only
 * for the morning summary has no chat message: its `channel` and `ts` are empty.
 */
export type SentRow = {
  id: number;
  work_key: string;
  kind: string;
  channel: string;
  ts: string;
  thread_ts: string | null;
  cause: string | null;
  sent_at: number;
  open: number;
  /** What it said, so a reply in its thread can be read with it; null for a row written before. */
  text: string | null;
};

/** What waits in the outbox; an earlier release's kinds are deleted at start (`retireEarlierRows`). */
export type OutboxKind =
  | "root"
  | "action"
  | "summary_sdlc"
  | "check_failed"
  | "written_sdlc"
  | "signin_session";

/** A message waiting to go out. */
export type OutboxRow = { id: number; kind: OutboxKind; json: string; due_at: number };

const toSent = (row: Record<string, unknown>): SentRow => ({
  id: Number(row["id"]),
  work_key: String(row["work_key"]),
  kind: String(row["kind"]),
  channel: String(row["channel"]),
  ts: String(row["ts"]),
  thread_ts: strOrNull(row["thread_ts"]),
  cause: strOrNull(row["cause"]),
  sent_at: Number(row["sent_at"]),
  open: Number(row["open"]),
  text: strOrNull(row["text"]),
});

/** An update a supervisor agent's thread waits for: the build `work_key` reaching `point` (GH-1099). */
export type WatchRow = { id: number; root: string; work_key: string; point: string };

/** The owner's answer to one blocker: `sent` while it goes to the session, `delivered` once the session has it. */
export type AnswerState = "sent" | "delivered";
export type BlockerAnswer = {
  work_key: string;
  opened_at: string;
  words: string;
  state: AnswerState;
  at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshot (key TEXT PRIMARY KEY, json TEXT NOT NULL, moved_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, work_id TEXT, reason TEXT NOT NULL,
  text TEXT NOT NULL, due_at INTEGER NOT NULL, sent_at INTEGER, outcome TEXT, answer TEXT, answered_at INTEGER, thread TEXT);
CREATE TABLE IF NOT EXISTS sent (id INTEGER PRIMARY KEY, work_key TEXT NOT NULL, kind TEXT NOT NULL,
  channel TEXT NOT NULL, ts TEXT NOT NULL, thread_ts TEXT, cause TEXT, sent_at INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS handled (ts TEXT PRIMARY KEY, thread_ts TEXT, handled_at INTEGER NOT NULL, sent_at INTEGER);
CREATE TABLE IF NOT EXISTS assistant_threads (thread_ts TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, due_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sync_points (session_id TEXT PRIMARY KEY, last_uuid TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS milestones (id INTEGER PRIMARY KEY, work_key TEXT NOT NULL, cause TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, work_key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, link TEXT);
CREATE TABLE IF NOT EXISTS agent_threads (root TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS watches (id INTEGER PRIMARY KEY, root TEXT NOT NULL, work_key TEXT NOT NULL, point TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS blocker_answers (work_key TEXT NOT NULL, opened_at TEXT NOT NULL, words TEXT NOT NULL,
  state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (work_key, opened_at));
`;

/** The snapshot table's row holding the snapshot's own time and ob's failures. */
const META_KEY = "meta";
const metaSchema = z.object({ at: z.number(), obErrors: z.record(z.string(), z.string()) });

const REASONS: readonly CheckReason[] = [
  "no_movement",
  "stale_record",
  "stopped",
  "background_stuck",
  "background_open",
  "no_record",
  "owner_question",
  "owner_decision",
];
const reasonOf = (v: unknown): CheckReason | undefined => REASONS.find((r) => r === v);

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : null;

/** A stored check, or none for a row whose reason this release doesn't know, as a later one's. */
const toCheck = (row: Record<string, unknown>): CheckRow[] => {
  const reason = reasonOf(row["reason"]);
  if (reason === undefined) return [];
  return [
    {
      id: Number(row["id"]),
      session_id: String(row["session_id"]),
      work_id: strOrNull(row["work_id"]),
      reason,
      text: String(row["text"]),
      due_at: Number(row["due_at"]),
      sent_at: numOrNull(row["sent_at"]),
      outcome: strOrNull(row["outcome"]),
      answer: strOrNull(row["answer"]),
      answered_at: numOrNull(row["answered_at"]),
      thread: strOrNull(row["thread"]),
    },
  ];
};

/**
 * `<state dir>/supervisor.db` (supervisor design, "What the supervisor keeps"): the last snapshot,
 * the checks and the messages the supervisor sent. It holds nothing the work records or the
 * tracker hold.
 */
export class SupervisorDb {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(file: string): SupervisorDb {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SCHEMA);
    // `sent.text` came with the owner's questions; a database from before gets the column.
    const columns = db.prepare("PRAGMA table_info(sent)").all();
    if (!columns.some((c) => c["name"] === "text"))
      db.exec("ALTER TABLE sent ADD COLUMN text TEXT");
    // `handled.sent_at` came with Discord, whose message ids aren't times. A database from before holds only Slack's
    // ids, which are times in seconds, so the column is filled from them.
    if (
      !db
        .prepare("PRAGMA table_info(handled)")
        .all()
        .some((c) => c["name"] === "sent_at")
    )
      db.exec(
        "ALTER TABLE handled ADD COLUMN sent_at INTEGER; UPDATE handled SET sent_at = CAST(CAST(ts AS REAL) * 1000 AS INTEGER)",
      );
    retireEarlierRows(db);
    // An earlier release left a root on its ticket's first build while its card showed a later one.
    db.exec(
      `UPDATE sent SET work_key = json_extract(text, '$.workKey')
         WHERE kind = 'root' AND CASE WHEN json_valid(text) THEN json_extract(text, '$.workKey') END != work_key`,
    );
    return new SupervisorDb(db);
  }

  /** The last transcript entry of a session the project manager synced (GH-1017); null before its first sync. */
  syncPoint(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT last_uuid FROM sync_points WHERE session_id = ?")
      .get(sessionId);
    return row === undefined ? null : String(row["last_uuid"]);
  }

  setSyncPoint(sessionId: string, uuid: string): void {
    this.db
      .prepare(
        "INSERT INTO sync_points (session_id, last_uuid) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET last_uuid = excluded.last_uuid",
      )
      .run(sessionId, uuid);
  }

  /** The last snapshot stored, or null before the first; a row it can't read is left out. */
  loadSnapshot(): Snapshot | null {
    const rows = this.db.prepare("SELECT key, json FROM snapshot").all();
    if (rows.length === 0) return null;
    const snapshot: Snapshot = { at: 0, sessions: {}, work: {}, obErrors: {} };
    for (const row of rows) {
      const key = String(row["key"]);
      let value: unknown;
      try {
        value = JSON.parse(String(row["json"]));
      } catch {
        continue;
      }
      if (key === META_KEY) {
        const meta = metaSchema.safeParse(value);
        if (meta.success) {
          snapshot.at = meta.data.at;
          snapshot.obErrors = meta.data.obErrors;
        }
      } else if (key.startsWith("session:")) {
        const s = sessionFactsSchema.safeParse(value);
        if (s.success) snapshot.sessions[s.data.id] = s.data;
      } else if (key.startsWith("work:")) {
        const w = workFactsSchema.safeParse(value);
        if (w.success) snapshot.work[w.data.id] = w.data;
      }
    }
    return snapshot;
  }

  /** Replaces the stored snapshot; `movedAt` gives each piece of work's last movement. */
  saveSnapshot(snapshot: Snapshot, movedAt: (key: string) => number): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM snapshot");
      const insert = this.db.prepare("INSERT INTO snapshot (key, json, moved_at) VALUES (?, ?, ?)");
      insert.run(
        META_KEY,
        JSON.stringify({ at: snapshot.at, obErrors: snapshot.obErrors }),
        snapshot.at,
      );
      for (const [id, s] of Object.entries(snapshot.sessions)) {
        const key = `session:${id}`;
        insert.run(key, JSON.stringify(s), movedAt(key));
      }
      for (const [id, w] of Object.entries(snapshot.work)) {
        const key = `work:${id}`;
        insert.run(key, JSON.stringify(w), movedAt(key));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  addCheck(c: {
    sessionId: string;
    workId: string | null;
    reason: CheckReason;
    text: string;
    dueAt: number;
    /** For an owner's question, the direct-message thread its answer goes to. */
    thread?: string;
  }): number {
    const result = this.db
      .prepare(
        "INSERT INTO checks (session_id, work_id, reason, text, due_at, thread) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(c.sessionId, c.workId, c.reason, c.text, c.dueAt, c.thread ?? null);
    return Number(result.lastInsertRowid);
  }

  markSent(id: number, at: number, outcome = "delivered"): void {
    this.db.prepare("UPDATE checks SET sent_at = ?, outcome = ? WHERE id = ?").run(at, outcome, id);
  }

  answer(id: number, text: string, at: number): void {
    this.db.prepare("UPDATE checks SET answer = ?, answered_at = ? WHERE id = ?").run(text, at, id);
  }

  /** Forgets a check that never went out, so its event can be raised again. */
  removeCheck(id: number): void {
    this.db.prepare("DELETE FROM checks WHERE id = ?").run(id);
  }

  check(id: number): CheckRow | null {
    const row = this.db.prepare("SELECT * FROM checks WHERE id = ?").get(id);
    return row === undefined ? null : (toCheck(row)[0] ?? null);
  }

  /** The checks on a piece of work (`work:<id>`) or a session no record lists (`session:<id>`), oldest first. */
  checksForKey(key: string): CheckRow[] {
    const [column, id] = key.startsWith("work:")
      ? ["work_id", key.slice("work:".length)]
      : ["session_id", key.slice("session:".length)];
    return this.db
      .prepare(`SELECT * FROM checks WHERE ${column} = ? ORDER BY id`)
      .all(id)
      .flatMap(toCheck);
  }

  /** The session's checks, oldest first. */
  checksOf(sessionId: string): CheckRow[] {
    return this.db
      .prepare("SELECT * FROM checks WHERE session_id = ? ORDER BY id")
      .all(sessionId)
      .flatMap(toCheck);
  }

  /** Every check, oldest first. */
  allChecks(): CheckRow[] {
    return this.db.prepare("SELECT * FROM checks ORDER BY id").all().flatMap(toCheck);
  }

  /** Checks the runner delivered that have no answer yet, oldest first; an undelivered one waits for none. */
  unansweredChecks(): CheckRow[] {
    return this.db
      .prepare(
        "SELECT * FROM checks WHERE sent_at IS NOT NULL AND answered_at IS NULL AND (outcome IS NULL OR outcome = 'delivered') ORDER BY id",
      )
      .all()
      .flatMap(toCheck);
  }

  addSent(s: {
    workKey: string;
    kind: SentKind;
    channel: string;
    ts: string;
    threadTs?: string;
    cause?: string;
    sentAt: number;
    text?: string;
  }): number {
    const result = this.db
      .prepare(
        "INSERT INTO sent (work_key, kind, channel, ts, thread_ts, cause, sent_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        s.workKey,
        s.kind,
        s.channel,
        s.ts,
        s.threadTs ?? null,
        s.cause ?? null,
        s.sentAt,
        s.text ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  /** The supervisor's latest message in the thread whose root is `root`, or null when it wrote none there. */
  latestInThread(root: string): SentRow | null {
    const row = this.db
      .prepare("SELECT * FROM sent WHERE ts = ? OR thread_ts = ? ORDER BY id DESC LIMIT 1")
      .get(root, root);
    return row === undefined ? null : toSent(row);
  }

  /** Keeps a milestone for the morning summary; no chat message carries it. */
  addMilestone(workKey: string, cause: string, at: number): void {
    this.db
      .prepare("INSERT INTO milestones (work_key, cause, at) VALUES (?, ?, ?)")
      .run(workKey, cause, at);
  }

  /** The milestones kept from `since` on, oldest first. */
  milestonesSince(since: number): MilestoneRow[] {
    return this.db
      .prepare("SELECT * FROM milestones WHERE at >= ? ORDER BY at, id")
      .all(since)
      .map((r) => ({
        id: Number(r["id"]),
        work_key: String(r["work_key"]),
        cause: String(r["cause"]),
        at: Number(r["at"]),
      }));
  }

  /** Keeps something the build did for its Activity dialog; no chat message carries it. */
  addActivity(a: ActivityRow): void {
    this.db
      .prepare("INSERT INTO activity (work_key, at, kind, text, link) VALUES (?, ?, ?, ?, ?)")
      .run(a.work_key, a.at, a.kind, a.text, a.link);
  }

  /** What the build did, newest first. */
  activityOf(workKey: string): ActivityRow[] {
    return this.db
      .prepare("SELECT * FROM activity WHERE work_key = ? ORDER BY at DESC, id DESC")
      .all(workKey)
      .map((r) => ({
        work_key: String(r["work_key"]),
        at: Number(r["at"]),
        kind: String(r["kind"]),
        text: String(r["text"]),
        link: strOrNull(r["link"]),
      }));
  }

  /** The newest milestone kept for the work, or null before its first. */
  latestMilestone(workKey: string): MilestoneRow | null {
    const r = this.db
      .prepare("SELECT * FROM milestones WHERE work_key = ? ORDER BY at DESC, id DESC LIMIT 1")
      .get(workKey);
    return r === undefined
      ? null
      : {
          id: Number(r["id"]),
          work_key: String(r["work_key"]),
          cause: String(r["cause"]),
          at: Number(r["at"]),
        };
  }

  /** Every build's root, oldest first. */
  roots(): SentRow[] {
    return this.db.prepare("SELECT * FROM sent WHERE kind = 'root' ORDER BY id").all().map(toSent);
  }

  /** Replaces what a sent message says, as after an edit in place. */
  setSentText(id: number, text: string): void {
    this.db.prepare("UPDATE sent SET text = ? WHERE id = ?").run(text, id);
  }

  /** Replaces the card a root shows; the root is then that of the card's build, `workKey`. */
  setRootCard(id: number, workKey: string, text: string): void {
    this.db.prepare("UPDATE sent SET work_key = ?, text = ? WHERE id = ?").run(workKey, text, id);
  }

  /** Forgets a root the chat says is gone, so the build's next message posts a new one. */
  forgetRoot(ts: string): void {
    this.db.prepare("DELETE FROM sent WHERE kind = 'root' AND ts = ?").run(ts);
  }

  /** Forgets a sent message, deleted or gone in the chat. */
  forgetSent(id: number): void {
    this.db.prepare("DELETE FROM sent WHERE id = ?").run(id);
  }

  /** The `ts` of the build's root, its latest when it took over its ticket's earlier one, or null when none was posted. */
  rootOf(workKey: string): string | null {
    const row = this.db
      .prepare("SELECT ts FROM sent WHERE work_key = ? AND kind = 'root' ORDER BY id DESC LIMIT 1")
      .get(workKey);
    return row === undefined ? null : String(row["ts"]);
  }

  /** Whether a message of `kind` the supervisor sent about the work is still open. */
  hasOpenSent(workKey: string, kind: SentKind): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM sent WHERE work_key = ? AND kind = ? AND open = 1 LIMIT 1")
        .get(workKey, kind) !== undefined
    );
  }

  /** Whether a message the supervisor sent about the work for this cause is still open. */
  hasOpenCause(workKey: string, cause: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM sent WHERE work_key = ? AND cause = ? AND open = 1 LIMIT 1")
        .get(workKey, cause) !== undefined
    );
  }

  /** Closes the open messages about the work for this cause. */
  closeCause(workKey: string, cause: string): void {
    this.db
      .prepare("UPDATE sent SET open = 0 WHERE work_key = ? AND cause = ?")
      .run(workKey, cause);
  }

  /** The messages of `kind` sent from `since` on, oldest first. */
  sentSince(kind: SentKind, since: number): SentRow[] {
    return this.db
      .prepare("SELECT * FROM sent WHERE kind = ? AND sent_at >= ? ORDER BY sent_at, id")
      .all(kind, since)
      .map(toSent);
  }

  /** Every message sent, oldest first. */
  sentRows(): SentRow[] {
    return this.db.prepare("SELECT * FROM sent ORDER BY id").all().map(toSent);
  }

  /** The open messages of `kind`, oldest first. */
  openSent(kind: SentKind): SentRow[] {
    return this.db
      .prepare("SELECT * FROM sent WHERE kind = ? AND open = 1 ORDER BY id")
      .all(kind)
      .map(toSent);
  }

  closeSent(id: number): void {
    this.db.prepare("UPDATE sent SET open = 0 WHERE id = ?").run(id);
  }

  addOutbox(kind: OutboxKind, json: string, dueAt: number): number {
    const result = this.db
      .prepare("INSERT INTO outbox (kind, json, due_at) VALUES (?, ?, ?)")
      .run(kind, json, dueAt);
    return Number(result.lastInsertRowid);
  }

  /** The messages of `kind` waiting to go out, oldest first. */
  outbox(kind: OutboxKind): OutboxRow[] {
    return this.db
      .prepare("SELECT * FROM outbox WHERE kind = ? ORDER BY id")
      .all(kind)
      .map((row) => ({
        id: Number(row["id"]),
        kind,
        json: String(row["json"]),
        due_at: Number(row["due_at"]),
      }));
  }

  /** Moves the messages' due time, so they wait for a later attempt. */
  deferOutbox(ids: readonly number[], dueAt: number): void {
    const defer = this.db.prepare("UPDATE outbox SET due_at = ? WHERE id = ?");
    for (const id of ids) defer.run(dueAt, id);
  }

  removeOutbox(ids: readonly number[]): void {
    const remove = this.db.prepare("DELETE FROM outbox WHERE id = ?");
    for (const id of ids) remove.run(id);
  }

  /** Records an owner's direct message, sent at `sentAt`, as taken at `at`; false when it already was. */
  markHandled(ts: string, threadTs: string | null, at: number, sentAt: number): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO handled (ts, thread_ts, handled_at, sent_at) VALUES (?, ?, ?, ?)",
      )
      .run(ts, threadTs, at, sentAt);
    return Number(result.changes) > 0;
  }

  /** When the newest direct message taken was sent, or null before the first; a row from before `sent_at` counts its handling time. */
  newestHandled(): number | null {
    const row = this.db.prepare("SELECT MAX(sent_at) AS at FROM handled").get();
    return row === undefined || row["at"] === null ? null : Number(row["at"]);
  }

  /**
   * The thread roots in the direct messages from `since` on, for the catch-up: the supervisor's own messages and the
   * threads of the direct messages it took.
   */
  recentRoots(since: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(thread_ts, ts) AS root FROM sent WHERE sent_at >= ? AND ts != ''
         UNION SELECT COALESCE(thread_ts, ts) AS root FROM handled WHERE handled_at >= ?`,
      )
      .all(since, since);
    return rows.map((r) => String(r["root"]));
  }

  /** The supervisor agent session answering the thread under `root` (GH-1099), or null. */
  agentSessionOf(root: string): string | null {
    const row = this.db.prepare("SELECT session_id FROM agent_threads WHERE root = ?").get(root);
    return row === undefined ? null : String(row["session_id"]);
  }

  /** The root of the thread a supervisor agent session answers, or null. */
  agentRootOf(sessionId: string): string | null {
    const row = this.db
      .prepare("SELECT root FROM agent_threads WHERE session_id = ?")
      .get(sessionId);
    return row === undefined ? null : String(row["root"]);
  }

  addAgentThread(root: string, sessionId: string, at: number): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO agent_threads (root, session_id, created_at) VALUES (?, ?, ?)",
      )
      .run(root, sessionId, at);
  }

  addWatch(root: string, workKey: string, point: string, at: number): number {
    const result = this.db
      .prepare("INSERT INTO watches (root, work_key, point, created_at) VALUES (?, ?, ?, ?)")
      .run(root, workKey, point, at);
    return Number(result.lastInsertRowid);
  }

  /** Every watch, oldest first. */
  watches(): WatchRow[] {
    return this.db
      .prepare("SELECT id, root, work_key, point FROM watches ORDER BY id")
      .all()
      .map((row) => ({
        id: Number(row["id"]),
        root: String(row["root"]),
        work_key: String(row["work_key"]),
        point: String(row["point"]),
      }));
  }

  /** Removes the watch `id` of the thread `root`; whether there was one. */
  removeWatch(id: number, root: string): boolean {
    return (
      this.db.prepare("DELETE FROM watches WHERE id = ? AND root = ?").run(id, root).changes > 0
    );
  }

  /** Records the owner's answer to the blocker of `workKey` opened at `openedAt`, replacing an earlier one. */
  setAnswer(
    workKey: string,
    openedAt: string,
    words: string,
    state: AnswerState,
    at: number,
  ): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO blocker_answers (work_key, opened_at, words, state, at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(workKey, openedAt, words, state, at);
  }

  /** The owner's answer to a blocker; null while the blocker is open. */
  answerOf(workKey: string, openedAt: string): BlockerAnswer | null {
    const row = this.db
      .prepare("SELECT * FROM blocker_answers WHERE work_key = ? AND opened_at = ?")
      .get(workKey, openedAt);
    if (row === undefined) return null;
    return {
      work_key: String(row["work_key"]),
      opened_at: String(row["opened_at"]),
      words: String(row["words"]),
      state: row["state"] === "delivered" ? "delivered" : "sent",
      at: Number(row["at"]),
    };
  }

  /** Opens the blocker again: its answer didn't reach the session. */
  removeAnswer(workKey: string, openedAt: string): void {
    this.db
      .prepare("DELETE FROM blocker_answers WHERE work_key = ? AND opened_at = ?")
      .run(workKey, openedAt);
  }

  /** Forgets every answer of the builds `works` but those of the blockers `open` names, as `<work key> <opened_at>`. */
  keepAnswers(open: ReadonlySet<string>, works: ReadonlySet<string>): void {
    const rows = this.db.prepare("SELECT work_key, opened_at FROM blocker_answers").all();
    for (const row of rows) {
      const key = String(row["work_key"]);
      const openedAt = String(row["opened_at"]);
      if (works.has(key) && !open.has(`${key} ${openedAt}`)) this.removeAnswer(key, openedAt);
    }
  }

  close(): void {
    this.db.close();
  }
}

/**
 * The rows an earlier release wrote that this one doesn't send: its needs-you, moved and overview
 * messages are closed, its outbox kinds deleted, and the milestones it held for a batch kept as milestone rows. An earlier release rolled back to selects its rows by kind,
 * so it leaves this one's alone.
 */
const retireEarlierRows = (db: DatabaseSync): void => {
  db.exec("UPDATE sent SET open = 0 WHERE kind IN ('needs_you', 'moved', 'overview') AND open = 1");
  db.exec(
    "DELETE FROM outbox WHERE kind IN ('needs_you', 'line', 'check_answer', 'written', 'summary')",
  );
  // Milestones 4, 6 and 7 are kept once per link, the others once per build.
  db.exec(
    `INSERT INTO milestones (work_key, cause, at)
       SELECT json_extract(json, '$.key'),
         'm' || json_extract(json, '$.milestone') ||
           CASE WHEN json_extract(json, '$.milestone') IN (4, 6, 7) AND json_extract(json, '$.link') IS NOT NULL
             THEN ':' || json_extract(json, '$.link') ELSE '' END,
         due_at
       FROM outbox WHERE kind = 'milestone' AND json_valid(json) AND json_extract(json, '$.key') IS NOT NULL`,
  );
  db.exec("DELETE FROM outbox WHERE kind = 'milestone'");
};
