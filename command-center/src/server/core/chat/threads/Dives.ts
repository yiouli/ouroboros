import {
  LIVE,
  type Messenger,
  type PersonRef,
  type ThreadRef,
  type Trigger,
} from "@pixie/command-center-relay";
import type { Threads, ThreadRow } from "../ChatDb.ts";

/** A dive ends after this long with no new message in the session or its thread (quiet-slack design). */
export const DIVE_IDLE_MS = 30 * 60_000;
/** How often open dives are checked for being idle. */
export const DIVE_CHECK_MS = 60_000;

export type DivesDeps = {
  messenger: Pick<Messenger, "openLive" | "endLive">;
  threads: Pick<Threads, "get" | "insert" | "allThreads" | "byRoot" | "delete">;
  owners: readonly string[];
  /** The session's name and project folder, or null for a session in no project on this machine. */
  sessionOf: (sessionId: string) => Promise<{ name: string; projectDir: string } | null>;
  /** Brings a new dive up to date: the recap, the status line, waiting requests and cut-off notices. */
  open: (row: ThreadRow) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
};

/**
 * Dives (GH-1111): a session's live conversation in the chat (Slack: a modal; Discord: a private thread), one per session, which ends when
 * the owner closes it or after 30 idle minutes, leaving nothing in the direct messages. A dive is a
 * chat_threads row whose root is the modal, so the mirror, status line, approvals and notices post
 * in it as in any thread; a session is followed exactly while it has one.
 */
export class Dives {
  private readonly deps: DivesDeps;
  /** Each open dive's last new message, in the session or the thread, by session. */
  private readonly lastActive = new Map<string, number>();
  /** Sessions whose dive is being opened, so two clicks at once open one. */
  private readonly opening = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(deps: DivesDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private owner(): string {
    return this.deps.owners[0] ?? "";
  }

  /**
   * Dive in: opens the session's live conversation, over the dialog the click came from when `push`,
   * and brings it up to date. A live conversation the session already had, perhaps on another device, ends.
   */
  async clicked(e: {
    person: PersonRef;
    sessionId: string;
    trigger: Trigger;
    push: boolean;
  }): Promise<void> {
    if (!this.deps.owners.includes(e.person.id)) return;
    const person = this.owner();
    if (this.opening.has(e.sessionId)) return;
    this.opening.add(e.sessionId);
    try {
      const session = await this.deps.sessionOf(e.sessionId);
      if (session === null) {
        this.deps.log?.(`dives: ${e.sessionId} is in no project on this machine`);
        return;
      }
      const thread = await this.deps.messenger.openLive(
        e.trigger,
        { sessionId: e.sessionId, name: session.name },
        e.push,
      );
      const old = this.deps.threads.get(e.sessionId, person);
      if (old !== null) await this.end(old);
      const row: ThreadRow = {
        session_id: e.sessionId,
        person,
        channel: thread.channel,
        root: thread.root,
        project_dir: session.projectDir,
        mirrored_entry: null,
        pending_start: false,
        status_message: null,
        link: null,
      };
      this.deps.threads.insert(row);
      this.lastActive.set(e.sessionId, this.now());
      await this.deps.open(row);
    } finally {
      this.opening.delete(e.sessionId);
    }
  }

  /** The owner closed the modal: the dive ends, with nothing left to draw. */
  closed(e: { thread: ThreadRef }): void {
    const row = this.deps.threads.byRoot(e.thread.channel, e.thread.root);
    if (row === null) return;
    this.deps.threads.delete(row.session_id, row.person);
    this.lastActive.delete(row.session_id);
  }

  /** The dive whose root is `root` in `channel`, for an owner's message in it. */
  of(thread: { channel: string; root?: string }): ThreadRow | null {
    return thread.root === undefined ? null : this.deps.threads.byRoot(thread.channel, thread.root);
  }

  /** A new message in the session or its dive: the dive stays open another 30 minutes. */
  active(sessionId: string): void {
    if (this.lastActive.has(sessionId)) this.lastActive.set(sessionId, this.now());
  }

  /** Ends every dive idle for 30 minutes; one this run never saw counts from now. */
  async endIdle(): Promise<void> {
    for (const row of this.deps.threads.allThreads()) {
      const last = this.lastActive.get(row.session_id);
      if (last === undefined) this.lastActive.set(row.session_id, this.now());
      else if (this.now() - last >= DIVE_IDLE_MS) await this.end(row);
    }
  }

  /** At start: every dive the last run left open is ended. */
  async sweep(): Promise<void> {
    for (const row of this.deps.threads.allThreads()) await this.end(row);
  }

  /** Checks for idle dives every minute until `stop`. */
  start(): void {
    this.timer = setInterval(() => {
      void this.endIdle().catch((error: unknown) => {
        this.deps.log?.(`dives: ending idle dives: ${String(error)}`);
      });
    }, DIVE_CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /**
   * Ends a dive: the row goes first, so nothing posts in it any more, then its modal shows it ended.
   * A live thread from before modals is left as it is.
   */
  private async end(row: ThreadRow): Promise<void> {
    this.deps.threads.delete(row.session_id, row.person);
    this.lastActive.delete(row.session_id);
    if (row.channel === LIVE)
      await this.deps.messenger.endLive({ channel: row.channel, root: row.root });
  }
}
