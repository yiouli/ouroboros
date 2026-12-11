import type { Messenger, StatusLine as Status } from "@pixie/command-center-relay";
import { conversationOf, type Conversations, type ThreadRow } from "../ChatDb.ts";

/** After posts push the status line up, it moves back to the bottom once 3 seconds pass with no post. */
export const SETTLE_MS = 3000;

/**
 * Each chat thread's status line (design §11.6): one message at the bottom of the thread saying
 * what the session is doing. It is edited in place when the status changes, and moved below the
 * thread's newest post when a turn ends or the thread has been quiet for 3 seconds.
 */
export class StatusLine {
  private readonly messenger: Messenger;
  private readonly threads: Conversations;
  private readonly statusOf: (sessionId: string) => Status;
  /** Threads with posts below their status line, keyed session/person, with the timer that moves it. */
  private readonly below = new Map<string, NodeJS.Timeout>();
  /** Statuses the runner doesn't report, set by delivery: queued, or waiting for a terminal to close. */
  private readonly overrides = new Map<string, Status["status"]>();
  /** One change per thread at a time, so a move and an edit never race. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(deps: {
    messenger: Messenger;
    threads: Conversations;
    statusOf: (sessionId: string) => Status;
  }) {
    this.messenger = deps.messenger;
    this.threads = deps.threads;
    this.statusOf = deps.statusOf;
  }

  private key(row: ThreadRow): string {
    return `${row.session_id}/${row.person}`;
  }

  private queue(row: ThreadRow, work: () => Promise<void>): Promise<void> {
    const key = this.key(row);
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  /** Sets the line to the session's status now, in place, or moved to the bottom with `move`. */
  set(row: ThreadRow, move = false): Promise<void> {
    return this.queue(row, async () => {
      const current = this.threads.get(row.session_id, row.person);
      // A thread made ahead shows its status line once the owner opens it; an ended dive shows none.
      if (current === null || current.dormant === true) return;
      const at =
        current.status_message === null
          ? undefined
          : { channel: current.channel, id: current.status_message };
      const thread = conversationOf(current);
      const override = this.overrides.get(row.session_id);
      const own = this.statusOf(row.session_id);
      const status = override === undefined ? own : { ...own, status: override, since: Date.now() };
      const ref = await this.messenger.setStatus(thread, status, at, move);
      this.threads.setStatusMessage(row.session_id, row.person, ref.id);
    });
  }

  /** Something was posted below the line: it moves back to the bottom after 3 quiet seconds. */
  posted(row: ThreadRow): void {
    const key = this.key(row);
    clearTimeout(this.below.get(key));
    const timer = setTimeout(() => {
      this.below.delete(key);
      void this.set(row, true);
    }, SETTLE_MS);
    timer.unref?.();
    this.below.set(key, timer);
  }

  /** A turn ended: the line shows the new status at the bottom at once. */
  async turnEnded(sessionId: string): Promise<void> {
    for (const row of this.threads.forSession(sessionId)) {
      const key = this.key(row);
      const moved = this.below.has(key);
      clearTimeout(this.below.get(key));
      this.below.delete(key);
      await this.set(row, moved);
    }
  }

  /** The session's status changed: every thread's line says so, in place. */
  async changed(sessionId: string): Promise<void> {
    for (const row of this.threads.forSession(sessionId)) await this.set(row);
  }

  /** Shows `status` in place of the session's own until it is cleared with null. */
  async override(sessionId: string, status: Status["status"] | null): Promise<void> {
    if (status === null) this.overrides.delete(sessionId);
    else this.overrides.set(sessionId, status);
    await this.changed(sessionId);
  }

  /** The service (re)connected: every posted line shows its session's status again, in place. */
  async refreshAll(): Promise<void> {
    await Promise.allSettled(this.threads.withStatusLine().map((row) => this.set(row)));
  }

  /** The service is stopping: every posted line says disconnected, in place (design §11.6). */
  async disconnectAll(now = Date.now()): Promise<void> {
    this.stop();
    await Promise.allSettled(
      this.threads.withStatusLine().map((row) =>
        this.queue(row, async () => {
          if (row.status_message === null) return;
          const at = { channel: row.channel, id: row.status_message };
          const thread = conversationOf(row);
          await this.messenger.setStatus(thread, { status: "disconnected", since: now }, at, false);
        }),
      ),
    );
  }

  stop(): void {
    for (const timer of this.below.values()) clearTimeout(timer);
    this.below.clear();
  }
}
