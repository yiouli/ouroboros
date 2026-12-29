/* oxlint-disable no-restricted-imports */
/* Exception: the supervisor runs ob as a child process and reads transcript tails on its own timer, outside any Effect fiber. */
import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { SessionStatus } from "@pixie/command-center-relay";
import { z } from "zod";
import { type LiveSessions, sessionStatus } from "../chat/sessionStatus.ts";
import { readTranscriptTail } from "../chat/threads/transcriptEntries.ts";
import type { RunnerRequest } from "../runner/SessionRunner.ts";
import type { BackgroundTask, LastEntryKind, UsageLimit } from "../sync/functions/ingestState.ts";
import {
  allDead,
  type BackgroundFacts,
  backgroundFactsSchema,
  readBackground,
} from "./backgroundWork.ts";
import { DAY } from "./common.ts";

/** A piece of work the supervisor reports on: a work record, or a session no record lists. */
export type WorkKey = `work:${string}` | `session:${string}`;

const MINUTE = 60_000;
/** A ticket is read at most this often, and at once when its work record changed. */
export const TICKET_READ_MS = 5 * MINUTE;
/** How long one `ob` call may run. */
const OB_TIMEOUT_MS = 60_000;
/** The most of a session's last message the snapshot keeps. */
const LAST_MESSAGE_CHARS = 4000;

const sessionStatusSchema = z.enum([
  "working",
  "needs_approval",
  "waiting_for_input",
  "usage_limit",
  "interrupted",
  "idle",
]);

/** What `ob tracker show <ticket> --json` prints (the ob CLI's TicketView). */
export const ticketViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed"]),
  lastActivityAt: z.string(),
  pullRequests: z.array(
    z.object({
      url: z.string(),
      number: z.number(),
      state: z.enum(["open", "merged", "closed"]),
      draft: z.boolean(),
      checks: z.enum(["passing", "failing", "pending", "none"]),
      reviewDecision: z.enum(["approved", "changes_requested", "review_required"]).nullable(),
      updatedAt: z.string(),
    }),
  ),
  /** How the ticket was closed (GH-1040); an older ob prints none. */
  closing: z
    .object({
      completed: z.boolean(),
      prs: z.array(
        z.object({
          url: z.string(),
          state: z.enum(["open", "merged", "closed"]),
          mergedAt: z.string().nullable(),
        }),
      ),
    })
    .optional(),
});
export type TicketView = z.infer<typeof ticketViewSchema>;

/** A pull request as `ob tracker prs --json` prints it. */
export const pullRequestSchema = ticketViewSchema.shape.pullRequests.element;
export type PullRequest = z.infer<typeof pullRequestSchema>;

/** A build's stages, in order, as the ob CLI's work record holds them. */
export const STAGES = [
  "understanding",
  "setting_criteria",
  "designing",
  "planning_tasks",
  "building",
  "delivering",
  "delivered",
  "abandoned",
] as const;
export type Stage = (typeof STAGES)[number];

const designSchema = z.object({ title: z.string(), url: z.string() });
export const criterionSchema = z.object({
  text: z.string(),
  status: z.enum(["pending", "passed", "failed", "skipped_by_owner"]),
});
export const taskSchema = z.object({
  title: z.string(),
  state: z.enum(["pending", "building", "verifying", "done"]),
});
const blockerSchema = z.object({
  needs: z.string(),
  /** What stays blocked without it, and what the build already tried. */
  why: z.string().optional(),
  /** A question only the owner can answer, its recommended option first. */
  question: z.object({ text: z.string(), options: z.array(z.string()) }).optional(),
  /** "supervisor" on the manual-dive blocker the supervisor records when its nudges fail (GH-38). */
  by: z.literal("supervisor").optional(),
  opened_at: z.string(),
  cleared_at: z.string().nullable(),
});
export type Criterion = z.infer<typeof criterionSchema>;
export type Blocker = z.infer<typeof blockerSchema>;

/** One record of `ob work list --json --all`: a build's work record. */
export const workRecordSchema = z.looseObject({
  id: z.string(),
  sessions: z.array(z.string()),
  ticket: z.string().optional(),
  /** "setup" for a /ob:hello setup (GH-1153); a build's record has none. */
  kind: z.enum(["setup"]).optional(),
  stage: z.enum(STAGES),
  requirements: z.string(),
  designs: z.array(designSchema),
  criteria: z.array(criterionSchema),
  tasks: z.array(taskSchema),
  prs: z.array(z.string()),
  blockers: z.array(blockerSchema),
  updated_at: z.string(),
});
export type WorkRecordJson = z.input<typeof workRecordSchema>;
type WorkRecord = z.infer<typeof workRecordSchema>;

/** One ob session, as the snapshot holds it (supervisor design, "Work facts"). */
export const sessionFactsSchema = z.object({
  id: z.string(),
  /** The served project's folder, or null when the session's project isn't served. */
  projectDir: z.string().nullable(),
  projectName: z.string().nullable(),
  /** The session's working folder. */
  folder: z.string().nullable(),
  title: z.string(),
  /** As the dashboard computes it. */
  status: sessionStatusSchema,
  /** Whose process runs it: the command center's runner, another program, or none. */
  process: z.enum(["command_center", "elsewhere"]).nullable(),
  /** When the runner's process started, while it runs the session. */
  processStartedAt: z.number().nullable(),
  /** When the supervisor last saw a process run it; null when it never has. */
  processSeenAt: z.number().nullable(),
  /** When the transcript last changed, as the dashboard's last active time. */
  lastEntryAt: z.number().nullable(),
  /** Its last reply, read only while it waits for the owner. */
  lastMessage: z.string().nullable(),
  usageResetsAt: z.number().nullable(),
  /** When the run record first recorded it, or the supervisor first found it in a work record. */
  firstRunAt: z.number(),
  /** The work in progress that lists it and changed last, else the last-changed record that lists it. */
  workId: z.string().nullable(),
  /** Where the supervisor found it: the run record, or a work record's sessions. Absent reads as the run record. */
  origin: z.enum(["command_center", "work_record"]).optional(),
  /** What it waits on the owner for: a question with its options, or a permission prompt's tool and command. */
  waitingOn: z.string().nullable().optional(),
  /** Whether a process runs it and its turn has ended. */
  turnOver: z.boolean().optional(),
  /** The background work its process started and hasn't seen end (GH-98). */
  background: z.array(backgroundFactsSchema).optional(),
});
export type SessionFacts = z.infer<typeof sessionFactsSchema>;
export type SessionOrigin = NonNullable<SessionFacts["origin"]>;

/** One build's work record with its ticket and pull requests, as the snapshot holds it. */
export const workFactsSchema = z.object({
  id: z.string(),
  projectDir: z.string(),
  ticket: z.string().nullable(),
  /** "setup" for a /ob:hello setup (GH-1153); absent for a build. */
  kind: z.enum(["setup"]).optional(),
  stage: z.enum(STAGES),
  requirements: z.string(),
  designs: z.array(designSchema),
  criteria: z.array(criterionSchema),
  tasks: z.array(taskSchema),
  prs: z.array(z.string()),
  blockers: z.array(blockerSchema),
  updatedAt: z.number(),
  sessions: z.array(z.string()),
  ticketView: ticketViewSchema.nullable(),
  /** The record's pull requests as GitHub shows them, read with the ticket. */
  pullRequests: z.array(pullRequestSchema),
  /** Other pull requests the build's open blockers name, as GitHub shows them (GH-1040). */
  blockerPrs: z.array(pullRequestSchema).optional(),
  /** When the ticket and pull requests were last read, and the record's `updatedAt` then. */
  ticketReadAt: z.number().nullable(),
  ticketReadFor: z.number().nullable(),
  /** Why the last read failed; null after a read that worked. */
  trackerError: z.string().nullable(),
  /** The pull requests that went ready, the earlier ones kept, so a restart sends none again. */
  readyPrs: z.array(z.string()),
  /** Whether a read of the build's pull requests has worked yet: until one does, none counts as newly ready. */
  prsRead: z.boolean(),
  /** The furthest stage the build reached, so going back a stage and forward again raises nothing twice. */
  reached: z.enum(STAGES),
});
export type WorkFacts = z.infer<typeof workFactsSchema>;

/** The work on the machine at one moment. `obErrors`: why `ob` failed, by project folder. */
export type Snapshot = {
  at: number;
  sessions: Record<string, SessionFacts>;
  work: Record<string, WorkFacts>;
  obErrors: Record<string, string>;
};

export const EMPTY_SNAPSHOT: Snapshot = { at: 0, sessions: {}, work: {}, obErrors: {} };

/** The piece of work a session is reported under. */
export const keyOf = (s: SessionFacts): WorkKey =>
  s.workId === null ? `session:${s.id}` : `work:${s.workId}`;

/** The later of two stages; an abandoned build keeps the furthest stage it reached before. */
export const furthest = (a: Stage, b: Stage): Stage =>
  b === "abandoned" ? a : STAGES.indexOf(b) > STAGES.indexOf(a) ? b : a;

/** Whether a build is still in progress: neither delivered nor abandoned. */
export const inProgress = (w: { stage: Stage }): boolean =>
  w.stage !== "delivered" && w.stage !== "abandoned";

/**
 * The blockers the build still waits on: none once it is delivered or abandoned, since a build that
 * is over waits on nothing, whatever it left uncleared.
 */
export const openBlockers = (
  w: { blockers: readonly Blocker[]; stage?: Stage } | null,
): Blocker[] =>
  w?.stage !== undefined && !inProgress({ stage: w.stage })
    ? []
    : (w?.blockers ?? []).filter((b) => b.cleared_at === null);

/**
 * Whether a session whose turn ended waits, whatever background work it has open (GH-98): its build
 * waits on the owner, or none of that work can end by itself.
 */
const waitsDespiteBackground = (
  background: readonly BackgroundFacts[],
  w: WorkFacts | null,
): boolean => openBlockers(w).length > 0 || allDead(background);

/** The snapshot's sessions that wait once their turn ends, whatever background work they have open. */
export const waitingSessions = (snapshot: Snapshot): ReadonlySet<string> =>
  new Set(
    Object.values(snapshot.sessions)
      .filter((s) =>
        waitsDespiteBackground(
          s.background ?? [],
          s.workId === null ? null : (snapshot.work[s.workId] ?? null),
        ),
      )
      .map((s) => s.id),
  );

/** The ob commands the snapshot reads; each rejects when ob is missing, fails or prints something else. */
export type ObCommands = {
  workList: (dir: string) => Promise<WorkRecord[]>;
  trackerShow: (dir: string, ticket: string) => Promise<TicketView>;
  pullRequests: (dir: string, prs: readonly string[]) => Promise<PullRequest[]>;
};

export const runOb = (ob: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      ob,
      args,
      { cwd, env, timeout: OB_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) return resolve(stdout);
        const said = stderr.trim().split("\n").slice(-3).join(" ");
        reject(new Error(said === "" ? error.message : `${error.message.split("\n")[0]}: ${said}`));
      },
    );
  });

const parsed = <T>(schema: z.ZodType<T>, stdout: string, what: string): T => {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new Error(`${what} printed no JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success) throw new Error(`${what} printed unexpected JSON: ${result.error.message}`);
  return result.data;
};

/**
 * `ob work list --json --all`, `ob tracker show <ticket> --json` and `ob tracker prs <ref,…> --json`, run in the project's
 * folder with `ob()`, the command the settings name, read on each call.
 */
export const obCommands = (ob: () => string, env: NodeJS.ProcessEnv): ObCommands => ({
  workList: async (dir) =>
    parsed(
      z.array(workRecordSchema),
      await runOb(ob(), ["work", "list", "--json", "--all"], dir, env),
      "ob work list",
    ),
  trackerShow: async (dir, ticket) =>
    parsed(
      ticketViewSchema,
      await runOb(ob(), ["tracker", "show", ticket, "--json"], dir, env),
      "ob tracker show",
    ),
  pullRequests: async (dir, prs) =>
    parsed(
      z.array(pullRequestSchema),
      await runOb(ob(), ["tracker", "prs", prs.join(","), "--json"], dir, env),
      "ob tracker prs",
    ),
});

/** What the command center's index holds of one session (`ProjectRepository.getChatSession`). */
export type SessionSource = {
  projectId: string;
  title: string;
  cwd: string | null;
  filePath: string;
  fileMtimeMs: number;
  lastEntryKind: LastEntryKind;
  backgroundSinceMs: number | null;
  backgroundTasks: readonly BackgroundTask[];
  usageLimit: UsageLimit | null;
};

export type CollectorDeps = {
  /** The run record's sessions: every session the command center started. */
  runSessions: () => readonly { sessionId: string; firstRunAt: number }[];
  /** Sessions the relays table holds, which the command center ran only to carry messages. */
  relaySessions: () => ReadonlySet<string>;
  /** The index's facts of each session it holds, looked up in one go. */
  sessions: (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, SessionSource>>;
  /** The projects the command center serves. */
  projects: () => readonly { id: string; dir: string; name: string }[];
  /** What runs now, as the dashboard reads it. */
  live: () => LiveSessions;
  ob: ObCommands;
  /** The last reply in a transcript; the end of the file is read. */
  lastMessage?: (filePath: string) => string | null;
  /** What a transcript's last tool call asks of the owner; the end of the file is read. */
  lastAsk?: (filePath: string) => string | null;
  /** What open background tasks do now, from their processes. */
  background?: typeof readBackground;
  now?: () => number;
};

/** An ISO time in milliseconds; 0 for one that doesn't parse. */
export const ms = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The last reply in the transcript's end, or null. */
export const lastReplyIn = (filePath: string): string | null => {
  const { entries } = readTranscriptTail(filePath, null);
  const reply = entries.findLast((e) => e.kind === "reply");
  return reply?.kind === "reply" ? reply.text.slice(0, LAST_MESSAGE_CHARS) : null;
};

/** A question with its option labels, as the owner reads what a session asks. */
const questionText = (
  questions: readonly { question: string; options: readonly { label: string }[] }[],
) =>
  questions.map((q) => `${q.question} (${q.options.map((o) => o.label).join(" / ")})`).join("\n");

const inputField = (input: unknown, key: string): string | null => {
  if (typeof input !== "object" || input === null || !(key in input)) return null;
  const v: unknown = Reflect.get(input, key);
  return typeof v === "string" ? v : null;
};

/** What a permission prompt asks: the tool and its command, file path or description. */
const permissionText = (tool: string, input: unknown): string => {
  const what =
    inputField(input, "command") ??
    inputField(input, "file_path") ??
    inputField(input, "description");
  return what === null ? tool : `${tool}: ${what}`;
};

const askQuestionsSchema = z.object({
  questions: z.array(
    z.object({ question: z.string(), options: z.array(z.object({ label: z.string() })) }),
  ),
});

/** What an open runner request asks of the owner. */
export const requestText = (request: RunnerRequest): string =>
  request.kind === "question"
    ? questionText(request.questions)
    : permissionText(request.tool, request.input);

const toolUseSchema = z.object({
  type: z.literal("tool_use"),
  name: z.string(),
  input: z.unknown(),
});
const messageLineSchema = z.object({
  message: z.object({ role: z.string(), content: z.union([z.string(), z.array(z.unknown())]) }),
});

/** How much of a transcript's end `lastAskIn` reads. */
const ASK_TAIL_BYTES = 256 * 1024;

/**
 * What the transcript's last tool call asks of the owner: an AskUserQuestion's questions and
 * options, or another tool's name and command. Null when the last line holding a message is not an
 * assistant entry ending on a tool call.
 */
export const lastAskIn = (filePath: string): string | null => {
  const fd = openSync(filePath, "r");
  let text: string;
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, ASK_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    text = buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  for (const line of lines.toReversed()) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const parsedLine = messageLineSchema.safeParse(json);
    if (!parsedLine.success) continue;
    const { role, content } = parsedLine.data.message;
    if (role !== "assistant" || typeof content === "string") return null;
    const tool = toolUseSchema.safeParse(content.at(-1));
    if (!tool.success) return null;
    if (tool.data.name === "AskUserQuestion") {
      const asked = askQuestionsSchema.safeParse(tool.data.input);
      return asked.success ? questionText(asked.data.questions) : tool.data.name;
    }
    return permissionText(tool.data.name, tool.data.input);
  }
  return null;
};

/** Statuses whose snapshot carries the session's last message, for a needs-you. */
const WAITS: ReadonlySet<SessionStatus> = new Set([
  "needs_approval",
  "waiting_for_input",
  "usage_limit",
]);

/**
 * Collects the work on the machine (supervisor design, "Work facts"): ob's work records in progress
 * of every served project, every ob session (the command center's, and each one a record lists)
 * with what it computes of each, linked to records by their `sessions` list, and each piece of work
 * in progress's ticket.
 */
export class SnapshotCollector {
  private readonly deps: CollectorDeps;
  /** Last replies by transcript, read again only when the transcript changed. */
  private readonly replies = new Map<string, { mtime: number; text: string | null }>();
  /** What each transcript's last tool call asks, read again only when the transcript changed. */
  private readonly asks = new Map<string, { mtime: number; text: string | null }>();

  constructor(deps: CollectorDeps) {
    this.deps = deps;
  }

  async collect(prev: Snapshot): Promise<Snapshot> {
    const now = (this.deps.now ?? Date.now)();
    const projects = this.deps.projects();
    const relays = this.deps.relaySessions();
    const started = this.deps.runSessions().filter((r) => !relays.has(r.sessionId));
    const { work, obErrors } = await this.workRecords(projects, prev, now);
    // Every ob session: the command center's, then each one a kept work record lists.
    const found: { sessionId: string; firstRunAt: number; origin: SessionOrigin }[] = started.map(
      (r) => ({ ...r, origin: "command_center" }),
    );
    const ids = new Set(found.map((r) => r.sessionId));
    for (const w of Object.values(work))
      for (const id of w.sessions) {
        if (ids.has(id) || relays.has(id)) continue;
        ids.add(id);
        found.push({
          sessionId: id,
          firstRunAt: prev.sessions[id]?.firstRunAt ?? now,
          origin: "work_record",
        });
      }
    const live = this.deps.live();
    const sources = await this.deps.sessions([...ids]);
    const background = await this.background(sources, live, prev, now);
    const sessions: Record<string, SessionFacts> = {};
    for (const { sessionId, firstRunAt, origin } of found) {
      if (sessionId in sessions) continue;
      const src = sources.get(sessionId);
      if (src === undefined) continue;
      sessions[sessionId] = this.sessionFacts(
        sessionId,
        firstRunAt,
        origin,
        src,
        projects.find((p) => p.id === src.projectId) ?? null,
        live,
        prev.sessions[sessionId],
        background.filter((b) => src.backgroundTasks.some((t) => t.id === b.id)),
        work,
        now,
      );
    }
    await Promise.all(Object.values(work).map((w) => this.readTicket(w, prev.work[w.id], now)));
    return { at: now, sessions, work, obErrors };
  }

  /**
   * The work records of every served project that are in progress, and those the previous snapshot
   * held that were in progress or finished less than a day ago: work that finishes is seen finishing,
   * and the next morning summary still finds what was delivered.
   */
  private async workRecords(projects: readonly { dir: string }[], prev: Snapshot, now: number) {
    const work: Record<string, WorkFacts> = {};
    const obErrors: Record<string, string> = {};
    for (const { dir } of projects) {
      let records: WorkRecord[];
      try {
        records = await this.deps.ob.workList(dir);
      } catch (error) {
        obErrors[dir] = errorText(error);
        // A read that failed keeps the project's builds as they were, so nothing they raised is closed or raised again.
        for (const w of Object.values(prev.work)) if (w.projectDir === dir) work[w.id] = w;
        continue;
      }
      for (const r of records) {
        // Two served folders of one repository share its records.
        if (r.id in work) continue;
        const before = prev.work[r.id];
        const kept = before !== undefined && (inProgress(before) || now - ms(r.updated_at) < DAY);
        if (!inProgress(r) && !kept) continue;
        work[r.id] = {
          id: r.id,
          projectDir: dir,
          ticket: r.ticket ?? null,
          ...(r.kind === undefined ? {} : { kind: r.kind }),
          stage: r.stage,
          requirements: r.requirements,
          designs: r.designs,
          criteria: r.criteria,
          tasks: r.tasks,
          prs: r.prs,
          blockers: r.blockers,
          updatedAt: ms(r.updated_at),
          sessions: r.sessions,
          ticketView: null,
          pullRequests: [],
          ticketReadAt: null,
          ticketReadFor: null,
          trackerError: null,
          readyPrs: [],
          prsRead: false,
          reached: r.stage,
        };
      }
    }
    return { work, obErrors };
  }

  /** What the open background tasks each session's current process started do now. */
  private background(
    sources: ReadonlyMap<string, SessionSource>,
    live: LiveSessions,
    prev: Snapshot,
    now: number,
  ): Promise<BackgroundFacts[]> {
    const tasks = [...sources].flatMap(([id, src]) => {
      const startedAt = (live.runner(id) ?? live.terminal.get(id))?.startedAt ?? null;
      return startedAt === null ? [] : src.backgroundTasks.filter((t) => t.startedAt >= startedAt);
    });
    const before = Object.values(prev.sessions).flatMap((s) => s.background ?? []);
    return (this.deps.background ?? readBackground)(tasks, before, now);
  }

  private sessionFacts(
    id: string,
    firstRunAt: number,
    origin: SessionOrigin,
    src: SessionSource,
    project: { dir: string; name: string } | null,
    live: LiveSessions,
    before: SessionFacts | undefined,
    background: BackgroundFacts[],
    work: Record<string, WorkFacts>,
    now: number,
  ): SessionFacts {
    const workId = linkedWork(id, work);
    const waits = waitsDespiteBackground(
      background,
      workId === null ? null : (work[workId] ?? null),
    );
    const status = sessionStatus(
      {
        id,
        lastEntryKind: src.lastEntryKind,
        backgroundSinceMs: src.backgroundSinceMs,
        usageLimit: src.usageLimit,
      },
      { ...live, waits: () => waits },
    );
    const run = live.runner(id);
    const process = run !== null ? "command_center" : live.terminal.has(id) ? "elsewhere" : null;
    return {
      id,
      projectDir: project?.dir ?? null,
      projectName: project?.name ?? null,
      folder: src.cwd,
      title: src.title,
      status,
      process,
      processStartedAt: run?.startedAt ?? null,
      processSeenAt: process !== null ? now : (before?.processSeenAt ?? null),
      lastEntryAt: src.fileMtimeMs,
      lastMessage: WAITS.has(status) ? this.lastReply(src.filePath, src.fileMtimeMs) : null,
      usageResetsAt: src.usageLimit?.resetsAtMs ?? null,
      firstRunAt,
      workId,
      origin,
      waitingOn: this.waitingOn(id, src, live),
      turnOver: run === null ? live.terminal.get(id)?.state === "idle" : run.phase === "idle",
      background,
    };
  }

  /**
   * What the session waits on the owner for: the runner's open request, or, for a session another
   * program runs that `claude agents` reports waiting, its transcript's last tool call.
   */
  private waitingOn(id: string, src: SessionSource, live: LiveSessions): string | null {
    if (live.runner(id) !== null) {
      const request = live.waiting.has(id) ? (live.request?.(id) ?? null) : null;
      return request === null ? null : requestText(request);
    }
    if (live.terminal.get(id)?.state !== "waiting") return null;
    const known = this.asks.get(src.filePath);
    if (known?.mtime === src.fileMtimeMs) return known.text;
    let text: string | null;
    try {
      text = (this.deps.lastAsk ?? lastAskIn)(src.filePath);
    } catch {
      text = null;
    }
    this.asks.set(src.filePath, { mtime: src.fileMtimeMs, text });
    return text;
  }

  private lastReply(filePath: string, mtime: number): string | null {
    const known = this.replies.get(filePath);
    if (known?.mtime === mtime) return known.text;
    let text: string | null;
    try {
      text = (this.deps.lastMessage ?? lastReplyIn)(filePath);
    } catch {
      text = null;
    }
    this.replies.set(filePath, { mtime, text });
    return text;
  }

  /**
   * The state of each pull request the build's open blockers name, read one at a time: a `#<number>`
   * that is an issue, not a pull request, is left out.
   */
  private async blockerPrs(w: WorkFacts): Promise<PullRequest[]> {
    const out: PullRequest[] = [];
    for (const ref of blockerPrRefs(w))
      try {
        out.push(...(await this.deps.ob.pullRequests(w.projectDir, [ref])));
      } catch {
        // Not a pull request, or unreadable now: the next read tries again.
      }
    return out;
  }

  /** Reads the ticket and pull requests of a build in progress when due; otherwise carries the last read over. */
  private async readTicket(w: WorkFacts, before: WorkFacts | undefined, now: number) {
    if (before !== undefined) {
      w.ticketView = before.ticketView;
      w.pullRequests = before.pullRequests;
      w.blockerPrs = before.blockerPrs ?? [];
      w.ticketReadAt = before.ticketReadAt;
      w.ticketReadFor = before.ticketReadFor;
      w.trackerError = before.trackerError;
    }
    const due =
      inProgress(w) &&
      (w.ticketReadAt === null ||
        now - w.ticketReadAt >= TICKET_READ_MS ||
        w.ticketReadFor !== w.updatedAt ||
        before?.ticket !== w.ticket);
    if (due) {
      const errors: string[] = [];
      try {
        w.ticketView =
          w.ticket === null ? null : await this.deps.ob.trackerShow(w.projectDir, w.ticket);
      } catch (error) {
        errors.push(errorText(error));
      }
      try {
        w.pullRequests =
          w.prs.length === 0 ? [] : await this.deps.ob.pullRequests(w.projectDir, w.prs);
        w.prsRead = true;
      } catch (error) {
        errors.push(errorText(error));
      }
      w.blockerPrs = await this.blockerPrs(w);
      w.trackerError = errors.length === 0 ? null : errors.join("; ");
      w.ticketReadAt = now;
      w.ticketReadFor = w.updatedAt;
    }
    w.prsRead ||= before?.prsRead ?? false;
    w.reached = furthest(before?.reached ?? w.stage, w.stage);
    w.readyPrs = readyPrsOf(before, w);
  }
}

/** A pull request's URL, or its `#<number>`, in a blocker's text. */
const PR_REF = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|#\d+\b/g;

/** Everything a blocker says: what it needs, why, and its question with its options. */
export const blockerText = (b: Blocker): string =>
  [b.needs, b.why ?? "", b.question?.text ?? "", ...(b.question?.options ?? [])].join("\n");

/** The pull requests the build's open blockers name that its record doesn't list, by URL or `#<number>`. */
export const blockerPrRefs = (w: WorkFacts): string[] => {
  const refs = new Set(openBlockers(w).flatMap((b) => blockerText(b).match(PR_REF) ?? []));
  return [...refs].filter((r) => !w.prs.some((u) => u === r || u.endsWith(`/pull/${r.slice(1)}`)));
};

/**
 * The work a session links to: of the records that list it, the work in progress that changed
 * last, else the record that changed last, else none.
 */
const linkedWork = (sessionId: string, work: Record<string, WorkFacts>): string | null => {
  const listing = Object.values(work)
    .filter((w) => w.sessions.includes(sessionId))
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
  return (listing.find(inProgress) ?? listing[0])?.id ?? null;
};

/**
 * The pull requests of the build that went ready, the earlier ones kept: each one GitHub shows open
 * and not a draft, or merged, for the first time is added, so a restart never sends one again.
 */
export const readyPrsOf = (before: WorkFacts | undefined, w: WorkFacts): string[] => {
  const out = [...(before?.readyPrs ?? [])];
  for (const pr of w.pullRequests) {
    if (out.includes(pr.url)) continue;
    if (pr.state === "merged" || (pr.state === "open" && !pr.draft)) out.push(pr.url);
  }
  return out;
};
