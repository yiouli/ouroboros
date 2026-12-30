import type { BackgroundFacts } from "./backgroundWork.ts";
import { isWorkKey, lastActive } from "./common.ts";
import type { SupervisorSettings } from "./settings.ts";
import {
  type Blocker,
  blockerText,
  inProgress,
  keyOf,
  ms,
  openBlockers,
  type SessionFacts,
  type Snapshot,
  STAGES,
  type Stage,
  type WorkFacts,
  type WorkKey,
} from "./Snapshot.ts";
import type { CheckRow, SupervisorDb } from "./SupervisorDb.ts";

export type { WorkKey } from "./Snapshot.ts";

/** A blocker the supervisor sees itself (supervisor design, Updates). */
export type BlockerCause = "waiting" | "cannot_resume";

/** What the supervisor raises from two snapshots (supervisor design, "Events"). */
export type SupervisorEvent =
  /** A build first seen: its root opens its thread in the owner's direct messages. */
  | { kind: "root"; key: WorkKey }
  /**
   * The build recorded its understanding, its criteria or a design for the first time: the owner
   * checks it while the build goes on. Its cause is `recorded:<what>`, or `recorded:design:<url>`.
   */
  | { kind: "recorded"; key: WorkKey; what: Recorded; link: string | null }
  /**
   * The build recorded its understanding, criteria or tasks again with a new value: the owner
   * accepts the change while the build goes on with it. Its cause is `changed:<field>:<hash of after>`.
   */
  | { kind: "changed"; key: WorkKey; field: Changed; before: string; after: string }
  /** The build's stage became delivered: the owner checks each criterion. Its cause is `delivered`. */
  | { kind: "delivered"; key: WorkKey }
  /** A pull request of the build went ready: the owner reviews it. Its cause is `pr:<url>`. */
  | { kind: "review"; key: WorkKey; url: string }
  /** A blocker the build recorded opened: the owner clears it. Its cause is `need:<opened_at>`. */
  | { kind: "need"; key: WorkKey; blocker: Blocker }
  | {
      kind: "blocker";
      key: WorkKey;
      cause: BlockerCause;
      lastMessage: string;
    }
  /** Nothing blocks it: the supervisor resumes it with a nudge. */
  | { kind: "stopped"; key: WorkKey; sessionId: string }
  | {
      kind: "milestone";
      key: WorkKey;
      milestone: Milestone;
      of: number | null;
      link: string | null;
      /** What the milestone reports, such as the requirements or the criteria, from the record. */
      detail: string | null;
    }
  /**
   * The build stopped on blockers: none of its sessions works and something only the owner clears
   * stops it. Its cause is `halted:<at>`, so each stop gets its own reply.
   */
  | { kind: "halted"; key: WorkKey; at: number }
  /** A review, blocker or stop ended: its message closes. `cause` as in `sent.cause`. */
  | { kind: "closed"; key: WorkKey; cause: string }
  | { kind: "no_movement"; key: WorkKey; sessionId: string; since: number }
  /** A session whose turn ended has a background command to check on (GH-98): one that can't end, or one open for long. */
  | {
      kind: "background";
      key: WorkKey;
      sessionId: string;
      reason: "background_stuck" | "background_open";
      task: BackgroundFacts;
    }
  /** An owner's question the session didn't answer. */
  | { kind: "no_answer"; key: WorkKey; checkId: number }
  | { kind: "no_record"; sessionId: string }
  /**
   * The build's work record is clearly out of date (GH-1040): the supervisor asks the build's session
   * to correct it, and never changes the record itself. `finding` says what the facts show.
   */
  | { kind: "stale_record"; key: WorkKey; sessionId: string; finding: string }
  | { kind: "morning" };

export type Milestone = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type Recorded = "understanding" | "criteria" | "design";
export type Changed = "requirements" | "criteria" | "tasks";

/** The stored checks and sent messages the rules read; `diff` writes nothing. */
export type SupervisorRecords = Pick<
  SupervisorDb,
  "checksOf" | "unansweredChecks" | "hasOpenSent" | "hasOpenCause" | "openSent"
>;

/**
 * The records with every check read in one query, for one snapshot's rules, which ask for each
 * session's checks. Checks added after it was made are not in it.
 */
export const withChecksRead = (
  db: SupervisorRecords & Pick<SupervisorDb, "allChecks">,
): SupervisorRecords => {
  const bySession = new Map<string, CheckRow[]>();
  for (const c of db.allChecks())
    bySession.set(c.session_id, [...(bySession.get(c.session_id) ?? []), c]);
  return {
    checksOf: (sessionId) => bySession.get(sessionId) ?? [],
    unansweredChecks: () => db.unansweredChecks(),
    hasOpenSent: (workKey, kind) => db.hasOpenSent(workKey, kind),
    hasOpenCause: (workKey, cause) => db.hasOpenCause(workKey, cause),
    openSent: (kind) => db.openSent(kind),
  };
};

type Rule = {
  prev: Snapshot;
  next: Snapshot;
  now: number;
  settings: SupervisorSettings;
  db: SupervisorRecords;
  /** The next snapshot's pieces of work, built once for every rule. */
  all: Map<WorkKey, Piece>;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A session no process has run this long after it left working has stopped: two snapshots in a row found no process, so one missed reading of a running session doesn't count (GH-1123). */
const STOPPED_MS = 2 * MINUTE;
/** A session no work record lists is asked to record its work after running this long. */
const NO_RECORD_MS = 10 * MINUTE;
/** A build's turn that ended this long ago, with its process idle and nothing blocking it, is checked (GH-1017). */
const TURN_END_MS = 3 * MINUTE;
/** A background command that only waits is asked about after this long (GH-98). */
const QUIET_MS = 15 * MINUTE;
/** How many nudges with nothing new on the work since come before the owner is told it can't be got going. */
const NUDGES_BEFORE_OWNER = 2;
/** The checks that are nudges: a session that doesn't move after one can't be got going. */
const NUDGES: ReadonlySet<string> = new Set(["no_movement", "stopped"]);
/** The checks a session must answer, or the owner is told it can't be got going. */
const ANSWERED: ReadonlySet<string> = new Set([...NUDGES, "background_stuck", "background_open"]);

/** Whether the supervisor can nudge the session: one the command center started. */
/** The causes code reads from the pieces themselves; the nudge outcomes are raised by their rules. */
type CodeCause = Exclude<BlockerCause, "cannot_resume">;

/** A piece of work: its record, if any, and the sessions reported under it. */
export type Piece = { work: WorkFacts | null; sessions: SessionFacts[] };

export const pieces = (s: Snapshot): Map<WorkKey, Piece> => {
  const out = new Map<WorkKey, Piece>();
  for (const w of Object.values(s.work)) out.set(`work:${w.id}`, { work: w, sessions: [] });
  for (const session of Object.values(s.sessions)) {
    const key = keyOf(session);
    const piece = out.get(key) ?? { work: null, sessions: [] };
    piece.sessions.push(session);
    out.set(key, piece);
  }
  return out;
};

/** Of the builds of `key`'s ticket in its project, which share one thread, the one changed last: the one their status message shows. */
export const latestOfTicket = (key: WorkKey, all: ReadonlyMap<WorkKey, Piece>): WorkKey => {
  const w = all.get(key)?.work ?? null;
  if (w === null || w.ticket === null) return key;
  let best: [WorkKey, number] = [key, w.updatedAt];
  for (const [k, p] of all)
    if (
      p.work?.ticket === w.ticket &&
      p.work.projectDir === w.projectDir &&
      p.work.updatedAt > best[1]
    )
      best = [k, p.work.updatedAt];
  return best[0];
};

/**
 * What a piece of work waits on the owner for in its session's channel or record: a prompt, an
 * answer, or an open blocker. OwnerThreads reads it to send a decision to the waiting session.
 */
export const needsYouCause = (
  piece: Piece,
): { cause: "approval" | "input" | "blocked"; from: SessionFacts | undefined } | null => {
  const approval = piece.sessions.find((s) => s.status === "needs_approval");
  if (approval) return { cause: "approval", from: approval };
  const input = piece.sessions.find((s) => s.status === "waiting_for_input");
  if (input) return { cause: "input", from: input };
  if (openBlockers(piece.work).length > 0)
    return { cause: "blocked", from: piece.sessions.find((s) => s.lastMessage !== null) };
  return null;
};

/**
 * The session a piece of work's messages go to: the one waiting on the owner, else the latest
 * active one the command center started, else the latest active.
 */
export const sessionOf = (piece: Piece): SessionFacts | undefined => {
  const waiting = needsYouCause(piece)?.from;
  if (waiting !== undefined) return waiting;
  const byActivity = [...piece.sessions].sort((a, b) => lastActive(b) - lastActive(a));
  return byActivity.find((s) => s.origin !== "work_record") ?? byActivity[0];
};

/** One thing only the owner clears that stops a build (quiet-slack design). */
export type Stop =
  | { kind: "need"; blocker: Blocker }
  | { kind: "request"; session: SessionFacts }
  | { kind: "cannot_resume"; blocker: Blocker };

/** Whether a blocker is the one the supervisor records when its nudges don't get the session going (GH-38). */
export const isManualDive = (b: Blocker): boolean => b.by === "supervisor";

/**
 * What stops a build on the owner now: each open blocker its record holds, the supervisor's own as
 * can't be got going, and each session waiting on a permission prompt or a question, or at its usage limit.
 */
export const stopsOf = (piece: Piece): Stop[] => [
  ...openBlockers(piece.work).map(
    (blocker): Stop =>
      isManualDive(blocker) ? { kind: "cannot_resume", blocker } : { kind: "need", blocker },
  ),
  ...piece.sessions
    .filter(
      (s) =>
        s.status === "needs_approval" ||
        s.status === "usage_limit" ||
        (s.status === "waiting_for_input" && (s.waitingOn ?? null) !== null),
    )
    .map((session): Stop => ({ kind: "request", session })),
];

/**
 * The sessions of the build a piece of work is (GH-38): those of every work record in progress of the
 * same ticket and project, its own included, since a ticket's build can run under more than one record.
 */
export const buildSessions = (key: WorkKey, all: Map<WorkKey, Piece>): SessionFacts[] => {
  const piece = all.get(key);
  const w = piece?.work ?? null;
  if (piece === undefined || w === null || w.ticket === null) return piece?.sessions ?? [];
  return [...all.values()]
    .filter(
      (p) =>
        p === piece ||
        (p.work !== null &&
          p.work.ticket === w.ticket &&
          p.work.projectDir === w.projectDir &&
          inProgress(p.work)),
    )
    .flatMap((p) => p.sessions);
};

/** Whether a build in progress stopped on the owner: none of its sessions works, and something stops it. */
export const isHalted = (key: WorkKey, all: Map<WorkKey, Piece>): boolean => {
  const piece = all.get(key);
  return (
    piece !== undefined &&
    piece.work !== null &&
    inProgress(piece.work) &&
    !buildSessions(key, all).some((s) => s.status === "working") &&
    stopsOf(piece).length > 0
  );
};

/** The cause of a stop's reply. */
export const isHaltCause = (cause: string | null): boolean => cause?.startsWith("halted:") === true;

/**
 * Stopped on blockers (quiet-slack design): a build that stops raises `halted` once, and `closed`
 * once it works again, is unblocked or leaves the snapshot. Its open reply is what it was.
 */
export const halts = ({ now, db, all }: Rule): SupervisorEvent[] => {
  const open = new Map(
    db
      .openSent("action")
      .filter((r) => isHaltCause(r.cause))
      .map((r) => [r.work_key, r.cause ?? ""]),
  );
  const out: SupervisorEvent[] = [];
  for (const key of all.keys())
    if (key.startsWith("work:") && !open.has(key) && isHalted(key, all))
      out.push({ kind: "halted", key, at: now });
  for (const [key, cause] of open)
    if (isWorkKey(key) && !isHalted(key, all)) out.push({ kind: "closed", key, cause });
  return out;
};

/**
 * The blockers a piece of work has now, as code sees them: a prompt waiting in a session's channel
 * while the build records no open blocker, and a session at its usage limit.
 */
export const blockersOf = (
  piece: Piece,
): { cause: CodeCause; from: SessionFacts | undefined }[] => {
  const out: { cause: CodeCause; from: SessionFacts | undefined }[] = [];
  const noNeed = openBlockers(piece.work).length === 0;
  // A build's own requests are copied into its thread as cards (GH-1017), so only a session with no
  // build is reported waiting; one another program runs waits when its transcript ends on what it asks.
  const prompt = piece.sessions.find(
    (s) =>
      (s.status === "needs_approval" && piece.work === null) ||
      (s.process === "elsewhere" && (s.waitingOn ?? null) !== null),
  );
  if (prompt !== undefined && noNeed) out.push({ cause: "waiting", from: prompt });
  // A usage limit is not the owner's to clear: the supervisor resumes the session once it resets (SV-R14).
  return out;
};

/** The cause a recorded blocker's message carries. */
export const needCause = (b: Blocker): string => `need:${b.opened_at}:${b.needs}`;

/**
 * Recorded blockers: one open that the last snapshot didn't hold open is raised; one that cleared or
 * left the record closes its message.
 */
export const needs = ({ prev, next, db }: Rule): SupervisorEvent[] =>
  Object.values(next.work).flatMap((w): SupervisorEvent[] => {
    const key: WorkKey = `work:${w.id}`;
    const wasOpen = new Set(openBlockers(prev.work[w.id] ?? null).map(needCause));
    const nowOpen = openBlockers(w);
    const out: SupervisorEvent[] = [];
    for (const b of nowOpen) {
      if (wasOpen.has(needCause(b)) || db.hasOpenCause(key, needCause(b))) continue;
      out.push({ kind: "need", key, blocker: b });
    }
    const still = new Set(nowOpen.map(needCause));
    for (const cause of wasOpen) if (!still.has(cause)) out.push({ kind: "closed", key, cause });
    return out;
  });

/**
 * Pull request ready: one GitHub shows ready for the first time since the last snapshot, and still
 * open, raises Pull request ready for your review.
 */
export const pullRequestsReady = ({ prev, next }: Rule): SupervisorEvent[] =>
  Object.values(next.work).flatMap((w): SupervisorEvent[] => {
    const was = prev.work[w.id];
    // A build first seen now marks what is ready already without raising it, as after an upgrade.
    // A build first seen now, or whose pull requests were never read, marks what is ready already without raising it.
    if (was === undefined || !was.prsRead) return [];
    const known = new Set(was.readyPrs);
    const key: WorkKey = `work:${w.id}`;
    return w.readyPrs.flatMap((url): SupervisorEvent[] => {
      if (known.has(url)) return [];
      const pr = w.pullRequests.find((x) => x.url === url);
      if (pr === undefined || pr.state !== "open" || pr.draft) return [];
      return [{ kind: "review", key, url }];
    });
  });

/** Blockers code sees: raised when a cause starts, once per piece and cause while it lasts; closed when it ends. */
export const blockers = ({ prev, db, all }: Rule): SupervisorEvent[] => {
  // The piece as the last snapshot held it: a session that joined the work since counts as new.
  const before = pieces(prev);
  // A piece the next snapshot no longer holds, such as a session that joined a work record, ends its causes.
  const gone: [WorkKey, Piece][] = [...before.keys()]
    .filter((key) => !all.has(key))
    .map((key) => [key, { work: null, sessions: [] }]);
  return [...all, ...gone].flatMap(([key, piece]): SupervisorEvent[] => {
    const now = blockersOf(piece);
    const held = before.get(key) ?? { work: null, sessions: [] };
    const was = new Set(blockersOf(held).map((b) => b.cause));
    const out: SupervisorEvent[] = [];
    for (const b of now) {
      if (was.has(b.cause) || db.hasOpenCause(key, `blocker:${b.cause}`)) continue;
      out.push({
        kind: "blocker",
        key,
        cause: b.cause,
        lastMessage: b.from?.waitingOn ?? b.from?.lastMessage ?? "",
      });
    }
    const causes = new Set(now.map((b) => b.cause));
    for (const c of was)
      if (!causes.has(c)) out.push({ kind: "closed", key, cause: `blocker:${c}` });
    return out;
  });
};

/** When the work record, its ticket or its pull requests last changed: what "nothing new" reads. */
export const workMovedAt = (piece: Piece | undefined): number => {
  const w = piece?.work ?? null;
  if (w === null) return 0;
  const times = [w.updatedAt];
  if (w.ticketView !== null) times.push(ms(w.ticketView.lastActivityAt));
  for (const pr of w.pullRequests) times.push(ms(pr.updatedAt));
  return Math.max(...times);
};

/** The nudges the session got that nothing new on its work followed. */
const unheededNudges = (
  sessionId: string,
  piece: Piece | undefined,
  db: Pick<SupervisorRecords, "checksOf">,
): CheckRow[] => {
  const moved = workMovedAt(piece);
  return db
    .checksOf(sessionId)
    .filter(
      (c) =>
        NUDGES.has(c.reason) &&
        c.sent_at !== null &&
        c.outcome === "delivered" &&
        c.sent_at > moved,
    );
};

/** Whether the session had its nudges, with nothing new since, so the owner is told instead. */
const nudgedEnough = (
  sessionId: string,
  piece: Piece | undefined,
  db: Pick<SupervisorRecords, "checksOf">,
): boolean => unheededNudges(sessionId, piece, db).length >= NUDGES_BEFORE_OWNER;

const cannotResume = (key: WorkKey): SupervisorEvent => ({
  kind: "blocker",
  key,
  cause: "cannot_resume",
  lastMessage: "",
});

/**
 * Can't be got going ends once a session of the build works with a process running it (GH-38) and has
 * written something since it was raised (GH-98), as a session can count as working while it answers
 * nothing: its message closes, and the supervisor's blocker in the record is cleared. A change to the
 * record alone never ends it, since recording the blocker changes the record.
 */
export const resumed = ({ db, all }: Rule): SupervisorEvent[] => {
  const open = new Map(
    db
      .openSent("action")
      .filter((r) => r.cause === "blocker:cannot_resume")
      .map((r) => [r.work_key, r.sent_at]),
  );
  for (const [key, piece] of all)
    for (const b of openBlockers(piece.work).filter(isManualDive))
      if (!open.has(key)) open.set(key, ms(b.opened_at));
  return [...open].flatMap(([key, since]): SupervisorEvent[] => {
    if (!isWorkKey(key)) return [];
    const piece = all.get(key);
    const moved =
      piece === undefined ||
      buildSessions(key, all).some(
        (s) => s.status === "working" && s.process !== null && (s.lastEntryAt ?? 0) > since,
      );
    return moved ? [{ kind: "closed", key, cause: "blocker:cannot_resume" }] : [];
  });
};

const stageAt = (stage: Stage): number => STAGES.indexOf(stage);
/**
 * Whether a build passed a stage for the first time between two snapshots: the furthest stage it had
 * reached was at or before it, and the furthest it reaches now is after it.
 */
const passed = (was: Stage, now: Stage, stage: Stage): boolean =>
  stageAt(was) <= stageAt(stage) && stageAt(now) > stageAt(stage);

const CRITERION_WORDS = {
  pending: "not verified yet",
  passed: "passed",
  failed: "failed",
  skipped_by_owner: "skipped by you",
};
/** The criteria as lines, each with its status. */
const criteriaLines = (w: WorkFacts): string =>
  w.criteria.map((c) => `${c.text} (${CRITERION_WORDS[c.status]})`).join("\n");
const statusesOf = (w: WorkFacts): string =>
  JSON.stringify(w.criteria.map((c) => [c.text, c.status]));

/**
 * Whether a build the last snapshot didn't hold is new, not one the supervisor couldn't see before:
 * the first snapshot reports nothing for the builds it finds, and a project whose records ob couldn't
 * read last time reports only those still in understanding, which started while ob failed.
 */
const isNew = (prev: Snapshot, w: WorkFacts): boolean =>
  prev.at !== 0 &&
  prev.work[w.id] === undefined &&
  (!(w.projectDir in prev.obErrors) || w.stage === "understanding");

/**
 * A build's root (supervisor design, Updates): raised for each new build in progress, so a new
 * install, or ob reading a project's records again, posts no root for every record it finds.
 */
export const roots = ({ prev, next }: Rule): SupervisorEvent[] =>
  Object.values(next.work)
    .filter((w) => isNew(prev, w) && inProgress(w))
    .map((w): SupervisorEvent => ({ kind: "root", key: `work:${w.id}` }));

/** A record's list as the owner reads it: the criteria's texts, or the tasks' titles, one per line. */
export const listOf = (
  w: { criteria: { text: string }[]; tasks: { title: string }[] },
  field: "criteria" | "tasks",
): string =>
  field === "criteria"
    ? w.criteria.map((c) => c.text).join("\n")
    : w.tasks.map((t) => t.title).join("\n");

/**
 * What the build recorded (supervisor design, Updates): its understanding, its criteria or a design
 * recorded the first time each raise their message; its understanding, criteria or tasks recorded
 * again with a new value raise Change to accept; its stage becoming delivered raises Delivery to
 * accept. A build the supervisor sees for the first time raises only what it recorded as new, as
 * for its root.
 */
export const recorded = ({ prev, next }: Rule): SupervisorEvent[] =>
  Object.values(next.work).flatMap((w): SupervisorEvent[] => {
    const key: WorkKey = `work:${w.id}`;
    const was = prev.work[w.id];
    if (was === undefined && !isNew(prev, w)) return [];
    const before = was ?? { requirements: "", criteria: [], tasks: [], designs: [] };
    const out: SupervisorEvent[] = [];
    if (inProgress(w)) {
      if (before.requirements === "" && w.requirements !== "")
        out.push({ kind: "recorded", key, what: "understanding", link: null });
      else if (before.requirements !== "" && w.requirements !== before.requirements)
        out.push({
          kind: "changed",
          key,
          field: "requirements",
          before: before.requirements,
          after: w.requirements,
        });
      for (const field of ["criteria", "tasks"] as const) {
        const then = listOf(before, field);
        const now = listOf(w, field);
        if (then === now || now === "") continue;
        if (then === "") {
          if (field === "criteria")
            out.push({ kind: "recorded", key, what: "criteria", link: null });
        } else out.push({ kind: "changed", key, field, before: then, after: now });
      }
      const known = new Set(before.designs.map((d) => d.url));
      for (const d of w.designs)
        if (!known.has(d.url)) out.push({ kind: "recorded", key, what: "design", link: d.url });
    }
    if (w.stage === "delivered" && was !== undefined && was.stage !== "delivered")
      out.push({ kind: "delivered", key });
    return out;
  });

/**
 * Milestones (supervisor design, Updates): none on the first snapshot. A build starting; each of
 * its first four stages ending, with what the stage produced; each design added; each pull request
 * approved and merged; the criteria's verification moving while it builds; and the delivery.
 */
export const milestones = ({ prev, next }: Rule): SupervisorEvent[] => {
  if (prev.at === 0) return [];
  return Object.values(next.work).flatMap((w): SupervisorEvent[] => {
    const key: WorkKey = `work:${w.id}`;
    const ticketLink = w.ticketView?.url ?? null;
    const m = (
      milestone: Milestone,
      over: Partial<{ of: number | null; link: string | null; detail: string | null }> = {},
    ): SupervisorEvent => ({
      kind: "milestone",
      key,
      milestone,
      of: null,
      link: ticketLink,
      detail: null,
      ...over,
    });
    const was = prev.work[w.id];
    // A build first seen past its first stage, as after an upgrade, started before the supervisor saw it.
    if (was === undefined) return w.stage === "understanding" ? [m(1)] : [];
    const out: SupervisorEvent[] = [];
    if (passed(was.reached, w.reached, "understanding"))
      out.push(m(2, { detail: w.requirements || null }));
    if (passed(was.reached, w.reached, "setting_criteria"))
      out.push(m(3, { detail: criteriaLines(w) || null }));
    const known = new Set(was.designs.map((d) => d.url));
    for (const d of w.designs)
      if (!known.has(d.url)) out.push(m(4, { link: d.url, detail: d.title }));
    if (passed(was.reached, w.reached, "planning_tasks"))
      out.push(
        m(5, { of: w.tasks.length, detail: w.tasks.map((t) => t.title).join("\n") || null }),
      );
    // Each pull request as GitHub names it, so the URL the build wrote need not match it letter for letter.
    for (const now of w.pullRequests) {
      const then = was.pullRequests.find((p) => p.url === now.url);
      if (now.reviewDecision === "approved" && then?.reviewDecision !== "approved")
        out.push(m(6, { link: now.url }));
      if (now.state === "merged" && then?.state !== "merged") out.push(m(7, { link: now.url }));
    }
    const verifying = w.stage === "building" || w.stage === "delivering";
    if (verifying && was.criteria.length > 0 && statusesOf(w) !== statusesOf(was))
      out.push(m(8, { detail: criteriaLines(w) }));
    if (w.stage === "delivered" && was.stage !== "delivered")
      out.push(m(9, { detail: criteriaLines(w) || null }));
    return out;
  });
};

/**
 * What clearly shows a build's work record out of date, by fixed rules (GH-1040): its ticket closed as
 * completed by pull requests that all merged while the record says in progress, or an open blocker
 * about a pull request that has merged. None for a build that is over.
 */
export const staleFindings = (w: WorkFacts | null | undefined): string[] => {
  if (w === null || w === undefined || !inProgress(w)) return [];
  const out: string[] = [];
  const closing = w.ticketView?.closing;
  if (
    closing?.completed === true &&
    closing.prs.length > 0 &&
    closing.prs.every((p) => p.state === "merged")
  ) {
    const by = closing.prs
      .map(
        (p) =>
          `pull request #${p.url.replace(/^.*\//, "")}, merged on ${(p.mergedAt ?? "").slice(0, 10)}`,
      )
      .join(", and ");
    out.push(
      `GitHub shows ${w.ticket} closed as completed by ${by}, but your work record still says ${w.stage.replace(/_/g, " ")}`,
    );
  }
  const prs = [...w.pullRequests, ...(w.blockerPrs ?? [])];
  for (const b of openBlockers(w)) {
    const text = blockerText(b);
    for (const p of prs)
      if (
        p.state === "merged" &&
        (text.includes(p.url) || new RegExp(`#${p.number}\\b`).test(text))
      )
        out.push(
          `your work record's open blocker "${b.needs.slice(0, 200)}" is about pull request #${p.number}, which has merged`,
        );
  }
  return out;
};

/**
 * Stale records (GH-1040): for each build in progress whose record is clearly out of date, one
 * request per finding to its most recently active session, asked once.
 */
export const staleRecords = ({ db, all }: Rule): SupervisorEvent[] =>
  [...all].flatMap(([key, piece]): SupervisorEvent[] => {
    const to = piece.sessions.toSorted((a, b) => (b.lastEntryAt ?? 0) - (a.lastEntryAt ?? 0))[0];
    if (to === undefined) return [];
    return unasked(piece, db).map((finding) => ({
      kind: "stale_record",
      key,
      sessionId: to.id,
      finding,
    }));
  });

/** The piece's stale-record findings the supervisor hasn't asked any of its sessions about yet. */
const unasked = (piece: Piece | undefined, db: SupervisorRecords): string[] => {
  if (piece === undefined) return [];
  const asked = piece.sessions.flatMap((s) =>
    db.checksOf(s.id).filter((c) => c.reason === "stale_record"),
  );
  return staleFindings(piece.work).filter((f) => !asked.some((c) => c.text.includes(f)));
};

const nothingBlocks = (s: SessionFacts, piece: Piece | undefined, db: SupervisorRecords): boolean =>
  // A build whose record is out of date is asked to correct it first, not nudged to carry on.
  unasked(piece, db).length === 0 &&
  s.status !== "usage_limit" &&
  s.status !== "needs_approval" &&
  // A terminal's session stopped on a prompt only the owner answers.
  !(s.process === "elsewhere" && (s.waitingOn ?? null) !== null) &&
  openBlockers(piece?.work ?? null).length === 0;

export const isStopped = (s: SessionFacts, snapshot: Snapshot): boolean => {
  const w = s.workId === null ? undefined : snapshot.work[s.workId];
  if (w !== undefined && !inProgress(w)) return false;
  return (
    s.process === null &&
    s.status !== "working" &&
    s.processSeenAt !== null &&
    snapshot.at - s.processSeenAt >= STOPPED_MS
  );
};

/**
 * Stopped: unfinished work's session that no process has run for 2 minutes after its status left
 * working, with nothing blocking it, raised once when it becomes so, for the supervisor to nudge,
 * and for one that stopped before the supervisor could nudge it, as before an upgrade, with no nudge
 * since it stopped (GH-1042). A session two nudges didn't get going, with nothing new on its work
 * since, can't be got going.
 */
export const stopped = ({ prev, next, db, all }: Rule): SupervisorEvent[] => {
  const out = new Map<WorkKey, SupervisorEvent>();
  for (const s of Object.values(next.sessions)) {
    if (s.workId === null || !isStopped(s, next)) continue;
    // Stopped under this work in the last snapshot; a session that joined the work since counts as new.
    const was = prev.sessions[s.id];
    const since = s.processSeenAt ?? 0;
    const nudged = db.checksOf(s.id).some((c) => NUDGES.has(c.reason) && c.due_at >= since);
    if (was !== undefined && was.workId === s.workId && isStopped(was, prev) && nudged) continue;
    const key = keyOf(s);
    const piece = all.get(key);
    if (!nothingBlocks(s, piece, db) || db.hasOpenCause(key, "blocker:cannot_resume")) continue;
    out.set(
      key,
      nudgedEnough(s.id, piece, db) ? cannotResume(key) : { kind: "stopped", key, sessionId: s.id },
    );
  }
  return [...out.values()];
};

/** The background command of a session whose turn ended that is due a check, and why; undefined for none. */
const toCheck = (
  s: SessionFacts,
  piece: Piece | undefined,
  now: number,
  settings: SupervisorSettings,
  db: SupervisorRecords,
): { reason: "background_stuck" | "background_open"; task: BackgroundFacts } | undefined => {
  if (s.turnOver !== true || s.status === "needs_approval" || s.status === "usage_limit")
    return undefined;
  const checks = db.checksOf(s.id);
  const unasked = (reason: CheckRow["reason"]) =>
    (s.background ?? []).filter(
      (b) => !checks.some((c) => c.reason === reason && c.text.includes(b.id)),
    );
  const stuck = unasked("background_stuck").find((b) => b.state === "stuck");
  if (stuck !== undefined) return { reason: "background_stuck", task: stuck };
  if (!nothingBlocks(s, piece, db)) return undefined;
  const open = unasked("background_open").find(
    (b) =>
      (b.state === "quiet" && now - b.since >= QUIET_MS) ||
      ((b.state === "running" || b.state === "quiet") &&
        now - b.startedAt >= settings.stallHours * HOUR),
  );
  return open === undefined ? undefined : { reason: "background_open", task: open };
};

/**
 * Background commands (GH-98), of a session whose turn ended: one that waits on itself is raised at
 * once; one that only waits for something after 15 minutes, and one that does work after
 * `stall_hours`, each once.
 */
export const backgroundChecks = ({ next, now, settings, db, all }: Rule): SupervisorEvent[] =>
  Object.values(next.sessions).flatMap((s): SupervisorEvent[] => {
    if (s.process === "elsewhere" && s.workId === null) return [];
    const key = keyOf(s);
    if (db.hasOpenCause(key, "blocker:cannot_resume")) return [];
    const due = toCheck(s, all.get(key), now, settings, db);
    return due === undefined ? [] : [{ kind: "background", key, sessionId: s.id, ...due }];
  });

/**
 * Turn ended (GH-1017): a build's session whose process, the command center's or a terminal's, waits
 * for its next message, whose transcript hasn't moved for 3 minutes, with nothing in the work record
 * blocking it and no nudge since its turn ended. The supervisor tells it to carry on, taking a
 * terminal's session over first; after two nudges with nothing new on the work, the owner is told.
 */
export const turnEnded = ({ next, now, settings, db, all }: Rule): SupervisorEvent[] => {
  const out = new Map<WorkKey, SupervisorEvent>();
  for (const s of Object.values(next.sessions)) {
    if (s.workId === null || s.process === null) continue;
    if (s.status !== "waiting_for_input" || s.lastEntryAt === null) continue;
    if (now - s.lastEntryAt < TURN_END_MS) continue;
    const w = next.work[s.workId];
    if (w === undefined || !inProgress(w)) continue;
    const key = keyOf(s);
    const piece = all.get(key);
    if (!nothingBlocks(s, piece, db) || db.hasOpenCause(key, "blocker:cannot_resume")) continue;
    // Its stuck command is what it is told about first.
    if (toCheck(s, piece, now, settings, db)?.reason === "background_stuck") continue;
    const since = s.lastEntryAt;
    if (db.checksOf(s.id).some((c) => NUDGES.has(c.reason) && c.due_at >= since)) continue;
    out.set(
      key,
      nudgedEnough(s.id, piece, db) ? cannotResume(key) : { kind: "stopped", key, sessionId: s.id },
    );
  }
  return [...out.values()];
};

/**
 * Usage limit reset (SV-R14): a build's session that was at its usage limit in the last snapshot and
 * no longer is, and isn't working, is set going again.
 */
export const limitReset = ({ prev, next, db, all }: Rule): SupervisorEvent[] =>
  Object.values(next.sessions).flatMap((s): SupervisorEvent[] => {
    const was = prev.sessions[s.id];
    if (was?.status !== "usage_limit" || s.status === "usage_limit" || s.status === "working")
      return [];
    if (s.workId === null) return [];
    const w = next.work[s.workId];
    if (w === undefined || !inProgress(w)) return [];
    const key = keyOf(s);
    if (!nothingBlocks(s, all.get(key), db)) return [];
    return [{ kind: "stopped", key, sessionId: s.id }];
  });

/**
 * When the piece of work last moved: its record, ticket or pull requests changed, a check was
 * answered, or the runner's process started on it.
 */
export const movedSince = (
  snapshot: Snapshot,
  key: WorkKey,
  db: Pick<SupervisorRecords, "checksOf">,
  all: Map<WorkKey, Piece> = pieces(snapshot),
): number => {
  const piece = all.get(key) ?? { work: null, sessions: [] };
  const times: number[] = [workMovedAt(piece)];
  const w = piece.work;
  for (const s of piece.sessions) {
    if (w === null) times.push(s.firstRunAt);
    if (s.processStartedAt !== null) times.push(s.processStartedAt);
    // A session another program runs moves as its transcript does.
    if (s.process === "elsewhere" && s.lastEntryAt !== null) times.push(s.lastEntryAt);
    for (const c of db.checksOf(s.id)) if (c.answered_at !== null) times.push(c.answered_at);
  }
  return Math.max(0, ...times);
};

/**
 * No movement: nothing new on the work record, its ticket or its pull requests, and no answered
 * check, for `stall_hours`, while a process runs the session and it is working: the runner's, or
 * another program's, whose session moves as its transcript does and gets the check as a message
 * between sessions (SV-R53). A stall a check was already raised for is not raised again. A session whose
 * turn ended and whose background commands are all read is checked by `backgroundChecks` instead (GH-98).
 */
export const noMovement = ({ next, now, settings, db, all }: Rule): SupervisorEvent[] =>
  Object.values(next.sessions).flatMap((s): SupervisorEvent[] => {
    if (s.status !== "working" || s.process === null) return [];
    if (s.process === "elsewhere" && s.workId === null) return [];
    const background = s.background ?? [];
    if (
      s.turnOver === true &&
      background.length > 0 &&
      background.every((b) => b.state !== "unknown")
    )
      return [];
    const key = keyOf(s);
    const since = movedSince(next, key, db, all);
    if (now - since < settings.stallHours * HOUR) return [];
    if (db.checksOf(s.id).some((c) => c.reason === "no_movement" && c.due_at >= since)) return [];
    if (db.hasOpenCause(key, "blocker:cannot_resume")) return [];
    if (unasked(all.get(key), db).length > 0) return [];
    // A stall after two nudges with nothing new since is reported, not nudged again.
    if (nudgedEnough(s.id, all.get(key), db)) return [cannotResume(key)];
    return [{ kind: "no_movement", key, sessionId: s.id, since }];
  });

/**
 * No answer, raised once when a check crosses `answer_minutes` unanswered: a nudge's session can't
 * be got going; an owner's question goes back to the owner's thread. A missing record's ask raises nothing.
 */
export const noAnswer = ({ prev, now, settings, db }: Rule): SupervisorEvent[] =>
  db.unansweredChecks().flatMap((c): SupervisorEvent[] => {
    if (c.sent_at === null) return [];
    const deadline = c.sent_at + settings.answerMinutes * MINUTE;
    if (!(prev.at < deadline && deadline <= now)) return [];
    const key: WorkKey = c.work_id === null ? `session:${c.session_id}` : `work:${c.work_id}`;
    if (c.reason === "owner_question" || c.reason === "owner_decision")
      return [{ kind: "no_answer", key, checkId: c.id }];
    if (!ANSWERED.has(c.reason) || db.hasOpenCause(key, "blocker:cannot_resume")) return [];
    return [cannotResume(key)];
  });

/**
 * No work record: the runner's process runs a session that has run for 10 minutes, no work record
 * lists it, and it was never asked. A project whose records ob couldn't read says nothing.
 */
export const noRecord = ({ next, now, db }: Rule): SupervisorEvent[] =>
  Object.values(next.sessions).flatMap((s): SupervisorEvent[] => {
    // A session only a work record lists is already recorded.
    if (s.process !== "command_center" || s.workId !== null || s.origin === "work_record")
      return [];
    if (s.projectDir === null || s.projectDir in next.obErrors) return [];
    if (now - s.firstRunAt < NO_RECORD_MS) return [];
    if (Object.values(next.work).some((w) => w.sessions.includes(s.id))) return [];
    if (db.checksOf(s.id).some((c) => c.reason === "no_record")) return [];
    return [{ kind: "no_record", sessionId: s.id }];
  });

/** The latest local `HH:MM` at or before `now`. */
const lastOccurrence = (hhmm: string, now: number): number => {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(now);
  d.setHours(h ?? 0, m ?? 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
};

/** Morning: the morning summary time arrived since the last snapshot. */
export const morning = ({ prev, now, settings }: Rule): SupervisorEvent[] => {
  if (settings.morningSummary === "off" || prev.at === 0) return [];
  const at = lastOccurrence(settings.morningSummary, now);
  return at > prev.at && at <= now ? [{ kind: "morning" }] : [];
};

/**
 * The events between two snapshots (supervisor design, "Events"): one rule per row of its table,
 * each a function of the two snapshots, the clock and the stored checks and sent messages.
 */
export const diff = (
  prev: Snapshot,
  next: Snapshot,
  now: number,
  settings: SupervisorSettings,
  db: SupervisorRecords,
): SupervisorEvent[] => {
  const rule: Rule = { prev, next, now, settings, db, all: pieces(next) };
  const events = [
    ...roots(rule),
    ...recorded(rule),
    ...needs(rule),
    ...pullRequestsReady(rule),
    ...blockers(rule),
    ...resumed(rule),
    ...halts(rule),
    ...milestones(rule),
    ...stopped(rule),
    ...turnEnded(rule),
    ...limitReset(rule),
    ...backgroundChecks(rule),
    ...noMovement(rule),
    ...noAnswer(rule),
    ...noRecord(rule),
    ...staleRecords(rule),
    ...morning(rule),
  ];
  // Can't be got going and a stop are each raised once per piece of work, whichever rule saw it.
  const seen = new Set<string>();
  return events.filter((e) => {
    const once = e.kind === "stopped" || (e.kind === "blocker" && e.cause === "cannot_resume");
    if (!once) return true;
    const id = e.kind === "stopped" ? `${e.key} stopped` : `${e.key} ${e.cause}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

/** One log line for an event; the session's own words stay out of it. */
export const describeEvent = (e: SupervisorEvent): string => {
  switch (e.kind) {
    case "root":
      return `root ${e.key}`;
    case "recorded":
      return `recorded ${e.key} ${e.what}${e.link === null ? "" : ` ${e.link}`}`;
    case "changed":
      return `changed ${e.key} ${e.field}`;
    case "delivered":
      return `delivered ${e.key}`;
    case "review":
      return `review ${e.key} ${e.url}`;
    case "need":
      return `need ${e.key} opened=${e.blocker.opened_at}`;
    case "blocker":
      return `blocker ${e.key} cause=${e.cause}`;
    case "milestone":
      return `milestone ${e.key} m${e.milestone}${e.of === null ? "" : ` of ${e.of}`}${e.link === null ? "" : ` ${e.link}`}`;
    case "halted":
      return `halted ${e.key}`;
    case "closed":
      return `closed ${e.key} ${e.cause}`;
    case "stopped":
      return `stopped ${e.key} session=${e.sessionId}`;
    case "no_movement":
      return `no_movement ${e.key} session=${e.sessionId} since=${new Date(e.since).toISOString()}`;
    case "background":
      return `background ${e.key} session=${e.sessionId} task=${e.task.id} ${e.task.state}`;
    case "no_answer":
      return `no_answer ${e.key} check=${e.checkId}`;
    case "no_record":
      return `no_record session=${e.sessionId}`;
    case "stale_record":
      return `stale_record ${e.key} session=${e.sessionId}`;
    case "morning":
      return "morning";
    default:
      return "unknown event";
  }
};
