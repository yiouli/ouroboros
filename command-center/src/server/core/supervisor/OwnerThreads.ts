import {
  type DmButton,
  escapeMarkdown,
  type IncomingMessage,
  type Messenger,
  type ThreadRef,
  type WorkCard,
} from "@pixie/command-center-relay";
import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import type { SendOutcome } from "../runner/SessionRunner.ts";
import type { Route, RouteInput, WriterWork } from "./ai.ts";
import type { CheckNotice } from "./Checks.ts";
import { errorText, isWorkKey, lastActive, localTime } from "./common.ts";
import { type Delivery, deliver, type DeliverDeps } from "./deliver.ts";
import {
  latestOfTicket,
  needCause,
  type Piece,
  pieces,
  sessionOf,
  type SupervisorEvent,
} from "./events.ts";
import { workOf } from "./Reports.ts";
import { DEFAULT_SETTINGS, type SupervisorSettings } from "./settings.ts";
import {
  type Blocker,
  EMPTY_SNAPSHOT,
  inProgress,
  openBlockers,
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

/** The supervisor's own question to a session opens with this, so the session knows who asks. */
export const SUPERVISOR_ASKS = "From the command center's supervisor, asking for itself";
const ASK_TAIL = "Answer in one short paragraph, which the supervisor reads. Then carry on.";
/** The supervisor's message to a session, on the owner's behalf, opens with this. */
export const SUPERVISOR_TELLS = "From the command center's supervisor, for the owner";

/**
 * The owner's words as a session gets them: unchanged, after one line naming the blocker they
 * answer when the build has more than one open (owner-replies design, "Delivery to the session").
 */
export const ownerText = (words: string, blocker: Blocker | undefined, open: number): string => {
  if (blocker === undefined || open < 2) return words;
  const first =
    (blocker.question?.text ?? blocker.needs).split("\n").find((l) => l.trim() !== "") ?? "";
  return `Re: your blocker "${first.trim()}":\n\n${words}`;
};

/** Why a delivery didn't reach the session, as the thread says it. */
const whyNot = (outcome: Exclude<Delivery, "sent" | "queued">): string =>
  outcome === "not_running"
    ? "no process runs it"
    : "failed" in outcome
      ? outcome.failed
      : outcome.held_elsewhere;

/** Why the owner's words wait for the session, as the thread says it (CC-40). */
const WAITS = {
  slot: "every place for a running session is taken, so it starts when one frees.",
  restart: "it restarts with its new settings when its turn ends, and takes your words then.",
  rename: "it is being renamed, and takes your words once that's done.",
} as const;

/**
 * The owner's words typed into the session, the way a dive's message goes, never as a message
 * between sessions (CC-41): a session another process runs idle is taken over first (CC-39); one
 * mid-turn there is left running, for the take-over question (CC-30).
 */
const typeIn = async (
  runner: NonNullable<OwnerThreadsDeps["runner"]>,
  sessionId: string,
  text: string,
): Promise<"sent" | "queued" | { mid_turn: "terminal" | "background" } | { not: string }> => {
  try {
    const first = await runner.send(sessionId, text, "chat");
    if (typeof first !== "object") return first;
    const runs = first.held_elsewhere.where === "terminal" ? "terminal" : "background session";
    try {
      if (typeof (await runner.takeOverIdle(sessionId)) === "object")
        return { mid_turn: first.held_elsewhere.where };
    } catch (error) {
      return {
        not: `the command center couldn't take it over from its ${runs}: ${errorText(error)}`,
      };
    }
    const again = await runner.send(sessionId, text, "chat");
    return typeof again === "object"
      ? { not: `it runs in a ${runs}, outside the command center` }
      : again;
  } catch (error) {
    return { not: errorText(error) };
  }
};

/** What the command center posts in a build's thread before the supervisor answers a reply the router sent it. */
export const FROM_BUILD =
  "I'm answering this myself, not the build's session, because it asks about more than that session knows.";

/** A build as the router reads it: its key, its name and its open blockers, numbered from 1. */
const routeBuild = (key: WorkKey, piece: Piece): RouteInput["builds"][number] => ({
  key,
  name: nameOf(piece),
  blockers: openBlockers(piece.work).map((b, i) => ({
    number: i + 1,
    text: b.question?.text ?? b.needs,
    options: b.question?.options ?? [],
  })),
});

/** The work as the owner's messages name it: its ticket, else its title. */
const nameOf = (piece: Piece): string => piece.work?.ticket ?? workOf(piece).title;

/** The work's name for a direct message, which is posted as Markdown. */
const dmNameOf = (piece: Piece): string => escapeMarkdown(nameOf(piece));

export type OwnerThreadsDeps = {
  messenger: Pick<
    Messenger,
    | "postDm"
    | "post"
    | "delete"
    | "ownerDm"
    | "setThreadStatus"
    | "dmHistory"
    | "markReceived"
    | "replies"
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
  /** The runner, which takes the owner's words to a session as typed input, resuming it when no process runs it. */
  runner?: DeliverDeps["runner"] & {
    inTurn: (sessionId: string) => boolean;
    /** The runner's typed send, which resumes a session no process runs. */
    send: (sessionId: string, text: string, origin: "chat") => Promise<SendOutcome>;
    /** Ends the process another program, such as a terminal, runs the session in (SV-R26). */
    takeOver: (sessionId: string) => Promise<void>;
    waitsFor: (sessionId: string) => "restart" | "rename" | "slot";
  };
  /** Records the owner's words delivered to a session, so its dive shows them as the owner's. */
  recordDelivery?: (sessionId: string, text: string) => void;
  /** Sends text to a session another program runs, such as a terminal, as a message between Claude Code sessions. */
  peers: DeliverDeps["peers"];
  /** Records a supervisor message that reached a session, so its dive shows it as the supervisor's. */
  delivered: DeliverDeps["delivered"];
  /**
   * Posts the take-over question the owner's channel messages get, in `thread`; its answer comes
   * back through {@link OwnerThreads.takeOverAnswered}.
   */
  askTakeOver: (
    sessionId: string,
    thread: { channel: string; root: string },
    where: "terminal" | "background",
  ) => Promise<void>;
  /**
   * The owner's words for a session with an open request (GH-1017): an open question takes them as
   * its answer, an open permission is denied.
   */
  requests?: {
    open: (sessionId: string) => boolean;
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
  /** The router: where an owner's reply goes, as a label; null when it fails (owner-replies design). */
  route?: (input: RouteInput) => Promise<Route | null>;
  /** Redraws every place that shows the build's blockers, after its answer state changed. */
  answerChanged?: (key: WorkKey) => Promise<void>;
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

/** The build a thread's message about `key` leads to now: that build, or once it ended, the latest of its ticket. */
const currentKey = (key: WorkKey, all: ReadonlyMap<WorkKey, Piece>): WorkKey => {
  const w = all.get(key)?.work ?? null;
  return w === null || inProgress(w) ? key : latestOfTicket(key, all);
};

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
export const ABANDON_WORDS = "I abandoned this work. Stop working on it, and end your turn.";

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
  /** Each session's owner's words waiting on the take-over question, with how to deliver them. */
  private readonly waiting = new Map<
    string,
    { words: string; root: string; piece: Piece; o: Parameters<OwnerThreads["toSession"]>[3] }
  >();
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
   * Routes an owner's direct message (owner-replies design, "Routing"), unless it was already
   * handled: a reply to a build's open request, and one the router sends to a build's session, go
   * to that session as the owner's words. Any other goes to its thread's supervisor agent
   * (GH-1099): a thread's first message starts the agent; a later one resumes it when its process
   * has ended.
   */
  async message(m: IncomingMessage): Promise<void> {
    const { db, agent } = this.deps;
    const root = m.thread.root ?? m.at.id;
    if (!db.markHandled(m.at.id, m.thread.root ?? null, this.now(), m.sentAt)) return;
    if (await this.answeredRequest(m, root)) return;
    const routed = await this.routed(m, root);
    if (routed === "session") return;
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
    if (routed === "from_build") await this.post(FROM_BUILD, root);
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
   * Where the router sends the owner's message (owner-replies design, "Routing"). In a build's
   * thread it goes to the build's session unless the router plainly picks the supervisor, and
   * there when the router fails or the supervisor is off. Elsewhere it goes to the supervisor
   * unless the router names a build in progress it answers. `session` once delivered or refused
   * there; `from_build` for a reply in a build's thread the supervisor takes.
   */
  private async routed(
    m: IncomingMessage,
    root: string,
  ): Promise<"session" | "from_build" | "supervisor"> {
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    // A build's thread is under its status message, or its blockers reply; later messages there may be about all the work.
    const under = this.deps.db.sentRows().find((r) => r.ts === m.thread.root);
    const key =
      under !== undefined && isWorkKey(under.work_key) ? currentKey(under.work_key, all) : null;
    const build = key === null ? undefined : all.get(key);
    const on = this.deps.agent !== undefined && this.settings().enabled;
    const route = on ? this.deps.route : undefined;
    if (key !== null && build !== undefined) {
      const r =
        route === undefined
          ? null
          : await route({
              place: "build_thread",
              message: m.text,
              builds: [routeBuild(key, build)],
            });
      if (r?.to === "supervisor") return "from_build";
      await this.answerInThread(m, root, key, build, r?.blocker ?? null);
      return "session";
    }
    if (route === undefined) return "supervisor";
    const builds = [...all].filter(([, p]) => p.work !== null && this.inProgress(p));
    const r = await route({
      place: "direct_message",
      message: m.text,
      builds: builds.map(([k, p]) => routeBuild(k, p)),
    });
    const named = builds.find(([k]) => k === r?.work);
    if (r?.to !== "session" || named === undefined) return "supervisor";
    await this.answerInThread(m, root, named[0], named[1], r.blocker);
    return "session";
  }

  /**
   * The owner's reply for the build `key`, as their words to its session: it answers the open
   * blocker the router numbered, and none when the router named none or failed.
   */
  private async answerInThread(
    m: IncomingMessage,
    root: string,
    key: WorkKey,
    piece: Piece,
    number: number | null,
  ): Promise<void> {
    const open = openBlockers(piece.work);
    const blocker = number === null ? undefined : open[number - 1];
    const reached = await this.toSession(m.text, root, piece, {
      person: m.person,
      relay: true,
      ...(blocker === undefined ? {} : { answers: { key, blocker } }),
    });
    if (reached) await this.received(m);
  }

  /**
   * What the supervisor's message a new thread is under was about, for the thread's agent, with
   * that message's text so the agent knows what "the second one" is. A status message's saved text
   * is its card's data, which the build's key already gives.
   */
  private under(root: string): string {
    const message = this.deps.db.sentRows().find((r) => r.ts === root);
    const there = message ?? this.deps.db.latestInThread(root);
    if (there === null) return "";
    const all = pieces(this.deps.db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    const found = isWorkKey(there.work_key) ? this.pieceOf(currentKey(there.work_key, all)) : null;
    const about =
      found === null
        ? "This thread is under the supervisor's message about all the work."
        : `This thread is under the supervisor's message about ${nameOf(found.piece)} (work key ${found.key}).`;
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
    const named = [...all].find(([, p]) => p.work?.ticket?.toUpperCase() === wanted)?.[0];
    if (named === undefined) return null;
    const key = latestOfTicket(named, all);
    const piece = all.get(key);
    return piece === undefined ? null : { key, piece };
  }

  /** One piece's facts: its record's last change and the session's last replies (GH-1099). */
  details(piece: Piece) {
    return this.facts(piece);
  }

  /**
   * The supervisor agent's own question to the session working on `piece` (owner-replies design,
   * "The supervisor agent"): sent as the supervisor's, never as the owner's words, and the
   * session's answer comes back under `root`. Says under `root` why not when it can't.
   */
  async askSession(question: string, root: string, piece: Piece): Promise<boolean> {
    const name = dmNameOf(piece);
    const session = sessionOf(piece);
    const runner = this.deps.runner;
    if (session === undefined || runner === undefined) {
      await this.post(`No session works on ${name}, so I couldn't ask it.`, root);
      return false;
    }
    const text = `${SUPERVISOR_ASKS}:\n\n${question}\n\n${ASK_TAIL}`;
    const check = this.deps.db.addCheck({
      sessionId: session.id,
      workId: piece.work?.id ?? null,
      reason: "owner_question",
      text,
      dueAt: this.now(),
      thread: root,
    });
    const outcome = await deliver(
      { runner, peers: this.deps.peers, delivered: this.deps.delivered, log: this.deps.log },
      session.id,
      text,
      true,
    );
    if (outcome === "sent" || outcome === "queued") {
      this.deps.db.markSent(check, this.now(), "delivered");
      return true;
    }
    this.deps.db.removeCheck(check);
    await this.post(`I couldn't ask the session working on ${name}: ${whyNot(outcome)}.`, root);
    return false;
  }

  /**
   * The supervisor agent's message to the session working on `piece`, on the owner's behalf: an
   * instruction or more information. Says under `root` whether it was delivered.
   */
  async tellSession(message: string, root: string, piece: Piece): Promise<boolean> {
    const name = dmNameOf(piece);
    const session = sessionOf(piece);
    const runner = this.deps.runner;
    if (session === undefined || runner === undefined) {
      await this.post(`No session works on ${name}, so I couldn't pass it on.`, root);
      return false;
    }
    const outcome = await deliver(
      { runner, peers: this.deps.peers, delivered: this.deps.delivered, log: this.deps.log },
      session.id,
      `${SUPERVISOR_TELLS}:\n\n${message}`,
      true,
    );
    if (outcome === "sent" || outcome === "queued") {
      await this.post(`Delivered to the session working on ${name}.`, root);
      return true;
    }
    await this.post(
      `I couldn't pass it on to the session working on ${name}: ${whyNot(outcome)}.`,
      root,
    );
    return false;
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
    await this.toSession(ABANDON_WORDS, root, piece, { takeOver: true });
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
   * The Open status dashboard button, in the owner's direct messages: at the top level, or under
   * `root` when it answers a message there. A click opens the live overview in a modal.
   */
  async postDashboard(root?: string): Promise<void> {
    const channel = (await this.deps.messenger.ownerDm()).id;
    await this.deps.messenger.post(root === undefined ? { channel } : { channel, root }, {
      kind: "dashboard",
    });
    if (root !== undefined) this.postedIn.add(root);
  }

  /** A build's status card, as a supervisor agent's show_status posts it in the thread `root`. */
  async postCard(root: string, card: WorkCard): Promise<void> {
    const channel = (await this.deps.messenger.ownerDm()).id;
    await this.deps.messenger.post({ channel, root }, { kind: "workCard", card });
    this.postedIn.add(root);
  }

  /**
   * Starts a session in the project named `picked` and posts under `root` that it started, with Dive
   * in; asks which project when none is named so. A build's first message is `/ob:build <task>`
   * (GH-37), a plain session's the task alone. The new session's id, or null.
   */
  async startIn(
    picked: string,
    kind: "build" | "session",
    task: string,
    root: string,
  ): Promise<string | null> {
    const projects = this.deps.projects?.() ?? [];
    const startSession = this.deps.startSession;
    if (startSession === undefined || projects.length === 0) {
      await this.post(`No project is set up on this machine, so I can't start a ${kind}.`, root);
      return null;
    }
    const project = projects.find((p) => p.name === picked || p.dir === picked);
    if (project === undefined) {
      await this.post(
        `Which project should it work in: ${projects.map((p) => escapeMarkdown(p.name)).join(", ")}?`,
        root,
      );
      return null;
    }
    let sessionId: string;
    try {
      const firstMessage = kind === "build" ? `/ob:build ${task}` : task;
      ({ sessionId } = await startSession({ dir: project.dir, firstMessage }));
    } catch (error) {
      await this.post(`I couldn't start the ${kind}: ${errorText(error)}.`, root);
      return null;
    }
    const quoted = escapeMarkdown(task)
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    await this.post(
      `I started a ${kind} in **${escapeMarkdown(project.name)}** with:\n${quoted}`,
      root,
      [{ action: "dive", label: "Dive in", value: sessionId, dive: true }],
    );
    return sessionId;
  }

  /**
   * Every post in the thread `root` as the chat holds it, the root first: the owner's and the
   * supervisor's, including what the command center posted there without telling the agent.
   */
  async thread(root: string): Promise<{ from: "owner" | "supervisor"; text: string }[]> {
    const channel = (await this.deps.messenger.ownerDm()).id;
    const messages = await this.deps.messenger.replies({ channel, root });
    return messages.map((m) => ({ from: m.byBot ? "supervisor" : "owner", text: m.text }));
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
   * A reply in a build's thread while its session waits on a request (GH-1017): it goes to the
   * session, which takes it as the request's answer. Whether the reply was handled.
   */
  private async answeredRequest(m: IncomingMessage, root: string): Promise<boolean> {
    const { db } = this.deps;
    if (this.deps.requests === undefined || m.thread.root === undefined) return false;
    const key = db.latestInThread(m.thread.root)?.work_key ?? null;
    const all = pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT);
    const piece = key === null || !isWorkKey(key) ? undefined : all.get(currentKey(key, all));
    const session = piece === undefined ? undefined : sessionOf(piece);
    if (piece === undefined || session === undefined || !this.deps.requests.open(session.id))
      return false;
    if (await this.toSession(m.text, root, piece, { person: m.person, relay: true }))
      await this.received(m);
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
      return this.picked(Number(option[1]), key, blocker, root, piece, e.person);
    }
    if (e.action !== "resume" && e.action !== "abandon") return null;
    if (e.action === "abandon" && !(await this.dropBuild(piece, root))) return null;
    const delivered = await this.toSession(
      e.action === "resume" ? RESUME_WORDS : ABANDON_WORDS,
      root,
      piece,
      { takeOver: true },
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
    return `_You picked ${escapeMarkdown(option)}._`;
  }

  /**
   * Words the owner typed in an action's dialog: the answer to its blocker, opened at `openedAt`,
   * for the session working on the build, which answers in the thread of its status message `at`.
   */
  async typed(e: {
    person: { id: string };
    at: { channel: string; id: string };
    workKey: string;
    openedAt?: string;
    text: string;
  }): Promise<void> {
    const { db } = this.deps;
    if (this.deps.owners !== undefined && !this.deps.owners.includes(e.person.id)) return;
    const key = e.workKey;
    if (!isWorkKey(key)) return;
    const piece = pieces(db.loadSnapshot() ?? EMPTY_SNAPSHOT).get(key);
    const blocker = openBlockers(piece?.work ?? null).find((b) => b.opened_at === e.openedAt);
    await this.toSession(e.text, e.at.id, piece, {
      person: e.person,
      relay: true,
      ...(blocker === undefined ? {} : { answers: { key, blocker } }),
    });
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
    person: { id: string },
  ): Promise<string | null> {
    const option = blocker?.question?.options[index];
    if (blocker === undefined || option === undefined) {
      await this.post("That blocker is already cleared, so I didn't pass your pick on.", root);
      return "_Already cleared._";
    }
    const delivered = await this.toSession(option, root, piece, {
      person,
      takeOver: true,
      answers: { key, blocker },
    });
    return delivered ? `_You picked ${escapeMarkdown(option)}._` : null;
  }

  /**
   * The one way the owner's words reach the session working on `piece` (owner-replies design,
   * "Delivery to the session"), saying under `root` how it went. With `person`, an open request
   * takes them as its answer, the way a dive's answer does; otherwise the session gets them as
   * typed input, unchanged. `answers` names the blocker they answer, whose answer state every place
   * that shows it follows: sent, then delivered, or open again when they didn't reach the session.
   * With `takeOver`, as for Resume and Abandon, a session another program runs is taken over first
   * (SV-R26); with `relay`, the session's reply comes back under `root` (GH-1017). Whether the
   * words reached the session.
   */
  private async toSession(
    words: string,
    root: string,
    piece: Piece | undefined,
    o: {
      person?: { id: string };
      answers?: { key: WorkKey; blocker: Blocker };
      takeOver?: boolean;
      relay?: boolean;
    },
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
    if (o.takeOver === true && session.process === "elsewhere") {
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
    const answers = o.answers;
    if (answers !== undefined) await this.answerState(answers, words, "sent");
    const reached = await this.reach(words, root, piece, session.id, runner, o);
    // Words waiting on the take-over question stay sent until the owner answers it.
    if (reached === "asked") {
      this.waiting.set(session.id, { words, root, piece, o });
      return false;
    }
    if (answers !== undefined) await this.answerState(answers, words, reached ? "delivered" : null);
    return reached;
  }

  /**
   * The owner answered the take-over question asked for words in a build's thread (CC-30): once the
   * other process stopped they go as typed input; otherwise they go nowhere, and the thread says so.
   */
  async takeOverAnswered(
    sessionId: string,
    outcome: "taken_over" | "cancelled" | "failed",
  ): Promise<void> {
    const w = this.waiting.get(sessionId);
    if (w === undefined) return;
    this.waiting.delete(sessionId);
    if (outcome === "taken_over") {
      await this.toSession(w.words, w.root, w.piece, w.o);
      return;
    }
    if (w.o.answers !== undefined) await this.answerState(w.o.answers, w.words, null);
    await this.post(
      outcome === "cancelled"
        ? "You cancelled the take-over, so the session keeps running where it is and didn't get your words."
        : "The command center couldn't take the session over, so it didn't get your words.",
      w.root,
    );
  }

  /** Records the owner's answer to a blocker, or opens it again with null, and redraws what shows it. */
  private async answerState(
    a: { key: WorkKey; blocker: Blocker },
    words: string,
    state: "sent" | "delivered" | null,
  ): Promise<void> {
    if (state === null) this.deps.db.removeAnswer(a.key, a.blocker.opened_at);
    else this.deps.db.setAnswer(a.key, a.blocker.opened_at, words, state, this.now());
    await this.deps.answerChanged?.(a.key);
  }

  /** {@link toSession}'s delivery itself, past the checks on the piece and its session. */
  private async reach(
    words: string,
    root: string,
    piece: Piece,
    sessionId: string,
    runner: NonNullable<OwnerThreadsDeps["runner"]>,
    o: { person?: { id: string }; answers?: { blocker: Blocker }; relay?: boolean },
  ): Promise<boolean | "asked"> {
    const name = dmNameOf(piece);
    if (o.person !== undefined && this.deps.requests?.open(sessionId) === true) {
      const done = await this.deps.requests.typed(sessionId, words, o.person);
      if (done === "answered") {
        await this.post(`I answered the session's question with your words.`, root);
        return true;
      }
    }
    const text = ownerText(words, o.answers?.blocker, openBlockers(piece.work).length);
    const midTurn = runner.inTurn(sessionId);
    const check =
      o.relay === true
        ? this.deps.db.addCheck({
            sessionId,
            workId: piece.work?.id ?? null,
            reason: "owner_decision",
            text,
            dueAt: this.now(),
            thread: root,
          })
        : null;
    const outcome = await typeIn(runner, sessionId, text);
    if (typeof outcome === "object" && "mid_turn" in outcome) {
      if (check !== null) this.deps.db.removeCheck(check);
      const runs = outcome.mid_turn === "terminal" ? "a terminal" : "a background session";
      await this.post(
        `The session working on ${name} is mid-turn in ${runs}. Stop it and send your words, or cancel, below.`,
        root,
      );
      const channel = (await this.deps.messenger.ownerDm()).id;
      await this.deps.askTakeOver(sessionId, { channel, root }, outcome.mid_turn);
      return "asked";
    }
    const reached = outcome === "sent" || outcome === "queued";
    if (reached) this.deps.recordDelivery?.(sessionId, text);
    if (check !== null) {
      if (reached) this.deps.db.markSent(check, this.now(), "delivered");
      else this.deps.db.removeCheck(check);
    }
    let line: string;
    if (outcome === "sent")
      line = midTurn
        ? `Delivered to the session working on ${name}. It's mid-turn, so it takes your message when its current turn ends.`
        : `Delivered to the session working on ${name}.`;
    else if (outcome === "queued")
      line = `Queued for the session working on ${name}: ${WAITS[runner.waitsFor(sessionId)]}`;
    else line = `I couldn't pass it on to the session working on ${name}: ${outcome.not}.`;
    await this.post(line, root);
    return reached;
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
      const quoted = check.answer
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      await this.answer(
        `The session working on ${escapeMarkdown(work.ticket ?? work.title)} answered:\n${quoted}`,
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
        const watches =
          w.work_key === at.key ||
          (isWorkKey(w.work_key) && currentKey(w.work_key, all) === at.key);
        if (!watches || w.point !== at.point || told.has(w.id) || sessionId === null) continue;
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
    const since = this.deps.db.newestHandled() ?? now - FIRST_LOOK_BACK_MS;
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
