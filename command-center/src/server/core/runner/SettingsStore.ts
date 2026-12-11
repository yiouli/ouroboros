/* oxlint-disable no-restricted-imports */
/* Exception: the runner keeps its record in its own SQLite file, outside any Effect layer, as chat.db does. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A session's model, effort level and permission mode; null means the operator's default. */
export type SessionSettings = {
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
};

/** Where the runner keeps each session's settings (design §13.4). */
export type SettingsRecord = {
  get(sessionId: string): SessionSettings | null;
  put(sessionId: string, settings: SessionSettings): void;
};

const textOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * `<state dir>/runner.db`: each session's settings, apart from the chat side's database, since the
 * web app uses the runner whether or not the chat side runs (design B.18).
 */
export class SettingsStore implements SettingsRecord {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS session_settings (session_id TEXT PRIMARY KEY, model TEXT, effort TEXT, permission_mode TEXT, updated_at INTEGER NOT NULL)",
    );
  }

  get(sessionId: string): SessionSettings | null {
    const row = this.db
      .prepare("SELECT model, effort, permission_mode FROM session_settings WHERE session_id = ?")
      .get(sessionId);
    if (row === undefined) return null;
    return {
      model: textOrNull(row["model"]),
      effort: textOrNull(row["effort"]),
      permissionMode: textOrNull(row["permission_mode"]),
    };
  }

  put(sessionId: string, settings: SessionSettings): void {
    this.db
      .prepare(
        `INSERT INTO session_settings (session_id, model, effort, permission_mode, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET model = excluded.model, effort = excluded.effort,
           permission_mode = excluded.permission_mode, updated_at = excluded.updated_at`,
      )
      .run(sessionId, settings.model, settings.effort, settings.permissionMode, Date.now());
  }

  close(): void {
    this.db.close();
  }
}

/** A record kept in memory only, for a runner with no state folder. */
export const memorySettings = (): SettingsRecord => {
  const records = new Map<string, SessionSettings>();
  return {
    get: (sessionId) => records.get(sessionId) ?? null,
    put: (sessionId, settings) => void records.set(sessionId, settings),
  };
};
