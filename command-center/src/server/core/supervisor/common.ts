import { isRunnerError } from "../runner/SessionRunner.ts";
import type { SessionFacts, WorkKey } from "./Snapshot.ts";

/** Moved, stopped, usage-limit and no-answer lines wait this long and go out as one message. */
export const BATCH_MS = 10 * 60_000;

/** How far back the morning summary looks, and how long the snapshot keeps a build after it finished. */
export const DAY = 24 * 60 * 60_000;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local `HH:MM`. */
export const clockTime = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Local `YYYY-MM-DD`. */
export const localDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Local `YYYY-MM-DD HH:MM`. */
export const localTime = (ms: number): string => `${localDate(ms)} ${clockTime(ms)}`;

/** A failure's reason: the runner's own detail, else the error's message. */
export const errorText = (error: unknown): string => {
  if (isRunnerError(error)) return error.detail;
  return error instanceof Error ? error.message : String(error);
};

/** Whether a stored key names a piece of work (`work:<id>`) or a session no record lists (`session:<id>`). */
export const isWorkKey = (k: string): k is WorkKey =>
  k.startsWith("work:") || k.startsWith("session:");

/** When the session was last active: its last transcript entry, else its first run. */
export const lastActive = (s: SessionFacts): number => s.lastEntryAt ?? s.firstRunAt;
