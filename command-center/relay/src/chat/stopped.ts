/* The launcher's side of the chat threads (the command center design, §12): when the service dies, each thread's status
   line is marked disconnected with the bot token the launcher still holds. Each messenger says how it edits one. */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { statePaths } from "../config.js";
import type { MessageRef } from "../messenger.js";

/** Edits one status line to say the command center is not running. */
export type MarkStopped = (line: MessageRef) => Promise<void>;

/** The status lines the service posted in its chat threads. */
export function readStatusLines(stateDir: string): MessageRef[] {
  const file = statePaths(stateDir).chatDb;
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT channel, status_message AS id FROM chat_threads WHERE status_message IS NOT NULL")
      .all()
      .map((row) => ({ channel: String(row["channel"]), id: String(row["id"]) }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Marks every chat thread's status line disconnected, giving up after `limitMs` so the service restarts promptly. */
export async function markAllStopped(stateDir: string, mark: MarkStopped, limitMs = 10_000): Promise<void> {
  const all = Promise.allSettled(readStatusLines(stateDir).map((l) => mark(l)));
  await Promise.race([all, new Promise((r) => setTimeout(r, limitMs).unref())]);
}
