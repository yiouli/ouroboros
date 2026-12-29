import { createHash } from "node:crypto";
/* oxlint-disable no-restricted-imports */
/* Exception: chat.db is read by the launcher as well, outside any Effect layer, so it uses node:sqlite and node:fs directly. */
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatMessage, ConversationRef, MessageRef } from "@pixie/command-center-relay";
import { z } from "zod";

/** `<state dir>/chat.db` (design §9). Everything in it can be found again in the chat or rebuilt. */
export const CHAT_DB_VERSION = 1;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS chat_threads (
    session_id TEXT NOT NULL, person TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL,
    project_dir TEXT NOT NULL,
    mirrored_entry TEXT,
    mirrored_at INTEGER,
    pending_start INTEGER NOT NULL DEFAULT 0,
    status_message TEXT,
    link TEXT,
    dormant INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, person)
  );
  CREATE TABLE IF NOT EXISTS handled_messages (
    message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, outcome TEXT NOT NULL, handled_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending_messages (
    message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL,
    text TEXT NOT NULL, sent_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    session_id TEXT NOT NULL, entry_uuid TEXT, text_hash TEXT NOT NULL, delivered_at INTEGER NOT NULL,
    origin TEXT NOT NULL DEFAULT 'chat'
  );
  CREATE TABLE IF NOT EXISTS open_turns (
    session_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, pid INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cut_off (
    session_id TEXT PRIMARY KEY, at INTEGER NOT NULL, reason TEXT NOT NULL,
    noticed TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS queued_messages (
    message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL,
    queued_at INTEGER NOT NULL, takeover INTEGER NOT NULL DEFAULT 0, text TEXT
  );
  CREATE TABLE IF NOT EXISTS takeover_prompts (
    session_id TEXT PRIMARY KEY, channel TEXT NOT NULL, ts TEXT NOT NULL, asked_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS open_requests (
    request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message TEXT NOT NULL,
    copies TEXT NOT NULL DEFAULT '[]', opened_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS removed_threads (
    channel TEXT NOT NULL, root TEXT NOT NULL, session_id TEXT NOT NULL, person TEXT NOT NULL,
    removed_at INTEGER NOT NULL,
    PRIMARY KEY (channel, root)
  );
`;

/**
 * A file an earlier build made gains `link` and `dormant` in place, so a build without them still
 * reads it, and its rows count as opened threads (design §9).
 */
const addThreadColumns = (db: DatabaseSync): void => {
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(chat_threads)")
      .all()
      .map((c) => String(c["name"])),
  );
  if (!columns.has("link")) db.exec("ALTER TABLE chat_threads ADD COLUMN link TEXT");
  if (!columns.has("dormant"))
    db.exec("ALTER TABLE chat_threads ADD COLUMN dormant INTEGER NOT NULL DEFAULT 0");
  // A message waiting on a take-over question keeps its text, for the resume after Stop it and send.
  const queuedColumns = new Set(
    db
      .prepare("PRAGMA table_info(queued_messages)")
      .all()
      .map((c) => String(c["name"])),
  );
  if (!queuedColumns.has("takeover"))
    db.exec("ALTER TABLE queued_messages ADD COLUMN takeover INTEGER NOT NULL DEFAULT 0");
  if (!queuedColumns.has("text")) db.exec("ALTER TABLE queued_messages ADD COLUMN text TEXT");
  // Who a delivery came from: the session's channel, or the supervisor, whose messages are shown as its own.
  const deliveryColumns = new Set(
    db
      .prepare("PRAGMA table_info(deliveries)")
      .all()
      .map((c) => String(c["name"])),
  );
  if (!deliveryColumns.has("origin"))
    db.exec("ALTER TABLE deliveries ADD COLUMN origin TEXT NOT NULL DEFAULT 'chat'");
};

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
  undefined;

/**
 * The sessions the `relays` table names as relays: the command center ran them only to carry a
 * message to a session another process held. The table is left in files earlier builds made and
 * no longer created; with none, none.
 */
export const relaySessionIds = (db: DatabaseSync): Set<string> => {
  if (!hasTable(db, "relays")) return new Set();
  return new Set(
    db
      .prepare("SELECT relay_session_id FROM relays")
      .all()
      .map((row) => String(row["relay_session_id"])),
  );
};

/** Opens chat.db; a file of another version is moved aside and created fresh. */
export const openChatDb = (file: string): DatabaseSync => {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) {
    const probe = new DatabaseSync(file);
    const row = probe.prepare("PRAGMA user_version").get();
    const version = Number(row?.["user_version"] ?? 0);
    const tables = Number(
      probe.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.["n"] ??
        0,
    );
    probe.close();
    if (version !== CHAT_DB_VERSION && tables > 0) renameSync(file, `${file}.${version}.bak`);
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  addThreadColumns(db);
  db.exec(`PRAGMA user_version = ${CHAT_DB_VERSION}`);
  return db;
};

export type ThreadRow = {
  session_id: string;
  person: string;
  channel: string;
  root: string;
  project_dir: string;
  mirrored_entry: string | null;
  pending_start: boolean;
  status_message: string | null;
  /** The root's permalink, read once when the thread is made. */
  link?: string | null;
  /** Made ahead of the owner's first Chat, and not opened yet: nothing posts in it (design §11.1). */
  dormant?: boolean;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A dashboard an earlier build pinned in a project channel. */
export type LegacyDashboard = { channel: string; message_id: string | null };

/**
 * The dashboards and session channels earlier builds left in the chat, which the one-time clean-up
 * takes away (quiet-slack design); none once their tables are dropped.
 */
export const legacyChat = (
  db: DatabaseSync,
): { dashboards: LegacyDashboard[]; channels: string[] } => ({
  dashboards: hasTable(db, "dashboards")
    ? db
        .prepare("SELECT channel, message_id FROM dashboards")
        .all()
        .map((r) => ({ channel: str(r["channel"]), message_id: strOrNull(r["message_id"]) }))
    : [],
  channels: hasTable(db, "session_channels")
    ? db
        .prepare("SELECT channel FROM session_channels")
        .all()
        .map((r) => str(r["channel"]))
    : [],
});

/** Drops the tables of the dashboards and session channels, once the clean-up took them out of the chat. */
export const dropLegacyChat = (db: DatabaseSync): void => {
  db.exec(
    "DROP TABLE IF EXISTS dashboards; DROP TABLE IF EXISTS session_channels; DROP TABLE IF EXISTS archived_channels",
  );
};
const toThread = (row: Record<string, unknown>): ThreadRow => ({
  session_id: str(row["session_id"]),
  person: str(row["person"]),
  channel: str(row["channel"]),
  root: str(row["root"]),
  project_dir: str(row["project_dir"]),
  mirrored_entry: strOrNull(row["mirrored_entry"]),
  pending_start: Number(row["pending_start"]) === 1,
  status_message: strOrNull(row["status_message"]),
  link: strOrNull(row["link"]),
  dormant: Number(row["dormant"]) === 1,
});

/** How long a delivered text's echo in the transcript is recognized by its text (design §11.2). */
const ECHO_WINDOW_MS = 5 * 60_000;
/**
 * The same for a message from the supervisor or from the owner elsewhere in the chat, which may wait behind a long turn before the session takes
 * it; its text names the time it was sent, so a day's window can't match an older one.
 */
const SUPERVISOR_ECHO_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Who delivered a text to a session: its channel; the owner, from a build's status message, its
 * thread or its dialog in the chat; or the command center's supervisor.
 */
export type DeliveryOrigin = "chat" | "owner" | "supervisor";

/** The chat_threads and deliveries tables: one direct-message thread per session and person. */
export class Threads {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(sessionId: string, person: string): ThreadRow | null {
    const row = this.db
      .prepare("SELECT * FROM chat_threads WHERE session_id = ? AND person = ?")
      .get(sessionId, person);
    return row === undefined ? null : toThread(row);
  }

  /** Every opened chat thread. */
  allThreads(): ThreadRow[] {
    return this.db.prepare("SELECT * FROM chat_threads WHERE dormant = 0").all().map(toThread);
  }

  /** Every opened thread whose status line is posted. */
  withStatusLine(): ThreadRow[] {
    return this.db
      .prepare("SELECT * FROM chat_threads WHERE status_message IS NOT NULL AND dormant = 0")
      .all()
      .map(toThread);
  }

  /** The session's opened threads, the ones the mirror, approvals and notices post in. */
  forSession(sessionId: string): ThreadRow[] {
    return this.db
      .prepare("SELECT * FROM chat_threads WHERE session_id = ? AND dormant = 0")
      .all(sessionId)
      .map(toThread);
  }

  /** Every thread of the session, dormant ones included, as an archive removes them. */
  everyFor(sessionId: string): ThreadRow[] {
    return this.db
      .prepare("SELECT * FROM chat_threads WHERE session_id = ?")
      .all(sessionId)
      .map(toThread);
  }

  /** The thread whose root is the message `root` in `channel`, such as a dive's. */
  byRoot(channel: string, root: string): ThreadRow | null {
    const row = this.db
      .prepare("SELECT * FROM chat_threads WHERE channel = ? AND root = ?")
      .get(channel, root);
    return row === undefined ? null : toThread(row);
  }

  /** The thread's row goes, as when a dive ends. */
  delete(sessionId: string, person: string): void {
    this.db
      .prepare("DELETE FROM chat_threads WHERE session_id = ? AND person = ?")
      .run(sessionId, person);
  }

  /** The project's New session thread that is made and not opened yet. */
  readyNewSession(projectDir: string, person: string): ThreadRow | null {
    const row = this.db
      .prepare(
        "SELECT * FROM chat_threads WHERE project_dir = ? AND person = ? AND pending_start = 1 AND dormant = 1 LIMIT 1",
      )
      .get(projectDir, person);
    return row === undefined ? null : toThread(row);
  }

  /** False when the session already has a thread for the person, which stays as it is. */
  insert(row: ThreadRow): boolean {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO chat_threads (session_id, person, channel, root, project_dir, mirrored_entry, pending_start, status_message, link, dormant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.session_id,
        row.person,
        row.channel,
        row.root,
        row.project_dir,
        row.mirrored_entry,
        row.pending_start ? 1 : 0,
        row.status_message,
        row.link ?? null,
        row.dormant === true ? 1 : 0,
      );
    return Number(result.changes) === 1;
  }

  markOpened(sessionId: string, person: string): void {
    this.db
      .prepare("UPDATE chat_threads SET dormant = 0 WHERE session_id = ? AND person = ?")
      .run(sessionId, person);
  }

  setLink(sessionId: string, person: string, link: string): void {
    this.db
      .prepare("UPDATE chat_threads SET link = ? WHERE session_id = ? AND person = ?")
      .run(link, sessionId, person);
  }

  setMirrored(sessionId: string, person: string, uuid: string): void {
    this.db
      .prepare(
        "UPDATE chat_threads SET mirrored_entry = ?, mirrored_at = ? WHERE session_id = ? AND person = ?",
      )
      .run(uuid, Date.now(), sessionId, person);
  }

  /** When the thread was last brought up to date, the start of the period it has missed since. */
  mirroredAt(sessionId: string, person: string): number | null {
    const row = this.db
      .prepare("SELECT mirrored_at FROM chat_threads WHERE session_id = ? AND person = ?")
      .get(sessionId, person);
    const at = row?.["mirrored_at"];
    return typeof at === "number" ? at : null;
  }

  setStatusMessage(sessionId: string, person: string, id: string): void {
    this.db
      .prepare("UPDATE chat_threads SET status_message = ? WHERE session_id = ? AND person = ?")
      .run(id, sessionId, person);
  }

  /** A New session thread whose start failed waits for its next message again. */
  setPending(sessionId: string, person: string): void {
    this.db
      .prepare("UPDATE chat_threads SET pending_start = 1 WHERE session_id = ? AND person = ?")
      .run(sessionId, person);
  }

  clearPending(sessionId: string, person: string): void {
    this.db
      .prepare("UPDATE chat_threads SET pending_start = 0 WHERE session_id = ? AND person = ?")
      .run(sessionId, person);
  }

  /** A thread whose root an archive deleted leaves chat_threads for removed_threads, in one transaction. */
  remove(row: ThreadRow, at: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO removed_threads (channel, root, session_id, person, removed_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(row.channel, row.root, row.session_id, row.person, at);
      this.db
        .prepare("DELETE FROM chat_threads WHERE session_id = ? AND person = ?")
        .run(row.session_id, row.person);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * A text delivered from a thread, so the mirror skips its echo, or from the supervisor, so the
   * mirror shows it as the supervisor's message.
   */
  recordDelivery(
    sessionId: string,
    text: string,
    at: number,
    origin: DeliveryOrigin = "chat",
  ): void {
    this.db
      .prepare(
        "INSERT INTO deliveries (session_id, entry_uuid, text_hash, delivered_at, origin) VALUES (?, NULL, ?, ?, ?)",
      )
      .run(sessionId, hashText(text), at, origin);
  }

  /** Whether a typed entry is the echo of a delivery, recognized by its text (see {@link deliveredBy}). */
  isDelivered(sessionId: string, text: string, now: number): boolean {
    return this.deliveredBy(sessionId, text, now) !== null;
  }

  /**
   * Who delivered a typed entry, recognized by its text: a thread's delivery within 5 minutes, a
   * supervisor's within a day; null when nobody here did.
   */
  deliveredBy(sessionId: string, text: string, now: number): DeliveryOrigin | null {
    const row = this.db
      .prepare(
        `SELECT origin FROM deliveries WHERE session_id = ? AND text_hash = ?
           AND delivered_at >= CASE origin WHEN 'chat' THEN ? ELSE ? END
         ORDER BY origin = 'supervisor' DESC, origin = 'owner' DESC LIMIT 1`,
      )
      .get(sessionId, hashText(text), now - ECHO_WINDOW_MS, now - SUPERVISOR_ECHO_WINDOW_MS);
    if (row === undefined) return null;
    const origin = row["origin"];
    return origin === "supervisor" || origin === "owner" ? origin : "chat";
  }
}

const hashText = (text: string): string => createHash("sha256").update(text.trim()).digest("hex");

export type PendingMessage = {
  message_id: string;
  session_id: string;
  channel: string;
  root: string;
  text: string;
  sent_at: number;
};

/**
 * An owner message written behind a running turn, kept until its own turn starts, or one waiting
 * on a take-over question (`takeover`), with its text (design "Delivery").
 */
export type QueuedMessage = {
  message_id: string;
  session_id: string;
  channel: string;
  root: string;
  queued_at: number;
  takeover?: boolean;
  text?: string | null;
};

const toQueued = (r: Record<string, unknown>): QueuedMessage => ({
  message_id: String(r["message_id"]),
  session_id: String(r["session_id"]),
  channel: String(r["channel"]),
  root: String(r["root"]),
  queued_at: Number(r["queued_at"]),
  takeover: Number(r["takeover"]) === 1,
  text: typeof r["text"] === "string" ? r["text"] : null,
});

/**
 * handled_messages, pending_messages and queued_messages: each owner message handled once, those
 * waiting for a terminal to close, and those queued behind a running turn.
 */
export class Inbox {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Records a message as handled; false when it was handled before, so it is handled once (design §11.3). */
  markHandled(messageId: string, sessionId: string, outcome: string, at: number): boolean {
    const r = this.db
      .prepare(
        "INSERT INTO handled_messages (message_id, session_id, outcome, handled_at) VALUES (?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING",
      )
      .run(messageId, sessionId, outcome, at);
    return Number(r.changes) === 1;
  }

  isHandled(messageId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS hit FROM handled_messages WHERE message_id = ?")
        .get(messageId) !== undefined
    );
  }

  addPending(m: PendingMessage): void {
    this.db
      .prepare(
        "INSERT INTO pending_messages (message_id, session_id, channel, root, text, sent_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING",
      )
      .run(m.message_id, m.session_id, m.channel, m.root, m.text, m.sent_at);
  }

  pendingSessions(): string[] {
    return this.db
      .prepare("SELECT DISTINCT session_id FROM pending_messages")
      .all()
      .map((r) => String(r["session_id"]));
  }

  pendingFor(sessionId: string): PendingMessage[] {
    return this.db
      .prepare("SELECT * FROM pending_messages WHERE session_id = ? ORDER BY sent_at")
      .all(sessionId)
      .map((r) => ({
        message_id: String(r["message_id"]),
        session_id: String(r["session_id"]),
        channel: String(r["channel"]),
        root: String(r["root"]),
        text: String(r["text"]),
        sent_at: Number(r["sent_at"]),
      }));
  }

  deletePending(messageIds: readonly string[]): void {
    const del = this.db.prepare("DELETE FROM pending_messages WHERE message_id = ?");
    for (const id of messageIds) del.run(id);
  }

  addQueued(m: QueuedMessage): void {
    this.db
      .prepare(
        "INSERT INTO queued_messages (message_id, session_id, channel, root, queued_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING",
      )
      .run(m.message_id, m.session_id, m.channel, m.root, m.queued_at);
  }

  /** The session's queued messages, oldest first. */
  queuedFor(sessionId: string): QueuedMessage[] {
    return this.db
      .prepare("SELECT * FROM queued_messages WHERE session_id = ? ORDER BY queued_at, rowid")
      .all(sessionId)
      .map(toQueued);
  }

  allQueued(): QueuedMessage[] {
    return this.db
      .prepare("SELECT * FROM queued_messages ORDER BY queued_at, rowid")
      .all()
      .map(toQueued);
  }

  /** Claude Code took the session's oldest queued message; one waiting on a take-over question was never written. */
  dropOldestQueued(sessionId: string): void {
    this.db
      .prepare(
        "DELETE FROM queued_messages WHERE rowid = (SELECT rowid FROM queued_messages WHERE session_id = ? AND takeover = 0 ORDER BY queued_at, rowid LIMIT 1)",
      )
      .run(sessionId);
  }

  /** The message waits on a take-over question, with its text for the resume after Stop it and send. */
  holdForTakeOver(messageId: string, text: string): void {
    this.db
      .prepare("UPDATE queued_messages SET takeover = 1, text = ? WHERE message_id = ?")
      .run(text, messageId);
  }

  /**
   * Stop it and send re-sends the message: it stays waiting for its turn, no longer on the
   * question, so the start-up sweep still answers it after a restart before that turn.
   */
  releaseTakeOver(messageId: string): void {
    this.db.prepare("UPDATE queued_messages SET takeover = 0 WHERE message_id = ?").run(messageId);
  }

  /** The session's messages waiting on a take-over question, oldest first. */
  takeoverFor(sessionId: string): QueuedMessage[] {
    return this.db
      .prepare(
        "SELECT * FROM queued_messages WHERE session_id = ? AND takeover = 1 ORDER BY queued_at, rowid",
      )
      .all(sessionId)
      .map(toQueued);
  }

  deleteQueued(messageId: string): void {
    this.db.prepare("DELETE FROM queued_messages WHERE message_id = ?").run(messageId);
  }
}

export type OpenTurn = { session_id: string; started_at: number; pid: number };
export type CutOff = { session_id: string; at: number; reason: string; noticed: string[] };

const noticedSchema = z.array(z.string());

/** The persons a cut_off row's notice was posted for; a garbled list counts as none. */
const parseNoticed = (raw: unknown): string[] => {
  try {
    return noticedSchema.catch([]).parse(JSON.parse(String(raw)));
  } catch {
    return [];
  }
};

/**
 * open_turns and cut_off (design §9): each runner turn while it runs, and each session whose last
 * runner turn a stop cut off, until its next turn starts. Both are written before anything can cut
 * the turn off, so a kill that runs no code still leaves the record the next start reads.
 */
export class Turns {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  open(sessionId: string, pid: number, at: number): void {
    this.db
      .prepare(
        "INSERT INTO open_turns (session_id, started_at, pid) VALUES (?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET started_at = excluded.started_at, pid = excluded.pid",
      )
      .run(sessionId, at, pid);
  }

  close(sessionId: string): void {
    this.db.prepare("DELETE FROM open_turns WHERE session_id = ?").run(sessionId);
  }

  openTurns(): OpenTurn[] {
    return this.db
      .prepare("SELECT * FROM open_turns ORDER BY started_at")
      .all()
      .map((r) => ({
        session_id: String(r["session_id"]),
        started_at: Number(r["started_at"]),
        pid: Number(r["pid"]),
      }));
  }

  /** Records the session's open turn as cut off, in one step, so neither record is lost between. */
  cutOff(sessionId: string, at: number, reason: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.close(sessionId);
      this.db
        .prepare(
          "INSERT INTO cut_off (session_id, at, reason) VALUES (?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET at = excluded.at, reason = excluded.reason, noticed = '[]'",
        )
        .run(sessionId, at, reason);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  clearCutOff(sessionId: string): void {
    this.db.prepare("DELETE FROM cut_off WHERE session_id = ?").run(sessionId);
  }

  isCutOff(sessionId: string): boolean {
    return (
      this.db.prepare("SELECT 1 AS hit FROM cut_off WHERE session_id = ?").get(sessionId) !==
      undefined
    );
  }

  cutOffs(): CutOff[] {
    return this.db
      .prepare("SELECT * FROM cut_off ORDER BY at")
      .all()
      .map((r) => ({
        session_id: String(r["session_id"]),
        at: Number(r["at"]),
        reason: String(r["reason"]),
        noticed: parseNoticed(r["noticed"]),
      }));
  }

  /** Records that `person`'s thread has the session's notice, so no sweep posts it twice. */
  markNoticed(sessionId: string, person: string): void {
    this.db
      .prepare(
        "UPDATE cut_off SET noticed = json_insert(noticed, '$[#]', ?) WHERE session_id = ? AND NOT EXISTS (SELECT 1 FROM json_each(noticed) WHERE value = ?)",
      )
      .run(person, sessionId, person);
  }
}

/** A request's message as posted: a permission request or a question. */
export type RequestMessage = Extract<ChatMessage, { kind: "permission" } | { kind: "question" }>;

export type OpenRequest = {
  request_id: string;
  session_id: string;
  message: RequestMessage;
  copies: MessageRef[];
  opened_at: number;
};

const copiesSchema = z.array(z.object({ channel: z.string(), id: z.string() }));
/** Written only by `Requests.open`, from a `RequestMessage`; the kind is checked on the way back. */
const requestMessageSchema = z.custom<RequestMessage>(
  (v) =>
    typeof v === "object" &&
    v !== null &&
    "kind" in v &&
    (v.kind === "permission" || v.kind === "question"),
);

const toRequest = (r: Record<string, unknown>): OpenRequest | null => {
  try {
    const message = requestMessageSchema.parse(JSON.parse(String(r["message"])));
    return {
      request_id: String(r["request_id"]),
      session_id: String(r["session_id"]),
      message,
      copies: copiesSchema.catch([]).parse(JSON.parse(String(r["copies"]))),
      opened_at: Number(r["opened_at"]),
    };
  } catch {
    return null;
  }
};

/**
 * open_requests (design §9): each approval request or question shown in the chat, with every copy
 * posted, until it closes. A copy is added right after it posts, so a stop that runs no code still
 * leaves the copies the next start closes.
 */
export class Requests {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  open(requestId: string, sessionId: string, message: RequestMessage, at: number): void {
    this.db
      .prepare(
        "INSERT INTO open_requests (request_id, session_id, message, opened_at) VALUES (?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING",
      )
      .run(requestId, sessionId, JSON.stringify(message), at);
  }

  addCopy(requestId: string, at: MessageRef): void {
    this.db
      .prepare(
        "UPDATE open_requests SET copies = json_insert(copies, '$[#]', json(?)) WHERE request_id = ?",
      )
      .run(JSON.stringify(at), requestId);
  }

  get(requestId: string): OpenRequest | null {
    const row = this.db.prepare("SELECT * FROM open_requests WHERE request_id = ?").get(requestId);
    return row === undefined ? null : toRequest(row);
  }

  all(): OpenRequest[] {
    return this.db
      .prepare("SELECT * FROM open_requests ORDER BY opened_at")
      .all()
      .flatMap((row) => toRequest(row) ?? []);
  }

  /** Takes the request's row, so of two callers closing it only one gets it. */
  take(requestId: string): OpenRequest | null {
    const found = this.get(requestId);
    if (found === null) return null;
    const r = this.db.prepare("DELETE FROM open_requests WHERE request_id = ?").run(requestId);
    return Number(r.changes) === 1 ? found : null;
  }
}

/**
 * What the mirror, catch-up, status line, approvals and interruptions read and write about the
 * conversations a session posts in: its dive (quiet-slack design).
 */
export type Conversations = Pick<
  Threads,
  | "get"
  | "forSession"
  | "allThreads"
  | "withStatusLine"
  | "setMirrored"
  | "setStatusMessage"
  | "recordDelivery"
  | "isDelivered"
  | "deliveredBy"
>;

/** Where to post for a row: the conversation's top level when it has no root. */
export const conversationOf = (row: { channel: string; root: string }): ConversationRef =>
  row.root === "" ? { channel: row.channel } : { channel: row.channel, root: row.root };

/** takeover_prompts: each session's open take-over question (design "Delivery"). */
export class TakeoverPrompts {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Records the session's question; false when it already has one. */
  put(sessionId: string, at: { channel: string; id: string }, askedAt: number): boolean {
    const r = this.db
      .prepare(
        "INSERT INTO takeover_prompts (session_id, channel, ts, asked_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_id) DO NOTHING",
      )
      .run(sessionId, at.channel, at.id, askedAt);
    return Number(r.changes) === 1;
  }

  get(sessionId: string): { channel: string; id: string } | null {
    const r = this.db
      .prepare("SELECT channel, ts FROM takeover_prompts WHERE session_id = ?")
      .get(sessionId);
    return r === undefined ? null : { channel: String(r["channel"]), id: String(r["ts"]) };
  }

  all(): { sessionId: string; at: { channel: string; id: string } }[] {
    return this.db
      .prepare("SELECT session_id, channel, ts FROM takeover_prompts ORDER BY asked_at")
      .all()
      .map((r) => ({
        sessionId: String(r["session_id"]),
        at: { channel: String(r["channel"]), id: String(r["ts"]) },
      }));
  }

  /** Deletes the session's question and returns it, so one answer acts once; null when there is none. */
  take(sessionId: string): { channel: string; id: string } | null {
    const found = this.get(sessionId);
    if (found === null) return null;
    const r = this.db.prepare("DELETE FROM takeover_prompts WHERE session_id = ?").run(sessionId);
    return Number(r.changes) === 1 ? found : null;
  }
}
