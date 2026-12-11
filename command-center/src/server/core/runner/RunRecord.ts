/* oxlint-disable no-restricted-imports */
/* Exception: the runner records a session on its synchronous spawn path, outside any Effect fiber, so the record uses node:sqlite and node:fs directly. */
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
  undefined;

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  db
    .prepare(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .some((row) => row["name"] === column);

/**
 * `<state dir>/runner.db`'s `run_sessions`: every session the runner has started or resumed (design
 * §13.6). A session it ran is headless in its transcript like any program's, so the index lists it
 * only because it is here. It lives beside the settings record, not in the index, which is rebuilt
 * from the transcripts.
 */
export class RunRecord {
  private readonly db: DatabaseSync;
  private readonly ids: Set<string>;
  private readonly listeners = new Set<(sessionId: string) => void>();

  private constructor(db: DatabaseSync, ids: Set<string>) {
    this.db = db;
    this.ids = ids;
  }

  /** Opens the record, creating it and seeding it once from what the service already knows it ran. */
  static open(runnerDb: string, chatDb: string | null): RunRecord {
    mkdirSync(dirname(runnerDb), { recursive: true });
    const db = new DatabaseSync(runnerDb);
    db.exec("PRAGMA journal_mode = WAL");
    if (!hasTable(db, "run_sessions")) {
      const seed = new Set<string>();
      // Opened before SettingsStore on a new state folder, so its table may not exist yet.
      if (hasTable(db, "session_settings"))
        for (const row of db.prepare("SELECT session_id FROM session_settings").all())
          seed.add(String(row["session_id"]));
      if (chatDb !== null && existsSync(chatDb)) {
        const chat = new DatabaseSync(chatDb, { readOnly: true });
        try {
          // A thread made ahead for the dashboard and never opened is dormant: it says nothing
          // about who ran its session. An archived session's thread is kept in removed_threads.
          const queries: string[] = [];
          if (hasTable(chat, "chat_threads"))
            queries.push(
              hasColumn(chat, "chat_threads", "dormant")
                ? "SELECT DISTINCT session_id FROM chat_threads WHERE dormant = 0"
                : "SELECT DISTINCT session_id FROM chat_threads",
            );
          if (hasTable(chat, "removed_threads"))
            queries.push("SELECT DISTINCT session_id FROM removed_threads");
          for (const query of queries)
            for (const row of chat.prepare(query).all()) seed.add(String(row["session_id"]));
        } finally {
          chat.close();
        }
      }
      const now = Date.now();
      // One transaction, so a failed seed leaves no table and the next open seeds again.
      db.exec("BEGIN");
      try {
        db.exec(
          "CREATE TABLE run_sessions (session_id TEXT PRIMARY KEY, origin TEXT NOT NULL, first_run_at INTEGER NOT NULL)",
        );
        const insert = db.prepare(
          "INSERT OR IGNORE INTO run_sessions (session_id, origin, first_run_at) VALUES (?, 'seed', ?)",
        );
        for (const id of seed) insert.run(id, now);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    const ids = new Set(
      db
        .prepare("SELECT session_id FROM run_sessions")
        .all()
        .map((row) => String(row["session_id"])),
    );
    return new RunRecord(db, ids);
  }

  /** Records a session the runner is about to run; listeners hear only of a session new to the record. */
  add(sessionId: string, origin: "web" | "chat" | "supervisor"): void {
    if (this.ids.has(sessionId)) return;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO run_sessions (session_id, origin, first_run_at) VALUES (?, ?, ?)",
      )
      .run(sessionId, origin, Date.now());
    this.ids.add(sessionId);
    for (const listener of this.listeners) listener(sessionId);
  }

  /** Every session in the record, with when the record first held it (the supervisor's snapshot reads it). */
  entries(): { sessionId: string; firstRunAt: number }[] {
    return this.db
      .prepare("SELECT session_id, first_run_at FROM run_sessions")
      .all()
      .map((row) => ({
        sessionId: String(row["session_id"]),
        firstRunAt: Number(row["first_run_at"]),
      }));
  }

  has(sessionId: string): boolean {
    return this.ids.has(sessionId);
  }

  /** Called after each new session's write; returns the unsubscribe. */
  onAdd(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.db.close();
  }
}
