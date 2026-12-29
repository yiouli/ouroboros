import { signedOutDm, worksAgainMessage } from "../../../lib/signed-out/signedOut.ts";
import { errorText } from "./common.ts";
import type { SupervisorDb } from "./SupervisorDb.ts";

/** How often, while signed out, a probe call checks whether Claude Code works again. */
export const PROBE_MS = 10 * 60_000;

/** The supervisor's message to a session whose turn failed while Claude Code was signed out. */
export const MISSED_TURN =
  "Claude Code was signed out on this machine, so your last turn failed before you could answer. " +
  "It works again now: answer the owner's latest messages above.";

/** The open `sent` row while Claude Code is signed out; the whole machine's, not a work's. */
const MACHINE_KEY = "machine";

export type SignInDeps = {
  db: SupervisorDb;
  /** The machine's name in the chat. */
  machine: string;
  postDm: (text: string) => Promise<{ channel: string; id: string }>;
  /**
   * Starts the session afresh with the supervisor's message. A session in a turn is left to it,
   * unless `stopTurn`.
   */
  resend: (sessionId: string, text: string, stopTurn: boolean) => Promise<unknown>;
  /** One cheap Claude call: true when it worked, false when the sign-in was refused, null otherwise. */
  probe: () => Promise<boolean | null>;
  log: (msg: string) => void;
  now?: () => number;
};

/**
 * Whether Claude Code is signed out on this machine (SV-R78 to SV-R80). The first call that fails
 * on the sign-in tells the owner in a direct message; the first that works again passes each
 * session that missed a message on, lets the waiting morning summary go out, and says so. The
 * open `signin` row records that the owner was told, so a restart while signed out sends nothing
 * new.
 */
export class SignIn {
  private readonly deps: SignInDeps;
  private signedOut: boolean;
  private lastTry: number;
  /** When a call last worked again after a lapse in this process; 0 before. */
  private workedAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: SignInDeps) {
    this.deps = deps;
    const row = deps.db.openSent("signin")[0];
    this.signedOut = row !== undefined;
    this.lastTry = row?.sent_at ?? 0;
  }

  /**
   * A call failed because Claude Code is signed out; `sessionId` is the session whose turn failed,
   * and `startedAt` when its process started. A process started before Claude Code worked again
   * keeps the sign-in it started with, so it starts afresh instead of opening a new lapse.
   */
  failed(sessionId?: string, startedAt?: number): Promise<void> {
    return this.serial(async () => {
      const { db } = this.deps;
      const now = this.now();
      if (sessionId !== undefined && startedAt !== undefined && startedAt < this.workedAt) {
        await this.resendTo(sessionId, true);
        return;
      }
      this.lastTry = now;
      if (sessionId !== undefined && !this.missed().some((m) => m.sessionId === sessionId))
        db.addOutbox("signin_session", JSON.stringify({ sessionId }), now);
      this.signedOut = true;
      if (db.hasOpenSent(MACHINE_KEY, "signin")) return;
      const text = signedOutDm(this.deps.machine);
      try {
        const at = await this.deps.postDm(text);
        db.addSent({
          workKey: MACHINE_KEY,
          kind: "signin",
          channel: at.channel,
          ts: at.id,
          sentAt: now,
          text,
        });
      } catch (error) {
        this.deps.log(`[Supervisor] couldn't say Claude Code is signed out: ${errorText(error)}`);
      }
    });
  }

  /**
   * A call worked: when Claude Code was signed out, it works again. `sessionId` is the session whose
   * turn went through, which needs no word of what it missed.
   */
  worked(sessionId?: string): Promise<void> {
    if (!this.signedOut) return Promise.resolve();
    return this.serial(async () => {
      if (!this.signedOut) return;
      const { db } = this.deps;
      this.signedOut = false;
      this.workedAt = this.now();
      const told = db.openSent("signin");
      for (const row of told) db.closeSent(row.id);
      const summaries = db.outbox("summary_sdlc");
      db.deferOutbox(
        summaries.map((r) => r.id),
        this.now(),
      );
      const missed = this.missed();
      db.removeOutbox(missed.map((m) => m.id));
      const others = missed.filter((m) => m.sessionId !== sessionId);
      for (const m of others) await this.resendTo(m.sessionId, false);
      // The owner never got the signed-out message, so there is nothing to take back.
      if (told.length === 0) return;
      const text = worksAgainMessage(this.deps.machine, {
        summary: summaries.length > 0,
        sessions: others.length,
      });
      try {
        await this.deps.postDm(text);
      } catch (error) {
        this.deps.log(`[Supervisor] couldn't say Claude Code works again: ${errorText(error)}`);
      }
    });
  }

  /** While signed out, a probe every {@link PROBE_MS} since the last call that tried. */
  async probeIfDue(): Promise<void> {
    if (!this.signedOut || this.now() - this.lastTry < PROBE_MS) return;
    this.lastTry = this.now();
    const works = await this.deps.probe();
    if (works === true) await this.worked();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.probeIfDue(), 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async resendTo(sessionId: string, stopTurn: boolean): Promise<void> {
    try {
      await this.deps.resend(sessionId, MISSED_TURN, stopTurn);
    } catch (error) {
      this.deps.log(
        `[Supervisor] couldn't pass a missed message on to ${sessionId}: ${errorText(error)}`,
      );
    }
  }

  private missed(): { id: number; sessionId: string }[] {
    return this.deps.db.outbox("signin_session").flatMap((row) => {
      const parsed: unknown = JSON.parse(row.json);
      const sessionId =
        typeof parsed === "object" && parsed !== null && "sessionId" in parsed
          ? parsed.sessionId
          : undefined;
      return typeof sessionId === "string" ? [{ id: row.id, sessionId }] : [];
    });
  }

  private serial(run: () => Promise<void>): Promise<void> {
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
