import type { CheckNotice, Checks } from "./Checks.ts";
import {
  describeEvent,
  diff,
  movedSince,
  pieces,
  type SupervisorEvent,
  withChecksRead,
} from "./events.ts";
import type { SupervisorSettings } from "./settings.ts";
import { EMPTY_SNAPSHOT, keyOf, type Snapshot, type WorkKey } from "./Snapshot.ts";
import type { SupervisorDb } from "./SupervisorDb.ts";

/** How often the supervisor collects a snapshot (supervisor design, "Work facts"). */
export const SNAPSHOT_MS = 60_000;

export type SupervisorDeps = {
  collector: { collect: (prev: Snapshot) => Promise<Snapshot> };
  db: SupervisorDb;
  /** Read at every snapshot, so an edit to supervisor.yaml, `enabled` included, applies without a restart. */
  settings: () => SupervisorSettings;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  /** Sends movement checks and reads their answers; without it, checks are only recorded. */
  checks?: Pick<Checks, "readAnswers" | "raise">;
  /** Tells the owner (Reports); given every snapshot's events, none included, so held batches go out. */
  reports?: {
    handle: (
      events: readonly SupervisorEvent[],
      snapshot: Snapshot,
      notices?: readonly CheckNotice[],
    ) => Promise<void>;
  };
  /** The owner's threads: answers to the owner's questions that sessions gave, and those they didn't. */
  owner?: {
    handle: (events: readonly SupervisorEvent[], notices: readonly CheckNotice[]) => Promise<void>;
  };
  /** The project manager (GH-1017): reads the same snapshots to keep the builds' decisions recorded. */
  projectManager?: { observe: (prev: Snapshot, next: Snapshot) => void };
  intervalMs?: number;
};

/**
 * The supervisor's loop: every minute it collects a snapshot, reads the answers to its checks (so
 * an answer counts as movement before the comparison), compares the snapshot with the last one
 * (the stored one after a start), sends the checks it raises, stores the new snapshot, logs each
 * event and hands the events and the checks' notices to the reports, which run on their own so a
 * slow writer call never holds up the next snapshot.
 */
export class Supervisor {
  private readonly deps: SupervisorDeps;
  private prev: Snapshot | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private off = false;

  constructor(deps: SupervisorDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? SNAPSHOT_MS);
    // The first snapshot waits a whole interval, so the terminal poll has said which sessions other programs run.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One snapshot and its events; none while the last is still running or the settings turn it off. */
  async tick(): Promise<SupervisorEvent[]> {
    if (this.busy) return [];
    const { db, log } = this.deps;
    const settings = this.deps.settings();
    if (!settings.enabled) {
      if (!this.off) log.info("[Supervisor] off: supervisor.yaml sets enabled: false");
      this.off = true;
      return [];
    }
    if (this.off) log.info("[Supervisor] on: supervisor.yaml sets enabled: true");
    this.off = false;
    this.busy = true;
    try {
      const prev = this.prev ?? db.loadSnapshot() ?? EMPTY_SNAPSHOT;
      const next = await this.deps.collector.collect(prev);
      const checks = this.deps.checks;
      // Answers first, so an answered check is neither movement missed nor a no-answer raised.
      const notices: CheckNotice[] =
        (await checks?.readAnswers(next.at, settings.answerMinutes)) ?? [];
      const events = diff(prev, next, next.at, settings, withChecksRead(db));
      if (checks !== undefined) notices.push(...(await checks.raise(events, next, next.at)));
      else
        for (const e of events) {
          // With no movement checks, a check is only recorded (sent_at null), so it isn't raised again.
          if (e.kind === "no_movement")
            db.addCheck({
              sessionId: e.sessionId,
              workId: e.key.startsWith("work:") ? e.key.slice("work:".length) : null,
              reason: "no_movement",
              text: "",
              dueAt: next.at,
            });
          if (e.kind === "no_record")
            db.addCheck({
              sessionId: e.sessionId,
              workId: null,
              reason: "no_record",
              text: "",
              dueAt: next.at,
            });
        }
      const all = pieces(next);
      const records = withChecksRead(db);
      db.saveSnapshot(next, (key) => movedSince(next, pieceOf(next, key), records, all));
      for (const [dir, error] of Object.entries(next.obErrors))
        if (prev.obErrors[dir] !== error)
          log.warn(`[Supervisor] ob can't read the work records in ${dir}: ${error}`);
      for (const e of events) log.info(`[Supervisor] ${describeEvent(e)}`);
      this.deps.projectManager?.observe(prev, next);
      void this.deps.reports
        ?.handle(events, next, notices)
        .catch((error: unknown) =>
          log.warn(
            `[Supervisor] reports failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      void this.deps.owner
        ?.handle(events, notices)
        .catch((error: unknown) =>
          log.warn(
            `[Supervisor] answering the owner's threads failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      this.prev = next;
      return events;
    } catch (error) {
      log.warn(
        `[Supervisor] snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    } finally {
      this.busy = false;
    }
  }
}

/** The piece of work a snapshot row belongs to: a session's is the work it is reported under. */
const pieceOf = (snapshot: Snapshot, key: string): WorkKey => {
  if (key.startsWith("work:")) return `work:${key.slice("work:".length)}`;
  const id = key.slice("session:".length);
  const s = snapshot.sessions[id];
  return s === undefined ? `session:${id}` : keyOf(s);
};
