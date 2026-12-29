import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import type { BackgroundFacts } from "./backgroundWork.ts";
import { BATCH_MS, clockTime } from "./common.ts";
import { deliver, type DeliverDeps } from "./deliver.ts";
import type { SupervisorEvent } from "./events.ts";
import type { Snapshot } from "./Snapshot.ts";
import type { CheckReason, SupervisorDb } from "./SupervisorDb.ts";

const MINUTE = 60_000;

/** Every check opens with this, so the session and its channel never take it for the owner's words. */
const OPENING = "From the command center's supervisor, not the owner";

/**
 * The no-movement check, fixed text code fills in (supervisor design, Movement checks): the time it
 * was sent, the work's ticket (or the record's title when it has none), and when the work last
 * moved. A session no work record lists is asked about its own work.
 */
export const noMovementText = (sentAt: number, work: string | null, since: number): string => {
  const stalled =
    work === null
      ? `your work in this session has had no update since ${clockTime(since)}`
      : `your work on ${work} has had no update on its ticket, its pull requests or its ob work record since ${clockTime(since)}`;
  return `${OPENING}, at ${clockTime(sentAt)}: ${stalled}. In one short paragraph, say what you are doing, whether anything blocks you, and what you will do next. Then carry on.`;
};

/**
 * The stop nudge, fixed text code fills in (supervisor design, Movement checks; GH-1017): the time it
 * was sent, the work's ticket (or the session's title) and the stage it stopped at. It tells the build
 * to carry on, or to record what only the owner can clear; it judges nothing.
 */
export const stoppedText = (sentAt: number, work: string, stage: string): string =>
  `${OPENING}, at ${clockTime(sentAt)}: your work on ${work} stopped at its ${stage.replace(/_/g, " ")} stage, unfinished, and its work record holds no hard blocker. Carry on with it now. If something only the owner can do or approve stops you, or a question only the owner can answer, call work_block with what they do and why. Any other question is yours to decide: take the best option and carry on.`;

/**
 * The stale-record request, fixed text code fills in (GH-1040): the time, the work's ticket and what
 * the facts show. The build corrects its own record; the supervisor never changes it.
 */
export const staleRecordText = (sentAt: number, work: string, finding: string): string =>
  `${OPENING}, at ${clockTime(sentAt)}: your work record for ${work} looks out of date: ${finding}. Bring it up to date with your work tools (stage, tasks, criteria, pull requests and blockers) so it matches what happened. Then carry on with any work that is left, or stop if none is.`;

/** The most of a background command's text a check quotes. */
const COMMAND_CHARS = 300;

/**
 * The check about a session's background command, fixed text code fills in (GH-98). It names the task's
 * id, which tells that this command was asked about.
 */
export const backgroundText = (sentAt: number, task: BackgroundFacts): string => {
  const command =
    task.command === null ? "" : ` (\`${task.command.trim().slice(0, COMMAND_CHARS)}\`)`;
  const opening = `${OPENING}, at ${clockTime(sentAt)}: your background command ${task.id}${command}`;
  if (task.state === "stuck")
    return `${opening} can never end. It waits until pgrep finds nothing, and pgrep now finds only the wait's own command line. Stop it, check what it waited for, and carry on.`;
  const since =
    task.state === "quiet"
      ? `has only waited since ${clockTime(task.since)}, with nothing of its own running`
      : `has run since ${clockTime(task.startedAt)}`;
  return `${opening} ${since}. Check whether it is still worth waiting for. If not, stop it and carry on. If it is, say in one line what you wait for, and I won't ask about it again.`;
};

/** The no-work-record check, asked once per session. */
export const noRecordText = (sentAt: number): string =>
  `${OPENING}, at ${clockTime(sentAt)}: this session has no ob work record. Record your work with the ob command your task fits, such as /ob:build for a change or /ob:fix for a bug. If your task needs none, say in one line what you are doing. Then carry on.`;

/**
 * A session's answer to a check: its first assistant text after the user entry or the
 * `queued_command` attachment whose text equals the check's, or null before it answers.
 */
export const answerAfter = (
  entries: readonly MirrorEntry[],
  text: string,
): { text: string; at: number | undefined } | null => {
  // Sent between sessions, the check is a peer entry; written by an older command center, a user
  // entry between turns or a queued message mid-turn.
  const asked = entries.findLastIndex(
    (e) => e.kind !== "reply" && e.kind !== "other" && e.text.includes(text.trim()),
  );
  if (asked < 0) return null;
  const reply = entries.slice(asked + 1).find((e) => e.kind === "reply");
  return reply?.kind === "reply" ? { text: reply.text, at: reply.at } : null;
};

/** What the checks tell the reports: an answer read, or a check the runner couldn't deliver. */
export type CheckNotice =
  | { kind: "answered"; checkId: number }
  | { kind: "undelivered"; checkId: number; why: string };

export type ChecksDeps = DeliverDeps & {
  db: SupervisorDb;
  /** The session's transcript entries, from the end of its transcript in the index. */
  entries: (sessionId: string) => readonly MirrorEntry[] | Promise<readonly MirrorEntry[]>;
};

/**
 * Movement checks (supervisor design, Movement checks): the supervisor asks a session the runner's
 * own process runs how things stand, after no movement for `stall_hours` and when no work record
 * lists it, with fixed text sent through the runner; it reads each answer from the transcript.
 */
export class Checks {
  private readonly deps: ChecksDeps;

  constructor(deps: ChecksDeps) {
    this.deps = deps;
  }

  /**
   * Reads the answer of each delivered check still waiting for one; an answer restarts the stall
   * clock. A check stops being read `answer_minutes` and one batch after it was sent: by then no
   * answer was raised for it and its report went out.
   */
  async readAnswers(now: number, answerMinutes: number): Promise<CheckNotice[]> {
    const { db } = this.deps;
    const out: CheckNotice[] = [];
    const bySession = new Map<string, readonly MirrorEntry[]>();
    const readFrom = now - answerMinutes * MINUTE - BATCH_MS;
    for (const c of db.unansweredChecks()) {
      if (c.sent_at !== null && c.sent_at < readFrom) continue;
      let entries = bySession.get(c.session_id);
      if (entries === undefined) {
        try {
          entries = await this.deps.entries(c.session_id);
        } catch {
          entries = [];
        }
        bySession.set(c.session_id, entries);
      }
      const answer = answerAfter(entries, c.text);
      if (answer === null) continue;
      db.answer(c.id, answer.text, now);
      out.push({ kind: "answered", checkId: c.id });
    }
    return out;
  }

  /** The session's last reply, for a report that it didn't answer. */
  async lastReply(sessionId: string): Promise<string | null> {
    try {
      const reply = (await this.deps.entries(sessionId)).findLast((e) => e.kind === "reply");
      return reply?.kind === "reply" ? reply.text : null;
    } catch {
      return null;
    }
  }

  /**
   * Records and sends the checks the events raise. A check goes only to a session the runner's
   * process runs; when the runner finds none after all, nothing was written and no check is kept,
   * so the event can be raised again. A check the runner couldn't deliver is a notice.
   */
  async raise(
    events: readonly SupervisorEvent[],
    snapshot: Snapshot,
    now: number,
  ): Promise<CheckNotice[]> {
    const out: CheckNotice[] = [];
    for (const e of events) {
      if (e.kind === "stopped") {
        const s = snapshot.sessions[e.sessionId];
        const w = s === undefined || s.workId === null ? undefined : snapshot.work[s.workId];
        if (s === undefined || w === undefined) continue;
        const text = stoppedText(now, w.ticket ?? s.title, w.stage);
        const notice = await this.send(s.id, w.id, "stopped", text, now, true);
        if (notice !== null) out.push(notice);
        continue;
      }
      if (e.kind === "stale_record") {
        const s = snapshot.sessions[e.sessionId];
        const w = s === undefined || s.workId === null ? undefined : snapshot.work[s.workId];
        if (s === undefined || w === undefined) continue;
        const text = staleRecordText(now, w.ticket ?? s.title, e.finding);
        const notice = await this.send(s.id, w.id, "stale_record", text, now, true);
        if (notice !== null) out.push(notice);
        continue;
      }
      if (e.kind === "background") {
        const workId = snapshot.sessions[e.sessionId]?.workId ?? null;
        const text = backgroundText(now, e.task);
        const notice = await this.send(e.sessionId, workId, e.reason, text, now);
        if (notice !== null) out.push(notice);
        continue;
      }
      if (e.kind !== "no_movement" && e.kind !== "no_record") continue;
      const s = snapshot.sessions[e.sessionId];
      if (s === undefined || s.process === null) continue;
      const w = s.workId === null ? undefined : snapshot.work[s.workId];
      const reason: CheckReason = e.kind;
      const text =
        e.kind === "no_movement"
          ? noMovementText(now, w === undefined ? null : (w.ticket ?? s.title), e.since)
          : noRecordText(now);
      const notice = await this.send(s.id, w?.id ?? null, reason, text, now);
      if (notice !== null) out.push(notice);
    }
    return out;
  }

  private async send(
    sessionId: string,
    workId: string | null,
    reason: CheckReason,
    text: string,
    now: number,
    resume = false,
  ): Promise<CheckNotice | null> {
    const { db } = this.deps;
    const id = db.addCheck({ sessionId, workId, reason, text, dueAt: now });
    const delivery = await deliver(this.deps, sessionId, text, resume);
    if (delivery === "not_running") {
      db.removeCheck(id);
      return null;
    }
    if (delivery === "sent" || delivery === "queued") {
      db.markSent(id, now, "delivered");
      return null;
    }
    if ("failed" in delivery) {
      const why = `the command center couldn't deliver it: ${delivery.failed}`;
      db.markSent(id, now, `failed: ${delivery.failed}`);
      this.deps.log(`[Supervisor] check ${id} for session ${sessionId} failed: ${why}`);
      return { kind: "undelivered", checkId: id, why };
    }
    db.markSent(id, now, "held_elsewhere");
    return { kind: "undelivered", checkId: id, why: delivery.held_elsewhere };
  }
}
