import type { Messenger } from "@pixie/command-center-relay";
import type { ExitReason } from "../../runner/SessionRunner.ts";
import {
  conversationOf,
  type Conversations,
  type Inbox,
  type QueuedMessage,
  type Requests,
  type Turns,
} from "../ChatDb.ts";
import { closeCopies } from "./Approvals.ts";
import { undeliveredReason } from "./DeliveryRouter.ts";
import type { StatusLine } from "./StatusLine.ts";

const RESTARTED = "the command center restarted";
const QUEUED_RESTARTED =
  "The command center restarted before this message's turn started. Send it again.";
const QUEUED_EXITED =
  "The session's process ended before this message's turn started. Send it again.";
const REQUEST_RESTARTED = "The command center restarted before anyone answered.";

/** What an `exited` event says about a turn it may have cut off. */
export type TurnExit = {
  sessionId: string;
  code: number | null;
  signal: string | null;
  reason: ExitReason;
  inTurn: boolean;
  /** Why a resume the caller already had an answer for never started (design §13.2). */
  error?: { kind: Parameters<typeof undeliveredReason>[1]["kind"]; detail: string } | undefined;
};

/** The reason a notice gives, in plain words (design §11.7). */
const reasonText = (e: TurnExit): string =>
  e.reason === "service_stopping"
    ? RESTARTED
    : e.signal !== null
      ? `the session's process was killed by ${e.signal}`
      : `the session's process exited with code ${e.code ?? "unknown"}`;

/**
 * Turns a stop cut off (design §11.7). Each runner turn is recorded while it runs; a process that
 * ends mid-turn, other than by a stop the web app asked for, leaves the session cut off, and each
 * of its threads gets one notice and an interrupted status line. What a stop that ran no code left
 * open is found again at the next start: cut-off turns, messages still queued behind a turn, and
 * requests nobody answered.
 */
export class Interruptions {
  private readonly messenger: Messenger;
  private readonly threads: Conversations;
  private readonly status: StatusLine;
  private readonly turns: Turns;
  private readonly inbox: Inbox;
  private readonly requests: Requests;
  /** Whether this service's runner runs the session now; its turns are never swept. */
  private readonly running: (sessionId: string) => boolean;
  /** Open turns the start sweep found under a process `claude agents` still listed. */
  private readonly leftAlone = new Set<string>();

  constructor(deps: {
    messenger: Messenger;
    threads: Conversations;
    status: StatusLine;
    turns: Turns;
    inbox: Inbox;
    requests: Requests;
    running: (sessionId: string) => boolean;
  }) {
    this.messenger = deps.messenger;
    this.threads = deps.threads;
    this.status = deps.status;
    this.turns = deps.turns;
    this.running = deps.running;
    this.inbox = deps.inbox;
    this.requests = deps.requests;
  }

  turnStarted(e: { sessionId: string; pid: number; at: number }): void {
    this.leftAlone.delete(e.sessionId);
    this.turns.open(e.sessionId, e.pid, e.at);
    this.turns.clearCutOff(e.sessionId);
  }

  turnEnded(e: { sessionId: string }): void {
    this.turns.close(e.sessionId);
  }

  async exited(e: TurnExit): Promise<void> {
    if (e.reason === "stopped" || !e.inTurn) this.turns.close(e.sessionId);
    else await this.cutOff(e.sessionId, reasonText(e));
    // A close the runner planned hands what waits to the resumed process; otherwise it went with this one.
    if (e.reason === "closed") return;
    const reason = e.error === undefined ? QUEUED_EXITED : undeliveredReason(e.sessionId, e.error);
    // A message waiting on a take-over question was never handed to this process.
    for (const m of this.inbox.queuedFor(e.sessionId))
      if (m.takeover !== true) await this.undelivered(m, reason);
  }

  /**
   * At start: every open turn no process runs was cut off by the stop, and every cut-off thread
   * still missing its notice gets it. A turn `claude agents` lists is left for `recheck`, and one
   * this service's runner already runs, started before the first connect, is its own.
   */
  async sweep(listed: ReadonlySet<string>): Promise<void> {
    for (const turn of this.turns.openTurns()) {
      if (this.running(turn.session_id)) continue;
      if (listed.has(turn.session_id)) this.leftAlone.add(turn.session_id);
      else await this.cutOff(turn.session_id, RESTARTED);
    }
    for (const row of this.turns.cutOffs()) await this.notify(row.session_id, row.reason);
    // A message waiting on a take-over question gets that question's own reply (design "Delivery").
    for (const m of this.inbox.allQueued())
      if (m.takeover !== true && !this.running(m.session_id))
        await this.undelivered(m, QUEUED_RESTARTED);
    for (const request of this.requests.all()) {
      if (this.running(request.session_id)) continue;
      const taken = this.requests.take(request.request_id);
      if (taken !== null) await closeCopies(this.messenger, taken, REQUEST_RESTARTED);
    }
  }

  /** A conversation just followed gets the notice of a cut-off turn it missed (design §11.3). */
  async owed(sessionId: string): Promise<void> {
    const row = this.turns.cutOffs().find((r) => r.session_id === sessionId);
    if (row !== undefined) await this.notify(sessionId, row.reason);
  }

  private async undelivered(m: QueuedMessage, reason: string): Promise<void> {
    await this.messenger.markUndelivered(
      { channel: m.channel, id: m.message_id },
      conversationOf(m),
      reason,
    );
    this.inbox.deleteQueued(m.message_id);
  }

  /**
   * On each `claude agents` poll: a turn the sweep left alone whose process is gone was cut off.
   * Only those: this service's own turns are reported by the runner.
   */
  async recheck(listed: ReadonlySet<string>): Promise<void> {
    for (const sessionId of this.leftAlone) {
      if (listed.has(sessionId)) continue;
      this.leftAlone.delete(sessionId);
      await this.cutOff(sessionId, RESTARTED);
    }
  }

  private async cutOff(sessionId: string, reason: string): Promise<void> {
    this.leftAlone.delete(sessionId);
    this.turns.cutOff(sessionId, Date.now(), reason);
    await this.notify(sessionId, reason);
  }

  /** Posts the notice in each thread that lacks it, marking each as it goes, then sets the lines. */
  private async notify(sessionId: string, reason: string): Promise<void> {
    const noticed = new Set(
      this.turns.cutOffs().find((row) => row.session_id === sessionId)?.noticed ?? [],
    );
    for (const row of this.threads.forSession(sessionId)) {
      if (noticed.has(row.person)) continue;
      await this.messenger.post(conversationOf(row), {
        kind: "notice",
        text: `This turn was cut off: ${reason}. Work in progress may be lost. Your next message continues the session.`,
      });
      this.turns.markNoticed(sessionId, row.person);
      this.status.posted(row);
    }
    await this.status.changed(sessionId);
  }
}
