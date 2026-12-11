/* oxlint-disable no-restricted-imports */
/* Exception: the transcript store is opened by the index worker as well as the main thread, outside any Effect layer, so it uses node:sqlite, node:fs and node:path directly. */
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * The transcript store, `transcripts.db` beside `cache.db`: how far each tracked transcript was
 * read and what was folded from it. Only the index worker writes it; the cache's connection
 * attaches it as `transcripts`, so its table resolves by name.
 */
export const TRANSCRIPTS_SCHEMA_VERSION = 1;

/** The search store an earlier version kept beside the cache, whose read records are copied once. */
const OLD_SEARCH_DB = "search.db";

const schemaSql = (schema: string) => `
  CREATE TABLE IF NOT EXISTS ${schema}.ingest_records (
    file_path TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    inode INTEGER NOT NULL,
    ingested_bytes INTEGER NOT NULL,
    line_count INTEGER NOT NULL,
    state_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ${schema}.idx_ingest_records_session_id ON ingest_records (session_id);
`;

/** How far the sync has read each transcript and subagent file, and what it folded. */
export const ingestRecords = sqliteTable(
  "ingest_records",
  {
    filePath: text("file_path").primaryKey(),
    /** The session the file counts toward: its own, or a subagent file's parent. */
    sessionId: text("session_id").notNull(),
    /** "session" or "agent". */
    kind: text("kind").notNull(),
    inode: integer("inode").notNull(),
    /** Bytes of complete lines folded so far; reading resumes here. */
    ingestedBytes: integer("ingested_bytes").notNull(),
    /** Complete non-empty lines folded so far. */
    lineCount: integer("line_count").notNull(),
    stateJson: text("state_json").notNull(),
  },
  (table) => [index("idx_ingest_records_session_id").on(table.sessionId)],
);

const tune = (db: DatabaseSync) => {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
};

const removeDb = (filePath: string) => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${filePath}${suffix}`, { force: true });
};

/** Creates the store's table in a connection's `schema` ("main", or an attached one). */
export const createTranscriptsSchema = (db: DatabaseSync, schema = "main") => {
  db.exec(schemaSql(schema));
  db.exec(`PRAGMA ${schema}.user_version = ${TRANSCRIPTS_SCHEMA_VERSION}`);
};

/**
 * Copies the read records out of the old search store beside a new transcript store, so no
 * transcript is read again from its start, then deletes the old store with its full-text rows.
 */
const takeOldRecords = (db: DatabaseSync, filePath: string) => {
  const old = join(dirname(filePath), OLD_SEARCH_DB);
  if (old === filePath || !existsSync(old)) return;
  try {
    db.prepare("ATTACH DATABASE ? AS old").run(`${pathToFileURL(old).href}?mode=ro`);
    try {
      db.exec("INSERT OR IGNORE INTO main.ingest_records SELECT * FROM old.ingest_records");
    } finally {
      db.exec("DETACH DATABASE old");
    }
  } catch {
    // An old store without read records leaves nothing to copy; each transcript is read when tracked.
  }
  removeDb(old);
};

/**
 * Opens the store at `filePath` for writing. A file of another schema version is deleted first:
 * everything in it is read again from the transcripts it covers.
 */
export const openTranscriptsDb = (filePath: string): DatabaseSync => {
  const existing = new DatabaseSync(filePath);
  const row = existing.prepare("PRAGMA user_version").get();
  const version = Number(row?.["user_version"] ?? 0);
  const tables = existing
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
    .get();
  const fresh = Number(tables?.["n"] ?? 0) === 0;
  if (version === TRANSCRIPTS_SCHEMA_VERSION || fresh) {
    tune(existing);
    createTranscriptsSchema(existing);
    if (fresh) takeOldRecords(existing, filePath);
    return existing;
  }
  existing.close();
  removeDb(filePath);
  const rebuilt = new DatabaseSync(filePath);
  tune(rebuilt);
  createTranscriptsSchema(rebuilt);
  return rebuilt;
};

/**
 * Attaches the store at `filePath`, after creating or rebuilding it, to a connection as
 * `transcripts`, so its table resolves there by name. It is attached read-only: a write to it from
 * this connection, which runs on the event loop, fails instead of waiting on the disk.
 */
export const attachTranscriptsDb = (db: DatabaseSync, filePath: string) => {
  openTranscriptsDb(filePath).close();
  db.prepare("ATTACH DATABASE ? AS transcripts").run(`${pathToFileURL(filePath).href}?mode=ro`);
};

/** Attaches an empty in-memory store as `transcripts`, for a cache that is itself in memory. */
export const attachMemoryTranscriptsDb = (db: DatabaseSync) => {
  db.exec("ATTACH DATABASE ':memory:' AS transcripts");
  createTranscriptsSchema(db, "transcripts");
};
