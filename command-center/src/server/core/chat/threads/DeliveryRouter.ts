import type {
  IncomingMessage,
  MessageRef,
  Messenger,
  PersonRef,
} from "@pixie/command-center-relay";
import {
  type Conversations,
  conversationOf,
  type Inbox,
  type QueuedMessage,
  type TakeoverPrompts,
  type Threads,
  type ThreadRow,
} from "../ChatDb.ts";
import type { StatusLine } from "./StatusLine.ts";

/** What the runner can say about a message sent to a session. */
export type SendOutcome =
  | "sent"
  | "queued"
  | {
      held_elsewhere: {
        where: "terminal" | "background";
        pid: number | null;
        shortId: string;
      };
    }
  | {
      error: "busy_elsewhere" | "resume_failed" | "folder_missing" | "takeover_failed";
      detail: string;
    };

type RouterError = Extract<SendOutcome, { error: string }>;

export type RouterDeps = {
  messenger: Messenger;
  /** Where a delivered message is recorded, so the mirror doesn't post it back (design §11.2), and the dives. */
  threads: Pick<Conversations, "recordDelivery"> & Pick<Threads, "byRoot">;
  inbox: Inbox;
  status: StatusLine;
  owners: readonly string[];
  /** The runner's send, resuming the session in its folder when no process runs it. */
  send: (sessionId: string, text: string) => Promise<SendOutcome>;
  /** Each session's open take-over question (design "Delivery"). */
  prompts: TakeoverPrompts;
  /** The runner's take-over: stops the process another program runs the session in; rejects with a runner error. */
  takeOver: (sessionId: string) => Promise<void>;
  /** The take-over step shared with the supervisor's messages: stops the other process only when it is idle. */
  takeOverIdle: (sessionId: string) => Promise<"free" | "taken_over" | { mid_turn: unknown }>;
  /** Why a message the runner answered "queued" for waits. */
  waitsFor: (sessionId: string) => "restart" | "rename" | "slot";
  /** Whether the runner's process for the session is mid-turn, so a message waits behind it. */
  inTurn: (sessionId: string) => boolean;
  /**
   * Told how a take-over question ended, for the owner's words outside a dive that wait on it
   * ({@link DeliveryRouter.askTakeOver}).
   */
  answered?: (sessionId: string, outcome: "taken_over" | "cancelled" | "failed") => Promise<void>;
  now?: () => number;
};

const MOVED = "This conversation is closed. Dive in to the session and send it again.";

const REASONS: Record<RouterError["error"], string> = {
  resume_failed: "The session could not be resumed",
  folder_missing: "The session's folder is gone",
  busy_elsewhere: "The session is open in another process",
  takeover_failed: "The session couldn't be taken over",
};

/** The status line while a message waits, for each reason the runner gives (CC-40). */
const WAITING = { slot: "queued", restart: "restarting", rename: "renaming" } as const;

const ONLY_OWNERS = "Only owners can take over sessions.";
const EXPIRED = "This question has expired.";
const CANCELLED = "You cancelled the take-over, so the session keeps running where it is.";
const RESTARTED = "The command center restarted before the take-over was confirmed. Send it again.";

/**
 * Why a message didn't reach its session, as its channel says it: at `send`, or when a resume the
 * caller already had an answer for failed later (design "Delivery" steps 2 and 3).
 */
export const undeliveredReason = (
  _sessionId: string,
  error: { kind: RouterError["error"]; detail: string },
): string => `${REASONS[error.kind]}: ${error.detail}`;

/** A runner error's detail, or the error itself as text. */
const detailOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "detail" in error
    ? String(error.detail)
    : String(error);

/**
 * Delivers an owner's message in a chat thread to its session wherever it runs (design
 * "Delivery"), always as typed input (CC-41): the next turn of a running process, a resume in the
 * session's folder, or, while another program runs it, a resume once that program is stopped:
 * at once when it is idle, after the owner confirms when it is mid-turn (CC-30).
 */
export class DeliveryRouter {
  private readonly deps: RouterDeps;
  /** Sessions whose take-over question is being posted, so two messages ask once. */
  private readonly asking = new Set<string>();

  constructor(deps: RouterDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * An owner's reply under a dive's root goes to the dive's session (quiet-slack design, "Dive
   * in"); the owner's other direct messages go to the supervisor and never get here.
   */
  async route(m: IncomingMessage): Promise<"delivered" | "queued" | "undelivered" | "ignored"> {
    const dive =
      m.thread.root === undefined
        ? null
        : this.deps.threads.byRoot(m.thread.channel, m.thread.root);
    if (dive === null || !this.deps.owners.includes(m.person.id)) return "ignored";
    if (!this.deps.inbox.markHandled(m.at.id, dive.session_id, "routed", this.now()))
      return "ignored";
    return this.deliver(dive, m);
  }

  private async deliver(
    row: Pick<ThreadRow, "session_id">,
    m: Pick<IncomingMessage, "at" | "thread" | "text">,
    tookOver = false,
  ): Promise<"delivered" | "queued" | "undelivered"> {
    const behind = this.deps.inTurn(row.session_id);
    // Kept from before the runner has it until its own turn starts, so a stop that catches it
    // anywhere in between can say so (design §11.4).
    this.deps.inbox.addQueued({
      message_id: m.at.id,
      session_id: row.session_id,
      channel: m.thread.channel,
      root: m.thread.root ?? "",
      queued_at: this.now(),
    });
    const outcome = await this.deps.send(row.session_id, m.text).catch((error: unknown) => {
      this.deps.inbox.deleteQueued(m.at.id);
      throw error;
    });
    if (typeof outcome === "object" && "held_elsewhere" in outcome) {
      // An idle process elsewhere is taken over without asking (CC-39), and the message sent again.
      if (!tookOver) {
        const step = await this.takeOverIdle(row.session_id, m);
        if (step === "undelivered") return step;
        if (step === "taken_over") {
          this.deps.inbox.deleteQueued(m.at.id);
          return this.deliver(row, m, true);
        }
      }
      // Nothing was written: the message waits on the owner's take-over question, with its text.
      this.deps.inbox.holdForTakeOver(m.at.id, m.text);
      await this.deps.status.override(row.session_id, "awaiting_takeover");
      await this.ask(row.session_id, m.thread, outcome.held_elsewhere.where);
      return "queued";
    }
    const waits = outcome === "queued" || (outcome === "sent" && behind);
    if (!waits) this.deps.inbox.deleteQueued(m.at.id);
    if (outcome === "sent" || outcome === "queued") {
      this.deps.threads.recordDelivery(row.session_id, m.text, this.now());
      if (outcome === "queued")
        await this.deps.status.override(
          row.session_id,
          WAITING[this.deps.waitsFor(row.session_id)],
        );
      return outcome === "sent" ? "delivered" : "queued";
    }
    await this.deps.messenger.markUndelivered(
      m.at,
      m.thread,
      undeliveredReason(row.session_id, { kind: outcome.error, detail: outcome.detail }),
    );
    return "undelivered";
  }

  /**
   * The shared take-over step for a message to a session another process runs (GH-59-D5), saying
   * meanwhile that the session is being taken over: `taken_over` once nothing else runs it,
   * `mid_turn` for the question, or `undelivered` with the reason when the stop failed.
   */
  private async takeOverIdle(
    sessionId: string,
    m: Pick<IncomingMessage, "at" | "thread">,
  ): Promise<"taken_over" | "mid_turn" | "undelivered"> {
    await this.deps.status.override(sessionId, "taking_over");
    try {
      return typeof (await this.deps.takeOverIdle(sessionId)) === "object"
        ? "mid_turn"
        : "taken_over";
    } catch (error) {
      this.deps.inbox.deleteQueued(m.at.id);
      await this.deps.messenger.markUndelivered(
        m.at,
        m.thread,
        undeliveredReason(sessionId, { kind: "takeover_failed", detail: detailOf(error) }),
      );
      return "undelivered";
    } finally {
      await this.deps.status.override(sessionId, null);
    }
  }

  /**
   * The take-over question for the owner's words outside a dive, such as a reply in a build's
   * thread, to a session mid-turn in another process (CC-30): one question per session, its answer
   * going to `answered`.
   */
  async askTakeOver(
    sessionId: string,
    thread: IncomingMessage["thread"],
    where: "terminal" | "background",
  ): Promise<void> {
    await this.deps.status.override(sessionId, "awaiting_takeover");
    await this.ask(sessionId, thread, where);
  }

  /** Posts the session's take-over question, unless one is open or being posted. */
  private async ask(
    sessionId: string,
    thread: IncomingMessage["thread"],
    where: "terminal" | "background",
  ): Promise<void> {
    if (this.asking.has(sessionId) || this.deps.prompts.get(sessionId) !== null) return;
    this.asking.add(sessionId);
    try {
      const at = await this.deps.messenger.askTakeOver(thread, { sessionId, where });
      this.deps.prompts.put(sessionId, at, this.now());
    } finally {
      this.asking.delete(sessionId);
    }
  }

  /**
   * Stop it and send, or Cancel, on a take-over question (design "Delivery" step 2). Only an
   * owner's click on the session's open question acts; a click on one that is no longer open
   * edits it to say it expired and stops nothing.
   */
  async takeOverAnswered(e: {
    person: PersonRef;
    sessionId: string;
    at: MessageRef;
    confirm: boolean;
  }): Promise<void> {
    const where = { id: e.at.channel };
    if (!this.deps.owners.includes(e.person.id)) {
      await this.deps.messenger.tellOnly(e.person, where, ONLY_OWNERS);
      return;
    }
    const open = this.deps.prompts.get(e.sessionId);
    if (open === null || open.id !== e.at.id || this.deps.prompts.take(e.sessionId) === null) {
      await this.deps.messenger.updateTakeOver(e.at, "expired");
      await this.deps.messenger.tellOnly(e.person, where, EXPIRED);
      return;
    }
    const waiting = this.deps.inbox.takeoverFor(e.sessionId);
    if (!e.confirm) {
      for (const m of waiting) await this.undelivered(m, CANCELLED);
      await this.deps.messenger.updateTakeOver(e.at, "cancelled");
      await this.deps.status.override(e.sessionId, null);
      await this.deps.answered?.(e.sessionId, "cancelled");
      return;
    }
    try {
      await this.deps.takeOver(e.sessionId);
    } catch (error) {
      const reason = undeliveredReason(e.sessionId, {
        kind: "takeover_failed",
        detail: detailOf(error),
      });
      for (const m of waiting) await this.undelivered(m, reason);
      await this.deps.messenger.updateTakeOver(e.at, "failed");
      await this.deps.status.override(e.sessionId, null);
      await this.deps.answered?.(e.sessionId, "failed");
      return;
    }
    await this.deps.status.override(e.sessionId, null);
    // Step 1 again for each, oldest first, now that nothing else runs the session.
    for (const m of waiting) {
      this.deps.inbox.releaseTakeOver(m.message_id);
      await this.deliver(
        { session_id: m.session_id },
        {
          at: { channel: m.channel, id: m.message_id },
          thread: conversationOf(m),
          text: m.text ?? "",
        },
      );
    }
    await this.deps.messenger.updateTakeOver(e.at, "taken_over");
    await this.deps.answered?.(e.sessionId, "taken_over");
  }

  /**
   * Run once at start, before the start-up sweep of "Interruptions": each question an earlier run
   * left open expires, and the messages waiting on it are marked undelivered once.
   */
  async abandonTakeovers(): Promise<void> {
    for (const { sessionId } of this.deps.prompts.all()) {
      const at = this.deps.prompts.take(sessionId);
      if (at === null) continue;
      for (const m of this.deps.inbox.takeoverFor(sessionId)) await this.undelivered(m, RESTARTED);
      await this.deps.messenger.updateTakeOver(at, "expired");
    }
    // A message left waiting with no question, as when the post failed, gets the same reply.
    for (const m of this.deps.inbox.allQueued())
      if (m.takeover === true) await this.undelivered(m, RESTARTED);
  }

  private async undelivered(m: QueuedMessage, reason: string): Promise<void> {
    this.deps.inbox.deleteQueued(m.message_id);
    await this.deps.messenger.markUndelivered(
      { channel: m.channel, id: m.message_id },
      conversationOf(m),
      reason,
    );
  }

  /** A queued message's turn started: the status line shows the session's own status again. */
  turnStarted(sessionId: string): Promise<void> {
    return this.deps.status.override(sessionId, null);
  }

  /** Claude Code took the session's oldest queued message: it is no longer waiting. */
  queuedTaken(sessionId: string): void {
    this.deps.inbox.dropOldestQueued(sessionId);
  }

  /**
   * Run once at start: each message an earlier build held for a terminal goes the way a new one
   * would, oldest first, and its record is deleted (design §11.4).
   */
  async drainPending(): Promise<void> {
    const pending = this.deps.inbox
      .pendingSessions()
      .flatMap((sessionId) => this.deps.inbox.pendingFor(sessionId))
      .toSorted((a, b) => a.sent_at - b.sent_at);
    for (const p of pending) {
      this.deps.inbox.deletePending([p.message_id]);
      const row = p.root === "" ? null : this.deps.threads.byRoot(p.channel, p.root);
      const at = { channel: p.channel, id: p.message_id };
      const thread = conversationOf(p);
      if (row === null) {
        await this.deps.messenger.markUndelivered(at, thread, MOVED);
        continue;
      }
      await this.deliver(row, { at, thread, text: p.text });
    }
  }
}
