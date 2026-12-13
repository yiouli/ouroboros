import {
  type DmButton,
  escapeMrkdwn,
  type IncomingMessage,
  markdownToMrkdwn,
  type Messenger,
  type Overview,
  type ThreadRef,
  type WorkCard,
} from "@pixie/command-center-relay";
import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import type { WriterWork } from "./ai.ts";
import type { CheckNotice } from "./Checks.ts";
import { errorText, isWorkKey, lastActive, localTime } from "./common.ts";
import { deliver, type DeliverDeps } from "./deliver.ts";
import { needCause, type Piece, pieces, sessionOf, type SupervisorEvent } from "./events.ts";
import { shownOverview, workOf } from "./Reports.ts";
import { DEFAULT_SETTINGS, type SupervisorSettings } from "./settings.ts";
import {
  type Blocker,
  EMPTY_SNAPSHOT,
  inProgress,
  openBlockers,
  type SessionFacts,
  type WorkKey,
} from "./Snapshot.ts";
import type { SupervisorDb } from "./SupervisorDb.ts";

const HOUR = 3_600_000;
/** How far back the first catch-up reads, with nothing handled yet (supervisor design, "Messenger"). */
const FIRST_LOOK_BACK_MS = 24 * HOUR;
/** How old a thread may be for the catch-up to read the replies under it. */
const ROOTS_MS = 7 * 24 * HOUR;
/** A session no work record lists counts as work in progress while it was active this recently. */
const SESSION_IN_PROGRESS_MS = 24 * HOUR;
/** The session's last replies a question's facts carry, and how much of each. */
const RECENT_MESSAGES = 3;
const RECENT_MESSAGE_CHARS = 2000;
/** The `sent` row's work key for an answer about all the work. */
const MACHINE_KEY = "machine";

/** Every question or decision the supervisor passes to a session opens with this (implementation, "Messages to sessions"). */
export const PASSING_ON = "From the command center's supervisor, passing on the owner's words";
const ASK_TAIL =
  "Answer in one short paragraph, which the supervisor passes back to the owner. Then carry on.";

/**
 * Whether the session waits for an approval only the owner can give, in its channel (supervisor
 * design, "Owner's questions and decisions"): a permission prompt or a question with buttons.
 */
const waitsForOwnerApproval = (session: SessionFacts): boolean =>
  session.status === "needs_approval";

/** A decision as the session gets it: the owner's words unchanged. */
export const decisionText = (words: string): string => `${PASSING_ON}:\n\n${words}`;

/** A Slack ts for a time in milliseconds. */
const tsOf = (ms: number): string => `${Math.floor(ms / 1000)}.000000`;

/** The work as the owner's messages name it: its ticket, else its title. */
const nameOf = (piece: Piece): string => piece.work?.ticket ?? workOf(piece).title;

/** The work's name for a direct message, which is posted as Slack mrkdwn. */
const dmNameOf = (piece: Piece): string => escapeMrkdwn(nameOf(piece));

export type OwnerThreadsDeps = {
  messenger: Pick<
    Messenger,
    "postDm" | "post" | "delete" | "ownerDm" | "setThreadStatus" | "dmHistory" | "markReceived"
  >;
  db: SupervisorDb;
  machine: string;
  log: (msg: string) => void;
  /**
   * The supervisor agents (GH-1099): `send` gives a thread's agent session a message, starting it
   * for a thread's first, and `stop` ends its process. `name` is the agent definition each session
   * runs as. Without them, or while supervisor.yaml sets `enabled: false`, every message gets one
   * line saying the supervisor is off.
   */
  agent?: {
    name: string;
    newSessionId: () => string;
    send: (sessionId: string, text: string, first: boolean) => Promise<void>;
    stop: (sessionId: string) => void;
  };
  /** The runner, which takes the owner's words to a session as the supervisor's, resuming it when no process runs it. */
  runner?: DeliverDeps["runner"] & { inTurn: (sessionId: string) => boolean };
  /** Sends text to a session another program runs, such as a terminal, as a message between Claude Code sessions. */
  peers: DeliverDeps["peers"];
  /**
   * The owner's words typed under a session's open request (GH-1017): an open question takes them as
   * its answer, an open permission is denied.
   */
  requests?: {
    typed: (
      sessionId: string,
      text: string,
      person: { id: string },
    ) => Promise<"answered" | "denied" | "none">;
  };
  /** The session's transcript entries, from the end of its transcript in the index. */
  entries?: (sessionId: string) => readonly MirrorEntry[] | Promise<readonly MirrorEntry[]>;
  settings?: () => SupervisorSettings;
  now?: () => number;
  /** The people whose clicks the supervisor takes; without it, every click is taken. */
  owners?: readonly string[];
  /** Drops a build, as `ob work abandon <id>` run in its project's folder. */
  abandon?: (dir: string, workId: string) => Promise<void>;
  /** The projects set up on this machine, which a session the owner asks for starts in. */
  projects?: () => { name: string; dir: string }[];
  /** Starts a new session in `dir` with its first message, as New session does. */
  startSession?: (s: { dir: string; firstMessage: string }) => Promise<{ sessionId: string }>;
  /** The overview of all work from the latest snapshot; null before the first. */
  overview?: () => Overview | null;
  /** Leaves a blocker the owner answered off its build's status message, or puts it back (GH-1135). */
  answered?: (key: WorkKey, openedAt: string, on: boolean) => Promise<void>;
};

/** The points a supervisor agent can watch a build reach (GH-1099), as the owner reads them. */
export const WATCH_POINTS = {
  requirements: "requirements understood",
  criteria: "completion criteria set",
  design: "a design ready",
  tasks: "tasks planned",
  pull_request: "a pull request ready for review",
  merged: "a pull request merged",
  delivered: "delivered",
  blocker: "a blocker only you can clear",
  stopped: "stopped on blockers",
} as const;
export type WatchPoint = keyof typeof WATCH_POINTS;
export const isWatchPoint = (p: string): p is WatchPoint => Object.hasOwn(WATCH_POINTS, p);

const MILESTONE_POINTS: Partial<Record<number, WatchPoint>> = {
  2: "requirements",
  3: "criteria",
  4: "design",
  5: "tasks",
  7: "merged",
  9: "delivered",
};

/** The watch point an event is a build reaching, with its link; null for any other event. */
const reached = (
  e: SupervisorEvent,
): { key: WorkKey; point: WatchPoint; link: string | null } | null => {
  if (e.kind === "milestone") {
    const point = MILESTONE_POINTS[e.milestone];
    return point === undefined ? null : { key: e.key, point, link: e.link };
  }
  if (e.kind === "review") return { key: e.key, point: "pull_request", link: e.url };
  if (e.kind === "need") return { key: e.key, point: "blocker", link: null };
  if (e.kind === "halted") return { key: e.key, point: "stopped", link: null };
  return null;
};

/** What Resume passes on to the session, as the owner's words. */
export const RESUME_WORDS =
  "Please carry on with this work now. If something only I can do or approve stops you, or a question only I can answer, call work_block with what I do and why. Any other question is yours to decide: take the best option and carry on.";
/** What Abandon passes on to the session, as the owner's words. */
export const ABANDON_WORDS =
  "The owner abandoned this work. Stop working on it, and end your turn.";

/**
 * The owner's direct messages with the bot. Each thread has its own supervisor agent (GH-1099),
 * which gets every message in it and acts through the public methods here: replies, questions with
 * buttons, the overview, starting a session, and the owner's words passed on to a session, whose
 * answer comes back in the thread. A reply under a build's open request answers it first. Every
 * message is recorded in `handled` before it goes on; at each reconnect the messages sent
 * meanwhile are read back and handed on.
 */
export class OwnerThreads {
  private readonly deps: OwnerThreadsDeps;
  private statusFailed = false;
  /** The threads something was posted in since their agent's turn started. */
  private readonly postedIn = new Set<string>();

  constructor(deps: OwnerThreadsDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private settings(): SupervisorSettings {
    return (this.deps.settings ?? (() => DEFAULT_SETTINGS))();
  }

  /**
   * Hands an owner's direct message to its thread's supervisor agent (GH-1099), unless it was
   * already handled or it answers a build's open question. A thread's first message starts the
   * agent; a later one resumes it when its process has ended.
   */
  async message(m: IncomingMessage): Promise<void> {
    const { db, agent } = this.deps;
    const root = m.thread.root ?? m.at.id;
    if (!db.markHandled(m.at.id, m.thread.root ?? null, this.now())) return;
    if (await this.answeredRequest(m, root)) return;
    // `enabled` is read at every message, so turning the supervisor on in supervisor.yaml applies at once.
    if (agent === undefined || !this.settings().enabled) {
      await this.post(
        `The supervisor is off on ${this.deps.machine}, so I can't answer questions or pass decisions on here. Turn it on with \`enabled: true\` in supervisor.yaml (\`command-center setup supervisor --enabled true\`); no restart is needed.`,
        root,
      );
      return;
    }
    const known = db.agentSessionOf(root);
    const sessionId = known ?? agent.newSessionId();
    if (known === null) db.addAgentThread(root, sessionId, this.now());
    const under = known === null && m.thread.root !== undefined ? this.under(m.thread.root) : "";
    await this.status({ channel: m.thread.channel, root }, "is thinking…");
    try {
      await agent.send(sessionId, `${under}The owner wrote:\n\n${m.text}`, known === null);
    } catch (error) {
      await this.status({ channel: m.thread.channel, root }, "");
      await this.post(
        `I couldn't answer just now: ${errorText(error)}. Please send it again.`,
        root,
      );
    }
  }

  /**
   * What the supervisor's message a new thread is under was about, for the thread's agent, with
   * that message's text so the agent knows what "the second one" is. A status message's saved text
   * is its card's data, which the build's key already gives.
   */
  private under(root: string): string {
    const there = this.deps.db.latestInThread(root);
    if (there === null) return "";
    const found = isWorkKey(there.work_key) ? this.pieceOf(there.work_key) : null;
    const about =
      found === null
        ? "This thread is under the supervisor's message about all the work."
        : `This thread is under the supervisor's message about ${nameOf(found.piece)} (work key ${found.key}).`;
    const message = this.deps.db.sentRows().find((r) => r.ts === root);
    const text = message?.kind === "root" ? null : (message?.text ?? null);
    return text === null ? `${about}\n\n` : `${about} That message reads:\n\n${text}\n\n`;
  }

  /** An agent session's turn started: the thread has had nothing posted in it during this turn. */
  agentTurnStarted(sessionId: string): void {
    const root = this.deps.db.agentRootOf(sessionId);
    if (root !== null) this.postedIn.delete(root);
  }

  /**
   * An agent session's turn ended with `text` as its final text. The owner reads only what is
   * posted in the thread, so when the turn posted nothing there, the text is posted; either way the
   * thread's status line is cleared.
   */
  async agentTurnEnded(sessionId: string, text: string): Promise<void> {
    const root = this.deps.db.agentRootOf(sessionId);
    if (root === null) return;
    if (!this.postedIn.has(root) && text.trim() !== "") await this.post(text, root);
    this.postedIn.delete(root);
    await this.status({ channel: (await this.deps.messenger.ownerDm()).id, root }, "");
  }

  /**
   * An agent session's process started with Claude Code's `agents`. Without its agent definition
   * Claude Code runs its default agent instead, so the process is stopped before it answers, and
   * the owner is told in the thread.
   */
  async agentStarted(sessionId: string, agents: readonly string[]): Promise<void> {
    const { agent, db } = this.deps;
    const root = db.agentRootOf(sessionId);
    if (agent === undefined || root === null || agents.includes(agent.name)) return;
    agent.stop(sessionId);
    this.deps.log(
      `[Supervisor] Claude Code didn't load the supervisor agent ${agent.name} for session ${sessionId}, so it was stopped; check that the plugin folder the runner passes holds agents/supervisor.md`,
    );
    await this.status({ channel: (await this.deps.messenger.ownerDm()).id, root }, "");
    await this.post(
      `I can't answer here: Claude Code didn't load the supervisor agent \`${agent.name}\` on ${this.deps.machine}. Update or reinstall the command center, then send your message again.`,
      root,
    );
  }

  /** A supervisor agent's reply in its thread (GH-1099); false when it couldn't be posted. */
  async reply(text: string, root: string, buttons?: DmButton[]): Promise<boolean> {
    const at = await this.post(text, root, buttons);
    if (at !== null) await this.status({ channel: at.channel, root }, "");
    return at !== null;
  }

  /** A supervisor agent's question with one button per option, kept so the owner's click finds its thread (GH-1099). */
  async ask(question: string, options: readonly string[], root: string): Promise<boolean> {
    const buttons = options.map((o) => ({ action: "agent_choice", label: o, value: o }));
    const at = await this.post(question, root, buttons);
    if (at === null) return false;
    this.deps.db.addSent({
      workKey: MACHINE_KEY,
      kind: "answer",
      channel: at.channel,
      ts: at.id,
      threadTs: root,
      sentAt: this.now(),
      text: question,
    });
    return true;
  }

  /** The work in progress, each piece with its key, as a supervisor agent lists it (GH-1099). */
  listWork(): ({ key: WorkKey } & WriterWork)[] {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    return [...all]
      .filter(([, p]) => this.inProgress(p))
      .map(([key, p]) => ({ key, ...workOf(p) }));
  }

  /** The piece of work a supervisor agent names by its key or its ticket, if the snapshot holds it. */
  pieceOf(work: string): { key: WorkKey; piece: Piece } | null {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    if (isWorkKey(work)) {
      const piece = all.get(work);
      return piece === undefined ? null : { key: work, piece };
    }
    const wanted = work.trim().toUpperCase();
    for (const [key, piece] of all)
      if (piece.work?.ticket?.toUpperCase() === wanted) return { key, piece };
    return null;
  }

  /** One piece's facts: its record's last change and the session's last replies (GH-1099). */
  details(piece: Piece) {
    return this.facts(piece);
  }

  /**
   * Passes the owner's words, unchanged, to the session working on `piece`, saying under `root`
   * how it went; the session's answer comes back under `root` too.
   */
  passOn(words: string, root: string, piece: Piece): Promise<boolean> {
    return this.decision(words, root, piece, false, true);
  }

  /** Watches the build `key` reach `point` for the agent of the thread `root`; the watch's id. */
  watch(root: string, key: WorkKey, point: WatchPoint): number {
    return this.deps.db.addWatch(root, key, point, this.now());
  }

  /** The watches of the thread `root`. */
  watchesOf(root: string): { id: number; work: string; point: string }[] {
    return this.deps.db
      .watches()
      .filter((w) => w.root === root)
      .map((w) => ({ id: w.id, work: w.work_key, point: w.point }));
  }

  /** Cancels the watch `id` of the thread `root`; whether it had one. */
  cancelWatch(id: number, root: string): boolean {
    return this.deps.db.removeWatch(id, root);
  }

  /** Abandon's path (GH-1017) for a supervisor agent: ob drops the build, and its session is told to stop. */
  async abandonWork(piece: Piece, root: string): Promise<boolean> {
    if (!(await this.dropBuild(piece, root))) return false;
    await this.decision(ABANDON_WORDS, root, piece, true);
    return true;
  }

  /** `ob work abandon` for the piece's build; says under `root` why not, and false, when it can't. */
  private async dropBuild(piece: Piece | undefined, root: string): Promise<boolean> {
    const w = piece?.work ?? null;
    if (w === null || this.deps.abandon === undefined) {
      await this.post("I couldn't abandon it: I can't find its build.", root);
      return false;
    }
    try {
      await this.deps.abandon(w.projectDir, w.id);
    } catch (error) {
      await this.post(`I couldn't abandon it: ${errorText(error)}.`, root);
      return false;
    }
    return true;
  }

  /**
   * The overview of all work, in the owner's direct messages: at the top level, or under `root`
   * when it answers a message there. False before the first snapshot. Only the newest overview
   * stays: the one before is deleted, and the reports edit the new one as work moves (GH-1116).
   */
  async postOverview(root?: string): Promise<boolean> {
    const overview = this.deps.overview?.() ?? null;
    if (overview === null) return false;
    const { db, messenger } = this.deps;
    const earlier = db.openSent("overview");
    const channel = (await messenger.ownerDm()).id;
    const at = await messenger.post(root === undefined ? { channel } : { channel, root }, {
      kind: "overview",
      overview,
    });
    db.addSent({
      workKey: MACHINE_KEY,
      kind: "overview",
      channel: at.channel,
      ts: at.id,
      ...(root === undefined ? {} : { threadTs: root }),
      sentAt: this.now(),
      text: shownOverview(overview),
    });
    if (root !== undefined) this.postedIn.add(root);
    for (const row of earlier) {
      await messenger.delete({ channel: row.channel, id: row.ts });
      db.forgetSent(row.id);
    }
    return true;
  }

  /** A build's status card, as a supervisor agent's show_status posts it in the thread `root`. */
  async postCard(root: string, card: WorkCard): Promise<void> {
    const channel = (await this.deps.messenger.ownerDm()).id;
    await this.deps.messenger.post({ channel, root }, { kind: "workCard", card });
    this.postedIn.add(root);
  }

  /**
   * Starts a build in the project named `picked`, a session whose first message is `/ob:build <task>`
   * (GH-37), and posts under `root` that it started, with Dive in; asks which project when none is
   * named so. The new session's id, or null.
   */
  async startIn(picked: string, task: string, root: string): Promise<string | null> {
    const projects = this.deps.projects?.() ?? [];
    const startSession = this.deps.startSession;
    if (startSession === undefined || projects.length === 0) {
      await this.post("No project is set up on this machine, so I can't start a build.", root);
      return null;
    }
    const project = projects.find((p) => p.name === picked || p.dir === picked);
    if (project === undefined) {
      await this.post(
        `Which project should it work in: ${projects.map((p) => escapeMrkdwn(p.name)).join(", ")}?`,
        root,
      );
      return null;
    }
    let sessionId: string;
    try {
      ({ sessionId } = await startSession({ dir: project.dir, firstMessage: `/ob:build ${task}` }));
    } catch (error) {
      await this.post(`I couldn't start the build: ${errorText(error)}.`, root);
      return null;
    }
    const quoted = escapeMrkdwn(task)
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    await this.post(`I started a build in *${escapeMrkdwn(project.name)}* with:\n${quoted}`, root, [
      { action: "dive", label: "Dive in", value: sessionId, dive: true },
    ]);
    return sessionId;
  }

  /** Posts under `root` a Dive in button that opens the live conversation of the session working on `piece`. */
  async offerDive(sessionId: string, piece: Piece, root: string): Promise<void> {
    await this.post(`Dive in to talk with the session working on ${dmNameOf(piece)}.`, root, [
      { action: "dive", label: "Dive in", value: sessionId, dive: true },
    ]);
  }

  /** Shows the owner their reply reached the session (SV-R39); a failed mark loses only the mark. */
  private async received(m: IncomingMessage): Promise<void> {
    await this.deps.messenger
      .markReceived(m.at)
      .catch((e: unknown) => this.deps.log(`marking a reply received: ${errorText(e)}`));
  }

  /**
   * A reply in a build's thread while its session waits on a request (GH-1017): it answers an open
   * question; it denies an open permission, and then goes to the session as the owner's words.
   * Whether the reply was handled.
   */
  private async answeredRequest(m: IncomingMessage, root: string): Promise<boolean> {
    const { db } = this.deps;
    if (this.deps.requests === undefined || m.thread.root === undefined) return false;
    const key = db.latestInThread(m.thread.root)?.work_key ?? null;
    const piece =
      key === null || !isWorkKey(key)
        ? undefined
        : pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT).get(key);
    const session = piece === undefined ? undefined : sessionOf(piece);
    if (piece === undefined || session === undefined) return false;
    const done = await this.deps.requests.typed(session.id, m.text, m.person);
    if (done === "none") return false;
    if (done === "answered") {
      await this.received(m);
      await this.post(`I answered the session's question with your words.`, root);
      return true;
    }
    if (await this.decision(m.text, root, piece, false, true)) await this.received(m);
    return true;
  }

  /** Work in progress: records in progress, and recent sessions no record lists. */
  private inProgress(piece: Piece): boolean {
    if (piece.work !== null) return inProgress(piece.work);
    return piece.sessions.some(
      (s) => s.process !== null || lastActive(s) >= this.now() - SESSION_IN_PROGRESS_MS,
    );
  }

  /** The facts of one piece of work for a question: its record's last change and the session's last replies. */
  private async facts(piece: Piece) {
    const session = sessionOf(piece);
    let recent: string[] = [];
    if (session !== undefined && this.deps.entries !== undefined) {
      try {
        recent = (await this.deps.entries(session.id))
          .flatMap((e) => (e.kind === "reply" ? [e.text.slice(0, RECENT_MESSAGE_CHARS)] : []))
          .slice(-RECENT_MESSAGES);
      } catch {
        recent = [];
      }
    }
    return {
      work: workOf(piece, session),
      updatedAt: piece.work === null ? null : localTime(piece.work.updatedAt),
      recentMessages: recent,
    };
  }

  /**
   * Resume or Abandon under Session can't be got going (GH-1017), or a blocker's option: Resume and
   * an option pass the owner's answer to the session; Abandon drops the build with ob and tells the
   * session to stop. The messenger already shows the answer is being passed on; `settle` then shows
   * what the owner did, or the buttons again when nothing was done (GH-1135).
   */
  async button(e: {
    person: { id: string };
    action: string;
    value: string;
    at: { channel: string; id: string };
    settle: (done: string | null) => Promise<void>;
  }): Promise<void> {
    let done: string | null = null;
    try {
      done = await this.clicked(e);
    } finally {
      await e.settle(done);
    }
  }

  /** What a click did, as the line that replaces its buttons; null when it did nothing. */
  private async clicked(e: {
    person: { id: string };
    action: string;
    value: string;
    at: { channel: string; id: string };
  }): Promise<string | null> {
    const { db } = this.deps;
    if (this.deps.owners !== undefined && !this.deps.owners.includes(e.person.id)) return null;
    if (e.action === "agent_choice") return this.agentChoice(e.value, e.at);
    // An option of a blocker in a blockers reply names the blocker after its build.
    const [key = "", openedAt] = e.value.split(" ");
    if (!isWorkKey(key)) return null;
    const found = db.sentRows().find((r) => r.ts === e.at.id) ?? null;
    const root = found?.thread_ts ?? e.at.id;
    const piece = pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT).get(key);
    const option = /^answer_(\d+)$/.exec(e.action);
    if (option !== null) {
      const blocker = openBlockers(piece?.work ?? null).find((b) =>
        openedAt === undefined ? needCause(b) === found?.cause : b.opened_at === openedAt,
      );
      return this.picked(Number(option[1]), key, blocker, root, piece);
    }
    if (e.action !== "resume" && e.action !== "abandon") return null;
    if (e.action === "abandon" && !(await this.dropBuild(piece, root))) return null;
    const delivered = await this.decision(
      e.action === "resume" ? RESUME_WORDS : ABANDON_WORDS,
      root,
      piece,
      true,
    );
    // The build is dropped either way once ob abandoned it; Resume stands only once delivered.
    if (!delivered && e.action === "resume") return null;
    db.closeCause(key, "blocker:cannot_resume");
    return e.action === "resume" ? "_You resumed it._" : "_You abandoned it._";
  }

  /** The owner's pick of a supervisor agent's question (GH-1099): the question keeps the pick, and the agent hears it. */
  private async agentChoice(
    option: string,
    at: { channel: string; id: string },
  ): Promise<string | null> {
    const row = this.deps.db.sentRows().find((r) => r.ts === at.id);
    const root = row?.thread_ts ?? null;
    const sessionId = root === null ? null : this.deps.db.agentSessionOf(root);
    if (row === undefined || sessionId === null || this.deps.agent === undefined) return null;
    await this.deps.agent.send(sessionId, `The owner picked: ${option}.`, false);
    return `_You picked ${escapeMrkdwn(option)}._`;
  }

  /**
   * Words the owner typed in an action's dialog: passed to the session working on the build, which
   * answers in the thread of its status message `at`.
   */
  async typed(e: {
    person: { id: string };
    at: { channel: string; id: string };
    workKey: string;
    text: string;
  }): Promise<void> {
    const { db } = this.deps;
    if (this.deps.owners !== undefined && !this.deps.owners.includes(e.person.id)) return;
    if (!isWorkKey(e.workKey)) return;
    const piece = pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT).get(e.workKey);
    await this.decision(e.text, e.at.id, piece, false, true);
  }

  /**
   * The owner's pick of a recorded blocker's option, passed to the session as their words (GH-1017).
   * Its build's status message leaves the blocker off while the pick is passed on, and lists it
   * again when the pick doesn't reach the session (GH-1135).
   */
  private async picked(
    index: number,
    key: WorkKey,
    blocker: Blocker | undefined,
    root: string,
    piece: Piece | undefined,
  ): Promise<string | null> {
    const option = blocker?.question?.options[index];
    if (blocker === undefined || option === undefined) {
      await this.post("That blocker is already cleared, so I didn't pass your pick on.", root);
      return "_Already cleared._";
    }
    await this.deps.answered?.(key, blocker.opened_at, true);
    const words = `The owner answered your blocker's question: ${option}. Call work_unblock and carry on.`;
    if (await this.decision(words, root, piece, true))
      return `_You picked ${escapeMrkdwn(option)}._`;
    await this.deps.answered?.(key, blocker.opened_at, false);
    return null;
  }

  /**
   * Passes the owner's words to the session; with `takeOver`, as for Resume and Abandon, a session
   * another program runs is taken over first (SV-R26). With `relay`, for words the owner typed, the
   * session is asked to answer, and its answer comes back in `root` (GH-1017). Whether the words
   * reached the session.
   */
  private async decision(
    words: string,
    root: string,
    piece: Piece | undefined,
    takeOver = false,
    relay = false,
  ): Promise<boolean> {
    if (piece === undefined) {
      await this.post(
        "I couldn't tell which piece of work that is for. Reply in its report's thread, or name its ticket, and I'll pass it on.",
        root,
      );
      return false;
    }
    const name = dmNameOf(piece);
    const session = sessionOf(piece);
    const runner = this.deps.runner;
    if (session === undefined || runner === undefined) {
      await this.post(`No session works on ${name}, so I couldn't pass it on.`, root);
      return false;
    }
    if (takeOver && session.process === "elsewhere") {
      try {
        await runner.takeOver(session.id);
      } catch (error) {
        await this.post(
          `I couldn't take the session working on ${name} over from where it runs: ${errorText(error)}.`,
          root,
        );
        return false;
      }
    }
    // A permission prompt or a question with buttons: only the owner answers these, in the dive.
    if (waitsForOwnerApproval(session)) {
      await this.post(
        `${name} waits for an approval only you can give. Give it in the session's dive, from Dive in in Browse sessions: the session takes it only from you there.`,
        root,
      );
      return false;
    }
    const midTurn = runner.inTurn(session.id);
    const passed = relay ? `${decisionText(words)}\n\n${ASK_TAIL}` : decisionText(words);
    const check = relay
      ? this.deps.db.addCheck({
          sessionId: session.id,
          workId: piece.work?.id ?? null,
          reason: "owner_decision",
          text: passed,
          dueAt: this.now(),
          thread: root,
        })
      : null;
    const outcome = await deliver(
      { runner, peers: this.deps.peers, log: this.deps.log },
      session.id,
      passed,
      true,
    );
    if (check !== null) {
      if (outcome === "sent" || outcome === "queued")
        this.deps.db.markSent(check, this.now(), "delivered");
      else this.deps.db.removeCheck(check);
    }
    let text: string;
    if (outcome === "sent")
      text = midTurn
        ? `Delivered to the session working on ${name}. It's mid-turn, so it takes your message when its current turn ends.`
        : `Delivered to the session working on ${name}.`;
    else if (outcome === "queued")
      text = `Queued for the session working on ${name}: every place for a running session is taken, so it starts when one frees.`;
    else
      text = `I couldn't pass it on to the session working on ${name}: ${
        outcome === "not_running"
          ? "no process runs it"
          : "failed" in outcome
            ? outcome.failed
            : outcome.held_elsewhere
      }.`;
    await this.post(text, root);
    return outcome === "sent" || outcome === "queued";
  }

  /**
   * After a snapshot: each owner's question a session answered goes back to the owner's thread,
   * and one it hasn't answered in `answer_minutes` is said so there. Each watched point a build
   * reached goes to the watching thread's agent, which tells the owner (GH-1099).
   */
  async handle(events: readonly SupervisorEvent[], notices: readonly CheckNotice[]): Promise<void> {
    const { db } = this.deps;
    const all = pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    for (const n of notices) {
      if (n.kind !== "answered") continue;
      const check = db.check(n.checkId);
      if (
        (check?.reason !== "owner_question" && check?.reason !== "owner_decision") ||
        check.thread === null ||
        check.answer === null
      )
        continue;
      const key: WorkKey =
        check.work_id === null ? `session:${check.session_id}` : `work:${check.work_id}`;
      const piece = all.get(key) ?? { work: null, sessions: [] };
      const work = workOf(
        piece,
        piece.sessions.find((s) => s.id === check.session_id),
      );
      // The session writes GitHub Markdown; direct messages are posted as Slack mrkdwn.
      const quoted = markdownToMrkdwn(check.answer)
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      await this.answer(
        `The session working on ${escapeMrkdwn(work.ticket ?? work.title)} answered:\n${quoted}`,
        check.thread,
        key,
      );
    }
    for (const e of events) {
      if (e.kind !== "no_answer") continue;
      const check = db.check(e.checkId);
      if (
        (check?.reason !== "owner_question" && check?.reason !== "owner_decision") ||
        check.thread === null
      )
        continue;
      const piece = all.get(e.key) ?? { work: null, sessions: [] };
      const session = piece.sessions.find((s) => s.id === check.session_id);
      const minutes = this.settings().answerMinutes;
      const name = piece.work === null && session === undefined ? "it" : dmNameOf(piece);
      await this.post(
        `The session working on ${name} hasn't answered your ${check.reason === "owner_question" ? "question" : "message"} in ${minutes} minutes.`,
        check.thread,
      );
    }
    await this.tellWatches(events, all);
  }

  /** Sends each watching agent the point its build reached; a watch that told its agent is removed. */
  private async tellWatches(
    events: readonly SupervisorEvent[],
    all: ReadonlyMap<WorkKey, Piece>,
  ): Promise<void> {
    const { db, agent } = this.deps;
    if (agent === undefined) return;
    const told = new Set<number>();
    for (const e of events) {
      const at = reached(e);
      if (at === null) continue;
      const piece = all.get(at.key);
      const name = piece === undefined ? at.key : nameOf(piece);
      const news = `From the command center's supervisor: ${name} reached ${WATCH_POINTS[at.point]}${at.link === null ? "" : ` (${at.link})`}. Tell the owner.`;
      for (const w of db.watches()) {
        const sessionId = db.agentSessionOf(w.root);
        if (w.work_key !== at.key || w.point !== at.point || told.has(w.id) || sessionId === null)
          continue;
        try {
          await agent.send(sessionId, news, false);
          told.add(w.id);
          db.removeWatch(w.id, w.root);
        } catch (error) {
          this.deps.log(
            `[Supervisor] couldn't tell a thread's agent that ${name} reached ${WATCH_POINTS[at.point]}: ${errorText(error)}`,
          );
        }
      }
    }
  }

  /** An answer in the owner's thread, recorded so a reply under it is read with it. */
  private async answer(text: string, root: string, key: WorkKey | null): Promise<void> {
    const at = await this.post(text, root);
    if (at === null) return;
    this.deps.db.addSent({
      workKey: key ?? MACHINE_KEY,
      kind: "answer",
      channel: at.channel,
      ts: at.id,
      threadTs: root,
      sentAt: this.now(),
      text,
    });
  }

  private async post(
    text: string,
    root: string,
    buttons?: DmButton[],
  ): Promise<{ channel: string; id: string } | null> {
    try {
      const at = await this.deps.messenger.postDm(
        text,
        root,
        ...(buttons === undefined ? [] : [buttons]),
      );
      this.postedIn.add(root);
      return at;
    } catch (error) {
      this.deps.log(`[Supervisor] couldn't answer in the direct messages: ${errorText(error)}`);
      return null;
    }
  }

  /** The thread's status line; without the scope it fails, which is logged once. */
  private async status(thread: ThreadRef, status: string): Promise<void> {
    try {
      await this.deps.messenger.setThreadStatus(thread, status);
    } catch (error) {
      if (this.statusFailed) return;
      this.statusFailed = true;
      this.deps.log(
        `[Supervisor] the thread status line failed, carrying on without it: ${errorText(error)}`,
      );
    }
  }

  /**
   * At a reconnect: the direct messages since the newest handled one (or the last 24 hours), with
   * the replies under the threads of the last 7 days, each answered unless already handled.
   */
  async reconnected(): Promise<void> {
    const now = this.now();
    const since = this.deps.db.newestHandled() ?? tsOf(now - FIRST_LOOK_BACK_MS);
    let missed: IncomingMessage[];
    try {
      missed = await this.deps.messenger.dmHistory(since, this.deps.db.recentRoots(now - ROOTS_MS));
    } catch (error) {
      this.deps.log(
        `[Supervisor] couldn't read the direct messages sent while disconnected: ${errorText(error)}`,
      );
      return;
    }
    // One message that fails is logged; the rest are still answered, since it is already marked handled.
    for (const m of missed)
      await this.message(m).catch((error: unknown) =>
        this.deps.log(
          `[Supervisor] couldn't answer a direct message sent while disconnected: ${errorText(error)}`,
        ),
      );
  }
}
