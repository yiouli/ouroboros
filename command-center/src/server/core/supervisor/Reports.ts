import {
  type ActionView,
  type ActivityView,
  type BlockerItem,
  type CardAction,
  type ChatMessage,
  type DiveTarget,
  escapeMarkdown,
  type Messenger,
  MessengerError,
  type Overview,
  type OverviewRow,
  type MessageRef,
  type WorkCard,
  type WorkState,
} from "@pixie/command-center-relay";
import { z } from "zod";
import {
  type ActionInput,
  type SummaryWork,
  type WriterInput,
  type WriterOutput,
  type WriterWork,
  writerInputSchema,
  writerWorkSchema,
} from "./ai.ts";
import type { CheckNotice } from "./Checks.ts";
import { BATCH_MS, DAY, errorText, isWorkKey, lastActive, localDate, localTime } from "./common.ts";
import {
  blockersOf,
  type Changed,
  isHaltCause,
  isHalted,
  isManualDive,
  needCause,
  type Piece,
  pieces,
  sessionOf,
  type Stop,
  stopsOf,
  type SupervisorEvent,
  workMovedAt,
} from "./events.ts";
import { profileUnits, type SupervisorSettings } from "./settings.ts";
import {
  type Blocker,
  EMPTY_SNAPSHOT,
  inProgress,
  ms,
  openBlockers,
  type PullRequest,
  type SessionFacts,
  type Snapshot,
  STAGES,
  type Stage,
  type WorkFacts,
  type WorkKey,
} from "./Snapshot.ts";
import type { SentRow, SupervisorDb } from "./SupervisorDb.ts";

export { BATCH_MS } from "./common.ts";
/** The most of the session's last message the writer gets. */
const LAST_MESSAGE_CHARS = 4000;
/** The most of a build's own understanding of its request the writer gets in the morning summary. */
const ABOUT_CHARS = 1500;
/** The `sent` row's work key for the morning summary, which covers the whole machine. */
const MACHINE_KEY = "machine";

export type ReportsDeps = {
  messenger: Pick<Messenger, "postDm" | "post" | "update" | "ownerDm">;
  db: SupervisorDb;
  writer: { write: (input: WriterInput) => Promise<WriterOutput | null> };
  settings: () => SupervisorSettings;
  log: (msg: string) => void;
  /** A session's last reply, for Session can't be got going: what it last did. */
  lastReply?: (sessionId: string) => string | null | Promise<string | null>;
  now?: () => number;
  /** The `ob` the supervisor runs, named in the notice that work records can't be read. */
  obCommand?: () => string;
  /** The owner's id in the chat, mentioned in each reply under a root so the chat notifies them; null for none. */
  owner?: () => string | null;
  /** This machine's name, where the owner resumes a session the supervisor couldn't get going. */
  machine?: string;
  /** Records and clears the supervisor's manual-dive blocker in a build's work record, through ob (GH-38). */
  records?: {
    block: (w: WorkFacts) => Promise<void>;
    unblock: (w: WorkFacts) => Promise<void>;
  };
};

/** The most of a blocker's first line an action's title on the status message takes. */
const ACTION_TITLE_CHARS = 150;
/** The most rows the overview shows; a chat tool caps a message's size. */
const OVERVIEW_ROWS = 20;

/** The stages a build's progress counts; its tasks stand for building once it has them (status-card design). */
const COUNTED: readonly Stage[] = STAGES.filter((s) => s !== "delivered" && s !== "abandoned");

/** The stages and tasks a build has done, of those done and still expected; building counts as one step until it has tasks. */
export const progressOf = (w: WorkFacts): { done: number; total: number } => {
  const total = COUNTED.length - 1 + Math.max(1, w.tasks.length);
  const stage = w.stage === "abandoned" ? w.reached : w.stage;
  if (stage === "delivered") return { done: total, total };
  const at = COUNTED.indexOf(stage);
  const building = COUNTED.indexOf("building");
  const stages = COUNTED.slice(0, at).filter((s) => s !== "building").length;
  const tasks =
    w.tasks.length === 0 ? Number(at > building) : w.tasks.filter((t) => t.state === "done").length;
  return { done: stages + tasks, total };
};
const STAGE_WORDS: Record<Stage, string> = {
  understanding: "Understanding",
  setting_criteria: "Setting criteria",
  designing: "Designing",
  planning_tasks: "Planning tasks",
  building: "Building",
  delivering: "Delivering",
  delivered: "Delivered",
  abandoned: "Abandoned",
};

/** A pull request's state as the status message says it, such as "open, checks passing". */
const prState = (p: PullRequest): string => {
  if (p.state !== "open") return p.state;
  if (p.draft) return "draft";
  return p.checks === "none" ? "open" : `open, checks ${p.checks}`;
};

/** When the piece of work last moved: its record, ticket, pull requests or a session's transcript. */
const movedAt = (piece: Piece): number =>
  Math.max(workMovedAt(piece), ...piece.sessions.map((s) => s.lastEntryAt ?? 0));

/**
 * A build's headline as every place shows it (status-card design, GH-38): In Progress while a session of
 * the build works; stopped on the owner, Waiting on You, or Error when the supervisor's manual-dive blocker
 * is all that stops it; otherwise In Progress, while the supervisor still nudges it.
 */
export const workStateOf = (key: WorkKey, all: Map<WorkKey, Piece>): WorkState => {
  const piece = all.get(key);
  const stage = piece?.work?.stage;
  if (stage === "delivered") return "delivered";
  if (stage === "abandoned") return "abandoned";
  if (piece === undefined || !isHalted(key, all)) return "in_progress";
  return stopsOf(piece).every((s) => s.kind === "cannot_resume") ? "error" : "waiting_on_you";
};

/** The work's name as the status message shows it: its ticket, else its title, and the title beside a ticket. */
const namesOf = (piece: Piece) => {
  const title = workOf(piece).title;
  const ticket = piece.work?.ticket ?? null;
  return {
    name: ticket ?? title,
    title: ticket === null ? null : title,
    link: piece.work?.ticketView?.url ?? null,
  };
};

/** Waiting on You and Error first, then In Progress, each newest first. */
const OVERVIEW_RANK: Record<WorkState, number> = {
  waiting_on_you: 0,
  error: 0,
  in_progress: 1,
  delivered: 2,
  abandoned: 2,
};
const byOverviewOrder = (a: OverviewRow, b: OverviewRow) =>
  OVERVIEW_RANK[a.state] - OVERVIEW_RANK[b.state] || b.movedAt - a.movedAt;

/** One project's builds in progress and its sessions in no build, as the web app lists them. */
export type ProjectOverview = {
  /** Spelled as a type, not the relay's interface, so the web app's typed client can read it. */
  builds: ({ [K in keyof OverviewRow]: OverviewRow[K] } & { sessionId: string | null })[];
  sessions: { id: string; title: string; status: SessionFacts["status"]; movedAt: number }[];
};

/** How often the owner hears that work records can't be read, while they can't (supervisor design, Failures). */
const OB_NOTICE_EVERY_MS = 24 * 60 * 60_000;

/** A setup's milestones where their names differ from a build's (GH-1153). */
const SETUP_MILESTONE_NAMES: Record<number, string> = {
  1: "Setup started",
  2: "Picks recorded",
  3: "What to set up recorded",
  5: "Units started",
  8: "Setup progress",
  9: "Set up",
};

/** A milestone's name, in a setup's words for a setup. */
const milestoneName = (n: number, kind: WorkFacts["kind"]): string =>
  (kind === "setup" ? SETUP_MILESTONE_NAMES[n] : undefined) ??
  MILESTONE_NAMES[n] ??
  `Milestone ${n}`;

/** The nine milestones' names (supervisor design, Updates). */
export const MILESTONE_NAMES: Record<number, string> = {
  1: "Build started",
  2: "Requirements understood",
  3: "Completion criteria set",
  4: "Design ready",
  5: "Tasks planned",
  6: "Pull request approved",
  7: "Pull request merged",
  8: "Verification progress",
  9: "Delivered",
};

/** Milestones raised once per link, such as each design or pull request. */
const PER_LINK: ReadonlySet<number> = new Set([4, 6, 7]);

export const BLOCKER_ASKS = {
  waiting:
    "The session waits on a permission prompt or a question only you can answer, under its status message",
  cannot_resume:
    'The work is stuck: it stopped unfinished and didn\'t move after two nudges. Press Resume, or Dive in and send "continue", to get it going; Abandon drops the build',
};

const BLOCKER_CAUSES = ["waiting", "cannot_resume"] as const;

/** An action waiting to go out: the review or blocker it reports, rebuilt from the snapshot when it is sent. */
const actionRowSchema = z.object({
  key: z.string(),
  cause: z.string(),
  lastMessage: z.string().default(""),
  /** For Change to accept: the value before and after, as the event saw them. */
  before: z.string().optional(),
  after: z.string().optional(),
});
type ActionRow = z.infer<typeof actionRowSchema>;
const rootRowSchema = z.object({ key: z.string() });
/** The names a build's status message shows, read back from its root's card. */
const cardNamesSchema = z.object({ name: z.string(), title: z.string().nullable() });
const summaryRowSchema = z.object({ input: writerInputSchema });
const checkFailedRowSchema = z.object({ key: z.string(), work: writerWorkSchema, why: z.string() });
/** One `sent` row a written message records once it is posted. */
const sentSpecSchema = z.object({
  workKey: z.string(),
  kind: z.enum(["action", "summary", "answer", "check"]),
  cause: z.string().optional(),
});
type SentSpec = z.infer<typeof sentSpecSchema>;
/** A message the writer already wrote that the chat refused, kept so a retry only posts it again. */
/** `thread`: the build's root it replies under, absent at the top level. */
const writtenRowSchema = z.object({
  text: z.string(),
  sent: z.array(sentSpecSchema),
  thread: z.string().optional(),
});

/** What an action's dialog reads of the card a status message shows, as its root row stores it. */
const shownCardSchema = z.object({
  workKey: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  actions: z.array(z.custom<CardAction>()),
  dive: z.custom<DiveTarget>().nullable(),
});
/** A status message's whole card, as the dashboard shows it. */
const storedCardSchema = z.custom<WorkCard>((v) => shownCardSchema.safeParse(v).success);

const parseRow = <T>(json: string, schema: z.ZodType<T>): T | null => {
  try {
    const parsed = schema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const pieceAt = (all: Map<WorkKey, Piece>, key: string): Piece | undefined =>
  isWorkKey(key) ? all.get(key) : undefined;

type SummaryInput = Extract<WriterInput, { kind: "summary" }>;

/** A setup's name: "Setting up" and its project's folder name. */
const setupName = (projectDir: string): string =>
  `Setting up ${projectDir.split("/").findLast((p) => p !== "") ?? projectDir}`;

/** A piece of work as the writer sees it; `session` is the one it speaks of, else the latest active. */
export const workOf = (piece: Piece, session?: SessionFacts): WriterWork => {
  const s = session ?? [...piece.sessions].sort((a, b) => lastActive(b) - lastActive(a))[0];
  const w = piece.work;
  return {
    ...(w?.kind === undefined ? {} : { kind: w.kind }),
    ticket: w?.ticket ?? null,
    title:
      w?.ticketView?.title ??
      (w?.kind === "setup" ? setupName(w.projectDir) : (s?.title ?? "Untitled session")),
    stage: w?.stage ?? null,
    tasks: w?.tasks ?? [],
    criteria: w?.criteria ?? [],
    session: s?.title ?? null,
    sessionStatus: s?.status ?? null,
    ...(s?.status === "usage_limit" && s.usageResetsAt !== null
      ? { pausedUntil: localTime(s.usageResetsAt) }
      : {}),
    pullRequests: (w?.pullRequests ?? []).map(
      ({ number, url, state, draft, checks, reviewDecision }) => ({
        number,
        url,
        state,
        draft,
        checks,
        reviewDecision,
      }),
    ),
  };
};

/** A nudge that reached no session, told to the owner as stuck work with what gets it going (SV-R54). */
export const checkFailedText = (work: WriterWork): string => {
  // Direct messages are posted as Markdown, so the name is escaped. What it should do, never
  // why the nudge failed, which is the supervisor's own business (SV-R54).
  const name = escapeMarkdown(work.ticket === null ? work.title : `${work.ticket} · ${work.title}`);
  return `**${name}** looks stuck, and the supervisor's nudge didn't reach it. Dive in from its status message and send "continue" to get it going.`;
};

const textOf = (out: WriterOutput | null): string | null =>
  out !== null && "text" in out ? out.text : null;

/** The recorded blocker a `need:` cause names, still open on the record; undefined once it cleared. */
const needOf = (piece: Piece | undefined, cause: string): Blocker | undefined =>
  openBlockers(piece?.work ?? null).find((b) => needCause(b) === cause);

/** Whether the pull request a review action names still waits on the owner's review. */
const reviewOpen = (piece: Piece | undefined, url: string): boolean => {
  const pr = piece?.work?.pullRequests.find((p) => p.url === url);
  return pr !== undefined && pr.state === "open" && !pr.draft && pr.reviewDecision !== "approved";
};

/** A message the build goes on past: what it recorded, a change, its delivery. It closes once sent. */
const goesOnPast = (cause: string): boolean =>
  cause.startsWith("recorded:") || cause.startsWith("changed:") || cause === "delivered";

const CHANGED_WORDS: Record<Changed, string> = {
  requirements: "understanding of the request",
  criteria: "completion criteria",
  tasks: "task list",
};

/**
 * Whether what an action's cause reports still stands: its review waiting, its blocker on; a
 * message the build goes on past while its build is in progress, a delivery while it is delivered.
 * A stop's reply stands until the `halts` rule closes it.
 */
export const stillOpen = (piece: Piece | undefined, cause: string): boolean => {
  if (isHaltCause(cause)) return true;
  if (cause === "delivered") return piece?.work?.stage === "delivered";
  if (goesOnPast(cause)) {
    const w = piece?.work ?? null;
    return w !== null && inProgress(w);
  }
  if (cause.startsWith("pr:")) return reviewOpen(piece, cause.slice("pr:".length));
  if (cause.startsWith("need:")) return needOf(piece, cause) !== undefined;
  if (piece === undefined) return false;
  // Can't be got going stands until `resumed` closes it.
  if (cause === "blocker:cannot_resume") return true;
  return blockersOf(piece).some((b) => `blocker:${b.cause}` === cause);
};

/** A stop's reply as stored in its `sent` row, so it can be closed in place. */
const blockersMessageSchema = z.object({
  kind: z.literal("blockers"),
  mention: z.string(),
  name: z.string(),
  blockers: z.array(
    z.object({
      actions: z.string(),
      why: z.string().nullable(),
      question: z
        .object({
          text: z.string(),
          options: z.array(
            z.object({
              action: z.string(),
              label: z.string(),
              value: z.string(),
              style: z.enum(["primary", "danger"]).optional(),
            }),
          ),
        })
        .nullable(),
      answered: z.object({ words: z.string(), delivered: z.boolean() }).optional(),
    }),
  ),
});

/**
 * What the build did that the owner reads only in its Activity dialog (quiet-slack design): a pull
 * request going ready, what it recorded, a change, its delivery and a blocker it recorded. Null for
 * any other event.
 */
const activityOf = (
  e: SupervisorEvent,
  piece: Piece | undefined,
): { kind: string; text: string; link: string | null } | null => {
  const ticket = piece?.work?.ticketView?.url ?? null;
  if (e.kind === "review") {
    const number = piece?.work?.pullRequests.find((p) => p.url === e.url)?.number;
    return {
      kind: "review",
      text: `Pull request #${number ?? e.url.replace(/^.*\//, "")} is ready for your review`,
      link: e.url,
    };
  }
  if (e.kind === "recorded" && e.what === "design") {
    const title = piece?.work?.designs.find((d) => d.url === e.link)?.title;
    return { kind: "design", text: `Design ready: ${title ?? "untitled"}`, link: e.link };
  }
  if (e.kind === "recorded")
    return {
      kind: e.what,
      text:
        e.what === "understanding"
          ? "Recorded its understanding of the request"
          : "Set its completion criteria",
      link: ticket,
    };
  if (e.kind === "changed")
    return { kind: "changed", text: `Changed its ${CHANGED_WORDS[e.field]}`, link: ticket };
  if (e.kind === "delivered") return { kind: "delivered", text: "Delivered", link: ticket };
  if (e.kind === "need")
    return { kind: "blocker", text: `Recorded a blocker: ${e.blocker.needs}`, link: ticket };
  return null;
};

/**
 * What the supervisor tells the owner (quiet-slack design): each build's status message at the top
 * level, edited in place as the build moves, and under it one reply for each blocker, once, and one
 * each time the build stops on a session's request; what else the build does is kept for its Activity
 * dialog, and milestones for the morning summary. A blocker is kept in `sent` with no chat message, for the summary and the rules.
 */
export class Reports {
  private readonly deps: ReportsDeps;
  /** The snapshots' reports waiting for the running one, merged into one run on the latest snapshot. */
  private queued: {
    events: SupervisorEvent[];
    snapshot: Snapshot;
    notices: CheckNotice[];
  } | null = null;
  private draining: Promise<void> | null = null;

  constructor(deps: ReportsDeps) {
    this.deps = deps;
    // A failed-nudge flag an earlier release left open becomes the blocker at the first snapshot.
    for (const row of deps.db.openSent("action"))
      if (row.cause === "blocker:cannot_resume" && isWorkKey(row.work_key))
        this.stuck.add(row.work_key);
  }

  /** Builds whose session the nudges didn't get going, until their record holds the supervisor's blocker. */
  private readonly stuck = new Set<WorkKey>();

  /** Writes the supervisor's blocker into each stuck build's record that doesn't hold it yet, a failed write included. */
  private async recordStuck(all: Map<WorkKey, Piece>): Promise<void> {
    for (const key of this.stuck) {
      const w = all.get(key)?.work ?? null;
      if (w === null || !inProgress(w) || openBlockers(w).some(isManualDive)) {
        this.stuck.delete(key);
        continue;
      }
      await this.deps.records
        ?.block(w)
        .catch((error: unknown) =>
          this.deps.log(`manual-dive blocker for ${key} not recorded: ${String(error)}`),
        );
    }
  }

  /**
   * The owner's answer to one of the build's blockers changed: redraws every place that shows its
   * blockers now, its status message and its blockers reply.
   */
  async answerChanged(key: WorkKey): Promise<void> {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    await this.refreshCards(all, this.now());
    await this.refreshReplies(all, key);
  }

  /** Edits each open reply about a blocker or a request, or only `only`'s, when what it lists changed. */
  private async refreshReplies(all: Map<WorkKey, Piece>, only?: WorkKey): Promise<void> {
    const { db } = this.deps;
    for (const row of [...db.openSent("action"), ...db.openSent("blocker")]) {
      if (row.kind === "action" && !isHaltCause(row.cause)) continue;
      if (only !== undefined && row.work_key !== only) continue;
      const key = row.work_key;
      if (!isWorkKey(key)) continue;
      const piece = all.get(key);
      const shown = row.text === null ? null : parseRow(row.text, blockersMessageSchema);
      if (piece === undefined || shown === null) continue;
      const stops = stopsOf(piece).filter((stop) =>
        row.kind === "blocker"
          ? stop.kind !== "request" && stop.blocker.opened_at === row.cause
          : stop.kind === "request",
      );
      if (stops.length === 0) continue;
      const message: ChatMessage = { ...shown, blockers: await this.itemsOf(key, piece, stops) };
      const json = JSON.stringify(message);
      if (json === row.text) continue;
      try {
        await this.deps.messenger.update({ channel: row.channel, id: row.ts }, message);
        db.setSentText(row.id, json);
      } catch (error) {
        this.deps.log(`[Supervisor] couldn't edit a blockers reply: ${errorText(error)}`);
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The owner's direct-message thread of the build a session works on, while the build is stopped
   * on a session's request and its reply is posted: where the session's requests get a copy, right
   * under the reply. Null otherwise, and for a session no work record lists.
   */
  buildThreadOf(sessionId: string): { channel: string; root: string } | null {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    const key = [...all].find(
      ([k, p]) => k.startsWith("work:") && p.sessions.some((s) => s.id === sessionId),
    )?.[0];
    const halt = this.deps.db
      .openSent("action")
      .find((r) => r.work_key === key && isHaltCause(r.cause));
    return halt?.thread_ts === undefined || halt.thread_ts === null
      ? null
      : { channel: halt.channel, root: halt.thread_ts };
  }

  /**
   * A build's activity for its dialog, newest first, named as in the snapshot or, for a build that
   * left it, as on its status message; null for a build with neither.
   */
  activity(workKey: string): ActivityView | null {
    const piece = pieceAt(pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT), workKey);
    const card = (): string => this.deps.db.roots().find((r) => r.work_key === workKey)?.text ?? "";
    const names = piece === undefined ? parseRow(card(), cardNamesSchema) : namesOf(piece);
    if (names === null) return null;
    const { name, title } = names;
    return {
      name: title === null ? name : `${name} · ${title}`,
      criteria: (piece?.work?.criteria ?? []).map(({ text, status }) => ({ text, status })),
      tasks: (piece?.work?.tasks ?? []).map(({ title, state }) => ({ title, state })),
      items: this.deps.db.activityOf(workKey).map(({ at, text, link }) => ({ at, text, link })),
    };
  }

  /**
   * The dialog of the action at `index` on the status message `at`, read from the card that message
   * shows, so the dialog says what the owner clicked. Null when the message or the action is gone.
   */
  actionView(at: MessageRef, index: number): ActionView | null {
    const row = this.deps.db.sentRows().find((r) => r.kind === "root" && r.ts === at.id);
    const card = parseRow(row?.text ?? "", shownCardSchema);
    const action = card?.actions[index];
    if (card === null || action === undefined) return null;
    const name = card.title === null ? card.name : `${card.name} · ${card.title}`;
    return { at, workKey: card.workKey, name, action, dive: card.dive };
  }

  /**
   * The overview of all work from the latest snapshot (quiet-slack design): builds in progress
   * grouped by project, Waiting on You and Error first, then In Progress, each newest first. Null before
   * the first snapshot.
   */
  overview(): Overview | null {
    const { db } = this.deps;
    const snapshot = db.loadSnapshot();
    if (snapshot === null) return null;
    const now = this.now();
    const rows: (OverviewRow & { project: string })[] = [];
    const all = pieces(snapshot);
    for (const [key, piece] of all) {
      const w = piece.work;
      if (w === null || !inProgress(w)) continue;
      rows.push({
        ...this.rowOf(key, piece, w, all),
        project:
          piece.sessions.find((s) => s.projectName !== null)?.projectName ??
          w.projectDir.split("/").findLast((p) => p !== "") ??
          w.projectDir,
      });
    }
    rows.sort(byOverviewOrder);
    const shown = rows.slice(0, OVERVIEW_ROWS);
    const groups: Overview["groups"] = [];
    const roots = db.roots();
    for (const { project, ...row } of shown) {
      const root = row.thread === null ? undefined : roots.find((r) => r.ts === row.thread?.id);
      const build = { row, card: parseRow(root?.text ?? "", storedCardSchema) };
      const group = groups.find((g) => g.project === project);
      if (group === undefined) groups.push({ project, builds: [build] });
      else group.builds.push(build);
    }
    const delivered = new Set(
      db
        .milestonesSince(now - DAY)
        .filter((m) => m.cause === "m9")
        .map((m) => m.work_key),
    );
    return {
      at: now,
      counts: {
        needsYou: rows.filter((r) => r.state === "waiting_on_you" || r.state === "error").length,
        inProgress: rows.filter((r) => r.state === "in_progress").length,
        delivered: delivered.size,
      },
      groups,
      more: rows.length - shown.length,
    };
  }

  /**
   * One project's part of the overview, for the web app (GH-1143): its builds in progress, ordered as
   * the overview orders them, and the sessions the command center ran that no work record lists,
   * newest first. Null before the first snapshot.
   */
  projectOverview(projectDir: string): ProjectOverview | null {
    const snapshot = this.deps.db.loadSnapshot();
    if (snapshot === null) return null;
    const builds: ProjectOverview["builds"] = [];
    const sessions: ProjectOverview["sessions"] = [];
    const all = pieces(snapshot);
    for (const [key, piece] of all) {
      const w = piece.work;
      if (w !== null) {
        if (w.projectDir === projectDir && inProgress(w))
          builds.push({
            ...this.rowOf(key, piece, w, all),
            sessionId: sessionOf(piece)?.id ?? null,
          });
        continue;
      }
      for (const s of piece.sessions)
        if (s.projectDir === projectDir)
          sessions.push({ id: s.id, title: s.title, status: s.status, movedAt: lastActive(s) });
    }
    builds.sort(byOverviewOrder);
    sessions.sort((a, b) => b.movedAt - a.movedAt);
    return { builds, sessions };
  }

  /** A build's row in the overview. */
  private rowOf(key: WorkKey, piece: Piece, w: WorkFacts, all: Map<WorkKey, Piece>): OverviewRow {
    const done = w.tasks.filter((t) => t.state === "done").length;
    const root = this.deps.db.roots().find((r) => r.work_key === key);
    return {
      ...namesOf(piece),
      state: workStateOf(key, all),
      progress: `${STAGE_WORDS[w.stage]}${w.tasks.length === 0 ? "" : ` ${done}/${w.tasks.length} tasks`}`,
      movedAt: movedAt(piece),
      thread: root === undefined ? null : { channel: root.channel, id: root.ts },
    };
  }

  /** Where Dive in leads for a piece of work: the session its messages go to. */
  private diveOf(piece: Piece): DiveTarget | null {
    const s = sessionOf(piece);
    return s === undefined ? null : { sessionId: s.id };
  }

  /**
   * Takes one snapshot's events and the checks' notices, and sends what is due, one run at a time.
   * Snapshots that come in while a run is going wait as one run, on the latest snapshot with every
   * event kept, so a slow writer never piles up runs.
   */
  handle(
    events: readonly SupervisorEvent[],
    snapshot: Snapshot,
    notices: readonly CheckNotice[] = [],
  ): Promise<void> {
    if (this.queued === null)
      this.queued = { events: [...events], snapshot, notices: [...notices] };
    else {
      this.queued.events.push(...events);
      this.queued.notices.push(...notices);
      this.queued.snapshot = snapshot;
    }
    return this.startDraining();
  }

  private startDraining(): Promise<void> {
    this.draining ??= this.drain().finally(() => {
      this.draining = null;
    });
    return this.draining;
  }

  private async drain(): Promise<void> {
    let failed: unknown = null;
    for (let q = this.queued; q !== null; q = this.queued) {
      this.queued = null;
      try {
        await this.run(q.events, q.snapshot, q.notices);
      } catch (error) {
        failed ??= error;
      }
    }
    if (failed !== null) throw failed;
  }

  private async run(
    events: readonly SupervisorEvent[],
    snapshot: Snapshot,
    notices: readonly CheckNotice[],
  ): Promise<void> {
    const { db } = this.deps;
    const now = this.now();
    const all = pieces(snapshot);
    await this.obNotice(snapshot, now);
    for (const n of notices) if (n.kind === "undelivered") this.checkFailed(n, all, snapshot, now);
    const halts: { key: WorkKey; at: number }[] = [];
    let morning = false;
    for (const e of events) {
      const activity = "key" in e ? activityOf(e, all.get(e.key)) : null;
      if (activity !== null && "key" in e)
        db.addActivity({ work_key: e.key, at: now, ...activity });
      else if (e.kind === "blocker") {
        if (e.cause === "cannot_resume") this.stuck.add(e.key);
        db.addOutbox(
          "action",
          JSON.stringify({
            key: e.key,
            cause: `blocker:${e.cause}`,
            lastMessage: e.lastMessage,
          }),
          now,
        );
      } else if (e.kind === "halted") halts.push(e);
      else if (e.kind === "closed") {
        if (isHaltCause(e.cause)) await this.unhalt(e.key, e.cause);
        else db.closeCause(e.key, e.cause);
        if (e.cause === "blocker:cannot_resume") await this.clearStuck(e.key, all);
      } else if (e.kind === "root") db.addOutbox("root", JSON.stringify({ key: e.key }), now);
      else if (e.kind === "milestone") {
        const perLink = PER_LINK.has(e.milestone) && e.link !== null;
        db.addMilestone(e.key, perLink ? `m${e.milestone}:${e.link}` : `m${e.milestone}`, now);
      } else if (e.kind === "morning") morning = true;
    }
    await this.recordStuck(all);
    this.closeEnded(all);
    db.keepAnswers(
      new Set(
        [...all].flatMap(([key, p]) => openBlockers(p.work).map((b) => `${key} ${b.opened_at}`)),
      ),
      new Set([...all].flatMap(([key, p]) => (p.work === null ? [] : [key]))),
    );
    this.recordAsks(all, now);
    if (morning)
      db.addOutbox("summary_sdlc", JSON.stringify({ input: await this.summary(all, now) }), now);
    await this.sendRoots(all, now);
    await this.settleBlockers(all);
    await this.tellBlockers(all, now);
    for (const h of halts) await this.halt(h.key, h.at, all, now);
    await this.sendLaterRequests(all, now);
    await this.refreshCards(all, now);
    await this.refreshReplies(all);
    await this.sendWritten(all, now);
    await this.sendCheckFailures(all, now);
    await this.sendSummaries(now);
  }

  /** A session of the stuck build works again: the supervisor's blocker leaves its record. */
  private async clearStuck(key: WorkKey, all: Map<WorkKey, Piece>): Promise<void> {
    this.stuck.delete(key);
    const w = all.get(key)?.work ?? null;
    if (w === null || !openBlockers(w).some(isManualDive)) return;
    await this.deps.records
      ?.unblock(w)
      .catch((error: unknown) =>
        this.deps.log(`manual-dive blocker for ${key} not cleared: ${String(error)}`),
      );
  }

  /** A nudge the runner couldn't deliver is reported as is. */
  private checkFailed(
    n: Extract<CheckNotice, { kind: "undelivered" }>,
    all: Map<WorkKey, Piece>,
    snapshot: Snapshot,
    now: number,
  ): void {
    const { db } = this.deps;
    const check = db.check(n.checkId);
    if (check === null) return;
    const key: WorkKey =
      check.work_id === null ? `session:${check.session_id}` : `work:${check.work_id}`;
    const work = workOf(
      all.get(key) ?? { work: null, sessions: [] },
      snapshot.sessions[check.session_id],
    );
    db.addOutbox("check_failed", JSON.stringify({ key, work, why: n.why }), now);
  }

  /** Closes each open action whose review or blocker ended, a restart's missed ones included. */
  private closeEnded(all: Map<WorkKey, Piece>): void {
    for (const row of this.deps.db.openSent("action"))
      if (row.cause !== null && !stillOpen(pieceAt(all, row.work_key), row.cause))
        this.deps.db.closeSent(row.id);
  }

  /** The summary's facts for a kept action, from its row and the snapshot now; null when it no longer stands. */
  private async actionInput(row: ActionRow, all: Map<WorkKey, Piece>): Promise<ActionInput | null> {
    const piece = pieceAt(all, row.key);
    if (piece === undefined || !stillOpen(piece, row.cause)) return null;
    const base = {
      kind: "action" as const,
      work: workOf(piece),
      lastMessage: "",
      inChannel: false,
    };
    if (row.cause.startsWith("pr:")) {
      const url = row.cause.slice("pr:".length);
      const pr = piece.work?.pullRequests.find((p) => p.url === url);
      return {
        ...base,
        action: "Pull request ready for your review",
        ask: `Review pull request #${pr?.number ?? url.replace(/^.*\//, "")}`,
        waits: false,
        link: url,
      };
    }
    const need = needOf(piece, row.cause);
    if (need !== undefined)
      return {
        ...base,
        action: "Blocker to clear",
        ask: need.needs,
        waits: true,
        link: piece.work?.ticketView?.url ?? null,
        ...(need.why === undefined ? {} : { why: need.why }),
        ...(need.question === undefined ? {} : { question: need.question }),
      };
    const cause = BLOCKER_CAUSES.find((c) => `blocker:${c}` === row.cause);
    if (cause === undefined) return null;
    const from =
      blockersOf(piece).find((b) => b.cause === cause)?.from ??
      [...piece.sessions].sort((a, b) => lastActive(b) - lastActive(a))[0];
    let lastMessage = from?.waitingOn ?? from?.lastMessage ?? row.lastMessage;
    if (cause === "cannot_resume" && from !== undefined)
      lastMessage = (await this.deps.lastReply?.(from.id)) ?? row.lastMessage;
    return {
      kind: "action",
      action: cause === "cannot_resume" ? "Session can't be got going" : "Blocker to clear",
      work: workOf(piece, from),
      ask: BLOCKER_ASKS[cause],
      waits: true,
      link: null,
      lastMessage: lastMessage.slice(0, LAST_MESSAGE_CHARS),
      inChannel: cause === "waiting",
    };
  }

  /**
   * Each blocker code sees is kept open for the morning summary and the rules, with no message of
   * its own: a build's recorded blocker and a session's request each get a reply instead (quiet-slack
   * design).
   */
  private recordAsks(all: Map<WorkKey, Piece>, now: number): void {
    const { db } = this.deps;
    for (const row of db.outbox("action")) {
      db.removeOutbox([row.id]);
      const a = parseRow(row.json, actionRowSchema);
      if (a === null || !stillOpen(pieceAt(all, a.key), a.cause) || db.hasOpenCause(a.key, a.cause))
        continue;
      db.addSent({
        workKey: a.key,
        kind: "action",
        channel: "",
        ts: "",
        cause: a.cause,
        sentAt: now,
        text: a.lastMessage,
      });
    }
  }

  /** The build a root's status message shows: of the builds sharing its ticket's thread, the one changed last. */
  private cardKey(key: WorkKey, all: Map<WorkKey, Piece>): WorkKey {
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
  }

  /** The status message of the build the latest snapshot holds under `key`, for a supervisor agent (GH-1099). */
  async cardFor(key: WorkKey): Promise<WorkCard | null> {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    const piece = all.get(key);
    return piece === undefined ? null : this.cardOf(key, piece, all);
  }

  /** A build's status message (status-card design); null for a piece without a work record. */
  private async cardOf(
    key: WorkKey,
    piece: Piece,
    all: Map<WorkKey, Piece>,
  ): Promise<WorkCard | null> {
    const w = piece.work;
    if (w === null) return null;
    const { db } = this.deps;
    const milestone = db.latestMilestone(key);
    const n = milestone === null ? null : Number(/^m(\d)/.exec(milestone.cause)?.[1]);
    return {
      workKey: key,
      state: workStateOf(key, all),
      ...namesOf(piece),
      stage: w.kind === "setup" && w.stage === "building" ? "Setting up" : STAGE_WORDS[w.stage],
      progress: progressOf(w),
      actions: await this.actionsOf(key, piece),
      pullRequests: w.pullRequests.map((p) => ({
        label: `PR #${p.number}`,
        url: p.url,
        state: prState(p),
      })),
      latest:
        milestone === null || n === null
          ? null
          : { text: milestoneName(n, w.kind), at: milestone.at },
      dive: this.diveOf(piece),
    };
  }

  /**
   * After each snapshot, edits every build's status message whose card changed. A root of a build
   * that ended before status messages came is left as it was; a root the chat says is gone is
   * forgotten, and a build in progress gets a new one.
   */
  private async refreshCards(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.roots()) {
      if (!row.work_key.startsWith("work:") || !isWorkKey(row.work_key)) continue;
      const key = this.cardKey(row.work_key, all);
      const piece = all.get(key);
      const w = piece?.work ?? null;
      if (piece === undefined || w === null) continue;
      if (!inProgress(w) && !(row.text ?? "").startsWith("{")) continue;
      const card = await this.cardOf(key, piece, all);
      const json = JSON.stringify(card);
      if (card === null || json === row.text) continue;
      try {
        await this.deps.messenger.update(
          { channel: row.channel, id: row.ts },
          { kind: "workCard", card },
        );
        db.setSentText(row.id, json);
      } catch (error) {
        if (!(error instanceof MessengerError && error.kind === "gone")) {
          this.deps.log(`[Supervisor] couldn't edit a build's status message: ${errorText(error)}`);
          continue;
        }
        db.forgetRoot(row.ts);
        this.deps.log(`[Supervisor] a build's root is gone in the chat; posting a new one`);
        if (inProgress(w)) await this.threadOf(row.work_key, all, now);
      }
    }
  }

  /**
   * The root a message about `key` replies under: undefined for a session no work record lists,
   * whose messages go at the top level. A build without a root gets it posted first; null when the chat
   * refuses it, so the message waits.
   */
  private async threadOf(
    key: string,
    all: Map<WorkKey, Piece>,
    now: number,
  ): Promise<string | undefined | null> {
    if (!key.startsWith("work:")) return undefined;
    const { db } = this.deps;
    const piece = pieceAt(all, key) ?? { work: null, sessions: [] };
    // A ticket has one thread in a project, however many builds it takes.
    const ticket = piece.work?.ticket ?? null;
    const project = piece.work?.projectDir ?? null;
    const sharing = [...all]
      .filter(
        ([k, p]) =>
          k === key ||
          (ticket !== null && p.work?.ticket === ticket && p.work.projectDir === project),
      )
      .map(([k]) => k);
    for (const k of new Set([key, ...sharing])) {
      const existing = db.rootOf(k);
      if (existing !== null) return existing;
    }
    return this.postRoot(key, piece, all, now);
  }

  /** Posts a build's status message at the top level, its card kept to tell a change. */
  private async postRoot(
    key: string,
    piece: Piece,
    all: Map<WorkKey, Piece>,
    now: number,
  ): Promise<string | null> {
    const { db } = this.deps;
    const card = isWorkKey(key) ? await this.cardOf(key, piece, all) : null;
    if (card === null) return null;
    const at = await this.send({ kind: "workCard", card });
    if (at === null) return null;
    const id = db.addSent({
      workKey: key,
      kind: "root",
      channel: at.channel,
      ts: at.id,
      threadTs: at.id,
      sentAt: now,
      text: JSON.stringify(card),
    });
    db.closeSent(id);
    return at.id;
  }

  /** Each build first seen gets its root, whether or not anything is yet asked of the owner. */
  private async sendRoots(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.outbox("root")) {
      const r = parseRow(row.json, rootRowSchema);
      if (r !== null && (await this.threadOf(r.key, all, now)) === null) return;
      db.removeOutbox([row.id]);
    }
  }

  /** What each thing stopping a build asks of the owner, for its status message. */
  private actionsOf(key: WorkKey, piece: Piece): Promise<CardAction[]> {
    return Promise.all(stopsOf(piece).map((stop) => this.actionOf(key, piece, stop)));
  }

  /** What `stops` ask of the owner, for a reply under the build's status message. */
  private async itemsOf(
    key: WorkKey,
    piece: Piece,
    stops: readonly Stop[],
  ): Promise<BlockerItem[]> {
    return (await Promise.all(stops.map((stop) => this.actionOf(key, piece, stop)))).map(
      (a) => a.item,
    );
  }

  private async actionOf(key: WorkKey, piece: Piece, stop: Stop): Promise<CardAction> {
    if (stop.kind === "need") {
      const b = stop.blocker;
      const answer = this.deps.db.answerOf(key, b.opened_at);
      const first = (b.question?.text ?? b.needs).split("\n").find((l) => l.trim() !== "") ?? "";
      return {
        kind: "need",
        title: first.trim().slice(0, ACTION_TITLE_CHARS),
        item: {
          actions: b.needs,
          why: b.why ?? null,
          question:
            b.question === undefined
              ? null
              : {
                  text: b.question.text,
                  // The value names the blocker, so a click finds it.
                  options: (answer === null ? b.question.options : []).map((label, i) => ({
                    action: `answer_${i}`,
                    label,
                    value: `${key} ${b.opened_at}`,
                    ...(i === 0 ? { style: "primary" as const } : {}),
                  })),
                },
          ...(answer === null
            ? {}
            : { answered: { words: answer.words, delivered: answer.state === "delivered" } }),
        },
        openedAt: b.opened_at,
      };
    }
    if (stop.kind === "request") {
      const name = escapeMarkdown(stop.session.title);
      const limited = stop.session.status === "usage_limit";
      return {
        kind: "request",
        title: limited
          ? `${name} reached its usage limit`
          : `Answer the permission prompt or question of ${name}`,
        item: {
          actions: limited
            ? `The session ${name} stopped at the account's usage limit. Dive in and send "continue" once it resets.`
            : `Answer the permission prompt or question of the session ${name}, posted below.`,
          why: null,
          question: null,
        },
      };
    }
    const from = sessionOf(piece);
    const last = from === undefined ? null : ((await this.deps.lastReply?.(from.id)) ?? null);
    const machine = this.deps.machine ?? "this machine";
    const resume = from === undefined ? null : `claude --resume ${from.id}`;
    const folder = from?.folder ?? null;
    return {
      kind: "cannot_resume",
      title: resume === null ? "Get the stuck session going" : `Run \`${resume}\` on ${machine}`,
      item: {
        actions:
          resume === null
            ? `${BLOCKER_ASKS.cannot_resume}.`
            : `${BLOCKER_ASKS.cannot_resume}. To resume it yourself, run \`${resume}\`${folder === null ? "" : ` in \`${folder}\``} on ${machine}.`,
        why: last === null ? null : `Its last message: ${last.slice(0, LAST_MESSAGE_CHARS)}`,
        question: {
          text: "Resume it, or abandon the build?",
          options: [
            { action: "resume", label: "Resume", value: key, style: "primary" },
            { action: "abandon", label: "Abandon", value: key, style: "danger" },
          ],
        },
      },
    };
  }

  /**
   * Each blocker a build in progress records gets one reply under its status message, the first time
   * a snapshot holds it, whatever the build's sessions do (GH-98). It is not sent again while a reply
   * about it is open; one the chat refuses is tried at the next snapshot.
   */
  private async tellBlockers(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    const told = new Set(db.openSent("blocker").map((r) => `${r.work_key} ${r.cause}`));
    const stops = db.openSent("action").filter((r) => isHaltCause(r.cause));
    for (const [key, piece] of all) {
      if (piece.work === null || !inProgress(piece.work)) continue;
      for (const stop of stopsOf(piece)) {
        if (stop.kind === "request") continue;
        const openedAt = stop.blocker.opened_at;
        if (told.has(`${key} ${openedAt}`)) continue;
        const blockers = await this.itemsOf(key, piece, [stop]);
        // An earlier release listed the blocker in the reply of a stop.
        const listed = stops.some(
          (r) =>
            r.work_key === key &&
            r.sent_at >= ms(openedAt) &&
            r.text !== null &&
            parseRow(r.text, blockersMessageSchema)?.blockers.some(
              (b) => b.actions === blockers[0]?.actions,
            ) === true,
        );
        if (listed) continue;
        const posted = await this.reply(key, piece, blockers, all, now);
        if (posted === null) continue;
        db.addSent({ ...posted, workKey: key, kind: "blocker", cause: openedAt, sentAt: now });
      }
    }
  }

  /**
   * Closes the reply of each blocker its record cleared or its build ended with, its buttons gone. A
   * build the snapshot misses says nothing about its blockers, so their replies stay as they are.
   */
  private async settleBlockers(all: Map<WorkKey, Piece>): Promise<void> {
    const { db } = this.deps;
    for (const row of db.openSent("blocker")) {
      const work = pieceAt(all, row.work_key)?.work ?? null;
      if (work === null || openBlockers(work).some((b) => b.opened_at === row.cause)) continue;
      db.closeSent(row.id);
      await this.closeReply(row);
    }
  }

  /** Posts a reply under the build's status message that mentions the owner and lists `blockers`; null when the chat refuses it. */
  private async reply(
    key: WorkKey,
    piece: Piece,
    blockers: BlockerItem[],
    all: Map<WorkKey, Piece>,
    now: number,
  ): Promise<{ channel: string; ts: string; threadTs: string; text: string } | null> {
    const root = await this.threadOf(key, all, now);
    if (typeof root !== "string") return null;
    const { name, title } = namesOf(piece);
    const message: ChatMessage = {
      kind: "blockers",
      mention: this.deps.owner?.() ?? "",
      name: title === null ? name : `${name} · ${title}`,
      blockers,
    };
    const posted = await this.send(message, root);
    return posted === null
      ? null
      : {
          channel: posted.channel,
          ts: posted.id,
          threadTs: root,
          text: JSON.stringify(message),
        };
  }

  /**
   * A build stopped: when a session's request or usage limit stops it, one reply lists them; its
   * recorded blockers have replies of their own, so without a request the stop is kept with no
   * message. When the chat refuses the reply, no stop is recorded, so the next snapshot raises it again.
   */
  private async halt(key: WorkKey, at: number, all: Map<WorkKey, Piece>, now: number) {
    const { db } = this.deps;
    const piece = all.get(key);
    if (piece?.work === null || piece === undefined) return;
    const requests = stopsOf(piece).filter((stop) => stop.kind === "request");
    const kept = { workKey: key, kind: "action" as const, cause: `halted:${at}`, sentAt: now };
    if (requests.length === 0) {
      db.addSent({ ...kept, channel: "", ts: "" });
      return;
    }
    const posted = await this.reply(key, piece, await this.itemsOf(key, piece, requests), all, now);
    if (posted !== null) db.addSent({ ...kept, ...posted });
  }

  /** Posts the reply of a stop kept with no message once a session's request joins what stops the build. */
  private async sendLaterRequests(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.openSent("action")) {
      if (!isHaltCause(row.cause) || row.ts !== "" || !isWorkKey(row.work_key)) continue;
      const piece = all.get(row.work_key);
      if (piece === undefined || !stopsOf(piece).some((stop) => stop.kind === "request")) continue;
      // Without its row, the stop is raised again at the next snapshot if the chat refuses the reply.
      db.closeSent(row.id);
      await this.halt(row.work_key, now, all, now);
    }
  }

  /** The build works again or nothing stops it: the stop's reply closes, its buttons gone. */
  private async unhalt(key: WorkKey, cause: string): Promise<void> {
    const { db } = this.deps;
    const row = db.openSent("action").find((r) => r.work_key === key && r.cause === cause);
    db.closeCause(key, cause);
    if (row !== undefined) await this.closeReply(row);
  }

  private async closeReply(row: SentRow): Promise<void> {
    const message = row.text === null ? null : parseRow(row.text, blockersMessageSchema);
    if (message === null) return;
    try {
      await this.deps.messenger.update(
        { channel: row.channel, id: row.ts },
        { ...message, closed: "Resolved: this no longer waits on you." },
      );
    } catch (error) {
      this.deps.log(`[Supervisor] couldn't close a blockers reply: ${errorText(error)}`);
    }
  }

  private async sendCheckFailures(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.outbox("check_failed")) {
      const c = parseRow(row.json, checkFailedRowSchema);
      if (c === null) {
        db.removeOutbox([row.id]);
        continue;
      }
      const thread = await this.threadOf(c.key, all, now);
      if (thread === null) return;
      const text = checkFailedText(c.work);
      if (!(await this.deliver(text, [{ workKey: c.key, kind: "check" }], [row.id], now, thread)))
        return;
    }
  }

  /**
   * Posts what was written and records it in `sent`, removing its outbox rows. When the chat refuses
   * it, the rows become one written message, so the next try posts it without the writer.
   */
  private async deliver(
    text: string,
    sent: readonly SentSpec[],
    ids: readonly number[],
    now: number,
    thread?: string,
  ): Promise<boolean> {
    const { db } = this.deps;
    const at = await this.post(text, thread);
    db.removeOutbox(ids);
    if (at === null) {
      db.addOutbox("written_sdlc", JSON.stringify({ text, sent, thread }), now);
      return false;
    }
    this.record(text, sent, at, now, thread);
    return true;
  }

  private record(
    text: string,
    sent: readonly SentSpec[],
    at: { channel: string; id: string },
    now: number,
    thread?: string,
  ): void {
    for (const s of sent) {
      const id = this.deps.db.addSent({
        workKey: s.workKey,
        kind: s.kind,
        channel: at.channel,
        ts: at.id,
        threadTs: thread ?? at.id,
        ...(s.cause === undefined ? {} : { cause: s.cause }),
        sentAt: now,
        text,
      });
      // A summary or a notice asks nothing more once it is read.
      this.deps.db.closeSent(id);
    }
  }

  /** Messages written earlier that the chat refused, posted as written; an earlier release's action is dropped. */
  private async sendWritten(all: Map<WorkKey, Piece>, now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.outbox("written_sdlc")) {
      const w = parseRow(row.json, writtenRowSchema);
      if (w === null || w.sent.some((s) => s.kind === "action")) {
        db.removeOutbox([row.id]);
        continue;
      }
      // The root it was written for may be gone since: it goes under the build's root now.
      const key = w.sent[0]?.workKey;
      const thread =
        w.thread === undefined || key === undefined ? w.thread : await this.threadOf(key, all, now);
      if (thread === null) return;
      const at = await this.post(w.text, thread);
      if (at === null) return;
      this.record(w.text, w.sent, at, now, thread);
      db.removeOutbox([row.id]);
    }
  }

  /**
   * While `ob` can't read a project's work records, tells the owner once a day, with each error and
   * the `ob` that ran, so updates that cover sessions alone never pass for complete ones.
   */
  private async obNotice(snapshot: Snapshot, now: number): Promise<void> {
    const failing = Object.entries(snapshot.obErrors);
    if (failing.length === 0) return;
    const { db } = this.deps;
    if (db.sentSince("notice", now - OB_NOTICE_EVERY_MS).length > 0) return;
    const ob = this.deps.obCommand?.() ?? "ob";
    const lines = failing.map(([dir, error]) => `• \`${dir}\`: ${error}`);
    const text = [
      `I can't read ob's work records, so my updates cover the sessions alone. I ran \`${ob}\`:`,
      ...lines,
    ].join("\n");
    const at = await this.post(text);
    if (at === null) return;
    db.addSent({
      workKey: "ob",
      kind: "notice",
      channel: at.channel,
      ts: at.id,
      sentAt: now,
      text,
    });
  }

  private post(text: string, thread?: string): Promise<{ channel: string; id: string } | null> {
    const owner = thread === undefined ? null : (this.deps.owner?.() ?? null);
    return this.posting(
      () =>
        this.deps.messenger.postDm(
          text,
          thread,
          undefined,
          owner === null ? undefined : { id: owner },
        ),
      thread,
    );
  }

  /** Posts a message in the owner's direct messages, under `root` when given. */
  private send(
    message: ChatMessage,
    root?: string,
  ): Promise<{ channel: string; id: string } | null> {
    return this.posting(async () => {
      const channel = (await this.deps.messenger.ownerDm()).id;
      return this.deps.messenger.post(
        root === undefined ? { channel } : { channel, root },
        message,
      );
    }, root);
  }

  private async posting(
    post: () => Promise<{ channel: string; id: string }>,
    thread: string | undefined,
  ): Promise<{ channel: string; id: string } | null> {
    try {
      return await post();
    } catch (error) {
      // The root is gone: forget it, and the message waits for a new one (supervisor design, Failures).
      if (thread !== undefined && error instanceof MessengerError && error.kind === "gone") {
        this.deps.db.forgetRoot(thread);
        this.deps.log(
          `[Supervisor] a build's root is gone in the chat; the next message posts a new one`,
        );
        return null;
      }
      this.deps.log(`[Supervisor] couldn't post to the direct messages: ${errorText(error)}`);
      return null;
    }
  }

  private async sendSummaries(now: number): Promise<void> {
    const { db } = this.deps;
    for (const row of db.outbox("summary_sdlc")) {
      if (row.due_at > now) continue;
      const s = parseRow(row.json, summaryRowSchema);
      if (s === null) {
        db.removeOutbox([row.id]);
        continue;
      }
      const text = textOf(await this.deps.writer.write(s.input));
      // The writer failed twice: the summary waits for the next try.
      if (text === null) {
        db.deferOutbox([row.id], now + BATCH_MS);
        continue;
      }
      if (!(await this.deliver(text, [{ workKey: MACHINE_KEY, kind: "summary" }], [row.id], now)))
        return;
      // The Open status dashboard button follows at the bottom, below the summary's In progress section.
      await this.send({ kind: "dashboard" });
    }
  }

  /**
   * The morning summary's facts, one entry per piece of work in each list (supervisor design, "The
   * morning summary reads like a standup writeup"): blockers, what a work whose session no longer
   * works waits on; asks, what a work that goes on asks of the owner, its reviews joined into one;
   * done, the work delivered since yesterday; in progress, every unfinished build, blocked or not.
   */
  private async summary(all: Map<WorkKey, Piece>, now: number): Promise<SummaryInput> {
    const { db } = this.deps;
    const waiting: { at: number; row: ActionRow }[] = [];
    const seen = new Set<string>();
    const add = (at: number, row: ActionRow) => {
      const id = `${row.key} ${row.cause}`;
      if (seen.has(id)) return;
      seen.add(id);
      waiting.push({ at, row });
    };
    for (const r of db.openSent("action"))
      if (r.cause !== null) add(r.sent_at, { key: r.work_key, cause: r.cause, lastMessage: "" });
    for (const o of db.outbox("action")) {
      const row = parseRow(o.json, actionRowSchema);
      if (row !== null) add(o.due_at, row);
    }
    // Blockers the builds recorded and no message reported yet, as on the first morning after an upgrade.
    for (const [key, piece] of all)
      for (const b of openBlockers(piece.work))
        add(ms(b.opened_at), { key, cause: needCause(b), lastMessage: "" });
    waiting.sort((a, b) => a.at - b.at);

    const reached = new Map<string, SummaryWork["milestones"]>();
    const delivered: string[] = [];
    for (const r of db.milestonesSince(now - DAY)) {
      const m = /^m(\d)(?::(.+))?$/.exec(r.cause);
      if (m === null) continue;
      const n = Number(m[1]);
      if (n === 9 && !delivered.includes(r.work_key)) delivered.push(r.work_key);
      const link = m[2] ?? pieceAt(all, r.work_key)?.work?.ticketView?.url ?? null;
      reached.set(r.work_key, [
        ...(reached.get(r.work_key) ?? []),
        { name: milestoneName(n, pieceAt(all, r.work_key)?.work?.kind), link },
      ]);
    }
    const entry = (key: string, piece: Piece, work: WriterWork = workOf(piece)): SummaryWork => ({
      work,
      ticketLink: piece.work?.ticketView?.url ?? null,
      about: (piece.work?.requirements ?? "").slice(0, ABOUT_CHARS),
      units: piece.work === null ? [] : profileUnits(piece.work.projectDir),
      lastChanged: piece.work === null ? null : localDate(piece.work.updatedAt),
      milestones: reached.get(key) ?? [],
    });

    type Needs = SummaryInput["blockers"][number];
    const blockers = new Map<string, Needs>();
    const asks = new Map<string, Needs>();
    for (const { row } of waiting) {
      // Only what the builds wait on: a message they went on past is not asked again.
      if (goesOnPast(row.cause)) continue;
      const piece = pieceAt(all, row.key);
      const a = await this.actionInput(row, all);
      if (a === null || piece === undefined) continue;
      const review = a.action === "Pull request ready for your review";
      // A blocker stops the work only once its session no longer works; a review never does.
      const list = !review && a.work.sessionStatus !== "working" ? blockers : asks;
      const item = list.get(row.key) ?? { ...entry(row.key, piece, a.work), needs: [] };
      list.set(row.key, item);
      const reviews = review ? item.needs.find((n) => n.action === a.action) : undefined;
      if (reviews !== undefined) {
        // A build's pull requests to review are one ask that names them all.
        reviews.ask = `${reviews.ask.replace("pull request #", "pull requests #")}, ${a.ask.slice("Review pull request ".length)}`;
        continue;
      }
      item.needs.push({
        action: a.action,
        ask: a.ask,
        ...(a.why === undefined ? {} : { why: a.why }),
        ...(a.question === undefined ? {} : { question: a.question }),
        link: a.link,
        inChannel: a.inChannel,
      });
    }

    const input: SummaryInput = {
      kind: "summary",
      date: localDate(now),
      blockers: [...blockers.values()],
      asks: [...asks.values()],
      done: [],
      inProgress: [],
    };
    for (const key of delivered) {
      const piece = pieceAt(all, key);
      if (piece !== undefined && piece.work !== null) input.done.push(entry(key, piece));
    }
    for (const [key, piece] of all)
      if (piece.work !== null && inProgress(piece.work)) input.inProgress.push(entry(key, piece));
    return input;
  }
}
