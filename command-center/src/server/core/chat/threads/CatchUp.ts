import type { Messenger } from "@pixie/command-center-relay";
import { conversationOf, type Conversations, type ThreadRow } from "../ChatDb.ts";
import { postableOf } from "./Mirror.ts";
import type { StatusLine } from "./StatusLine.ts";
import type { MirrorEntry } from "./transcriptEntries.ts";

export type CatchUpDeps = {
  messenger: Messenger;
  threads: Conversations;
  status: StatusLine;
  /** The session's transcript entries after a uuid, or all of them for null. */
  entriesAfter: (sessionId: string, uuid: string | null) => MirrorEntry[];
  /** Where a turn not from this conversation came from: the web app when the runner ran it for the web app. */
  originOf: (sessionId: string) => "web" | "terminal";
  now?: () => number;
};

/** A catch-up keeps the messages from this long before the session's last entry (design §11.3). */
export const CATCH_UP_WINDOW_MS = 24 * 3_600_000;
/** A dive's recap keeps this many of the newest messages (GH-1111). */
export const RECAP_MESSAGES = 20;

/**
 * Brings a conversation up to date with one message holding the session's own messages, never a
 * summary (design §11.3): when it opens on a session with history, and after the service was away.
 */
export class CatchUp {
  private readonly deps: CatchUpDeps;
  private inFlight: Promise<void> | null = null;
  private again = false;

  constructor(deps: CatchUpDeps) {
    this.deps = deps;
  }

  /**
   * After a connect: each conversation whose session moved on while the service was away gets one
   * catch-up message, the rest only their status line (design §11.3). `prepare` loads what the
   * session's entries need before each is caught up. A New session thread whose session hasn't
   * started has nothing to catch up on.
   */
  reconnected(prepare: (row: ThreadRow) => Promise<void>): Promise<void> {
    // A reconnect during a catch-up joins it and asks for one more pass, never a parallel one (GH-291).
    if (this.inFlight !== null) {
      this.again = true;
      return this.inFlight;
    }
    const passes = async () => {
      do {
        this.again = false;
        for (const row of this.deps.threads.allThreads().filter((r) => !r.pending_start)) {
          await prepare(row);
          await this.run(row);
        }
      } while (this.again);
    };
    this.inFlight = passes().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Posts what the conversation hasn't shown as one message: the messages written in the 24 hours
   * before the session's last entry, after a count of the older ones; or, with nothing to show,
   * only sets the status line.
   */
  async run(stale: ThreadRow): Promise<void> {
    const row = this.deps.threads.get(stale.session_id, stale.person) ?? stale;
    const entries = this.deps.entriesAfter(row.session_id, row.mirrored_entry);
    const last = entries.at(-1);
    if (last === undefined) {
      await this.deps.status.set(row);
      return;
    }
    const now = (this.deps.now ?? Date.now)();
    const postable = postableOf(entries, row, this.deps.threads, this.deps.originOf, now);
    const newest = entries.reduce<number | undefined>(
      (t, e) => (e.at === undefined ? t : Math.max(t ?? e.at, e.at)),
      undefined,
    );
    const from = newest === undefined ? undefined : newest - CATCH_UP_WINDOW_MS;
    // An entry with no time of its own is kept: the window can't tell it is old.
    const kept = postable.filter((p) => from === undefined || p.at === undefined || p.at >= from);
    if (postable.length > 0) {
      await this.deps.messenger.post(conversationOf(row), {
        kind: "catchUp",
        omitted: postable.length - kept.length,
        messages: kept.map((p) => p.message),
      });
    }
    this.deps.threads.setMirrored(row.session_id, row.person, last.uuid);
    await this.deps.status.set(row, postable.length > 0);
  }

  /**
   * A dive's recap (quiet-slack design, "Dive in"): the session's context window, `entries`, as one
   * message keeping its newest 20 messages after a count of the older ones; then the status line.
   */
  async recap(row: ThreadRow, entries: readonly MirrorEntry[]): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    const postable = postableOf(entries, row, this.deps.threads, this.deps.originOf, now, true);
    const kept = postable.slice(-RECAP_MESSAGES);
    if (postable.length > 0)
      await this.deps.messenger.post(conversationOf(row), {
        kind: "catchUp",
        omitted: postable.length - kept.length,
        messages: kept.map((p) => p.message),
      });
    const last = entries.at(-1);
    if (last !== undefined) this.deps.threads.setMirrored(row.session_id, row.person, last.uuid);
    await this.deps.status.set(row, postable.length > 0);
  }
}
