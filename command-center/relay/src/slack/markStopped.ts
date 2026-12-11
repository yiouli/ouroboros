/* The launcher's side of the chat threads (the command center design, §12): when the service dies, mark
   each thread's status line disconnected with the bot token the launcher still holds. */
import { existsSync } from "node:fs";
import { statePaths } from "../config.js";
import { DatabaseSync } from "node:sqlite";
import { statusText } from "./messenger.js";

/** Updates one Slack message; the launcher passes chat.update with the bot token. */
export type UpdateMessage = (a: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<void>;

/** The status lines the service posted in its chat threads, each as its channel and message. */
export function readStatusLines(stateDir: string): { channel: string; ts: string }[] {
  const file = statePaths(stateDir).chatDb;
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT channel, status_message AS ts FROM chat_threads WHERE status_message IS NOT NULL").all() as unknown as { channel: string; ts: string }[];
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** Sets a thread's status line to disconnected, since now. */
export async function markDisconnected(update: UpdateMessage, line: { channel: string; ts: string }, now = Date.now()): Promise<void> {
  const text = statusText({ status: "disconnected", since: now });
  await update({ ...line, text, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text }] }] });
}

/** Marks every chat thread's status line disconnected, giving up after `limitMs` so the service restarts promptly. */
export async function markAllStopped(stateDir: string, update: UpdateMessage, limitMs = 10_000): Promise<void> {
  const all = Promise.allSettled(readStatusLines(stateDir).map((l) => markDisconnected(update, l)));
  await Promise.race([all, new Promise((r) => setTimeout(r, limitMs).unref())]);
}
