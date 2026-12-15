import { randomBytes, randomUUID } from "node:crypto";
import type { Question } from "../../../types/question.ts";
import {
  claudeArgs,
  type ProcessExit,
  type SessionFlags,
  type SessionProcess,
  type SpawnClaude,
  desktopEnv,
  sessionEnv,
  type UserContent,
} from "./claudeProcess.ts";
import { memorySettings, type SessionSettings, type SettingsRecord } from "./SettingsStore.ts";

/** Who sent a message: the web app, the session's channel, or the supervisor's checks and passed-on words. */
export type Origin = "web" | "chat" | "supervisor";
export type RunPhase = "starting" | "turn" | "idle";
/** `since`: when the phase began; `startedAt`: when the process started, for its background work (GH-386). */
export type RunState = { phase: RunPhase; origin: Origin; since: number; startedAt: number };

export type RunnerError = {
  kind: "resume_failed" | "folder_missing" | "busy_elsewhere" | "takeover_failed";
  detail: string;
};

/** Where another program runs a session, and what a take-over needs to stop it. */
export type HeldElsewhere = {
  where: "terminal" | "background";
  pid: number | null;
  shortId: string;
};

/**
 * What `send` did with a message: `queued` waits (see `waitsFor`); `held_elsewhere`:
 * another program runs the session, nothing was written, and a take-over must stop that process
 * first (design §13.2).
 */
export type SendOutcome = "sent" | "queued" | { held_elsewhere: HeldElsewhere };

export type RunnerRequest =
  | { kind: "permission"; tool: string; input: unknown }
  | { kind: "question"; questions: Question[] };
/** `clarify`: the owner picked Chat about this in the chat, which answers none of the questions. */
export type RunnerAnswer =
  | { allow: boolean }
  | { answers: Record<string, string> }
  | { clarify: true };

/** How a `rename` ended (design §13.2). */
export type RenameOutcome =
  | { outcome: "renamed" }
  | { outcome: "busy_elsewhere" | "failed"; detail: string };

/** Open turns and when the last ended: the automatic update's quiet check reads it (design §7.3). */
export type Activity = { open_turns: number; last_turn_ended_at: string | null };

export type RunnerEvent =
  | {
      type: "turn_started" | "turn_ended";
      sessionId: string;
      origin: Origin;
      at: number;
      pid: number;
    }
  | { type: "message"; sessionId: string; message: Record<string, unknown> }
  | { type: "request"; sessionId: string; requestId: string; request: RunnerRequest }
  | { type: "request_closed"; sessionId: string; requestId: string; answer: RunnerAnswer | null }
  | { type: "queued"; sessionId: string }
  /**
   * Claude Code took a written message, as its replay shows. `queued`: it waited, behind a running
   * turn or for a free process, so the chat side kept it until now (design §11.4).
   */
  | { type: "message_taken"; sessionId: string; queued: boolean }
  /** A `rename` command's result: the process is idle again, and no turn ran (design §13.2). */
  | { type: "command_ended"; sessionId: string }
  /** The session's settings changed: from the web app or the chat, or a mode the process reported. */
  | { type: "settings_changed"; sessionId: string; settings: SessionSettings }
  | {
      type: "exited";
      sessionId: string;
      code: number | null;
      signal: string | null;
      /** Why it ended: what the runner meant to do before it ended it, else `crashed`. */
      reason: ExitReason;
      /** Whether a turn was running when it ended. */
      inTurn: boolean;
      /** The last few kilobytes of the process's error output. */
      stderrTail: string;
      error?: RunnerError;
    };

/**
 * `stopped`: the web app asked; `closed`: idle, to make room, or found open in another process;
 * `service_stopping`: the service is stopping; `crashed`: it ended with no intent recorded.
 */
export type ExitReason = "stopped" | "closed" | "service_stopping" | "crashed";

/** One process the runner runs. */
export type RunnerProcess = {
  sessionId: string;
  pid: number;
  origin: Origin;
  state: RunState;
  settings: SessionSettings;
};

/**
 * A session another program runs, from `claude agents --json`: a terminal's (`interactive`, with a
 * pid) or a `claude --bg` one's (`background`, with none). `busy`: it has a turn running.
 * `shortId`: the id `claude stop` takes.
 */
export type RunningAgent = {
  sessionId: string;
  pid: number | null;
  shortId: string;
  name: string | null;
  cwd: string | null;
  kind: "interactive" | "background";
  busy: boolean;
};

/**
 * A session's mode and effort level when nothing names its own (GH-449): nobody watches each tool
 * call of a session started from the chat or the web app, so auto mode's classifier settles routine
 * calls instead of an owner, and no machine has to be set up for it.
 */
const NEW_SESSION_MODE = "auto";
/** The mode a session resumes in once the command center takes it over (owner, GH-1153). */
const TAKEN_OVER_MODE = "auto";
const NEW_SESSION_EFFORT = "medium";

export type RunnerConfig = {
  claudeCommand: string;
  pluginDir: string;
  /** The service's local session API, which the plugin calls (design §13.3). */
  apiUrl: () => string;
  maxRunning: number;
  idleEndHours: number;
  env: NodeJS.ProcessEnv;
  spawn: SpawnClaude;
  /** The sessions running on the machine; an error counts as none. */
  listAgents: () => Promise<RunningAgent[]>;
  /** Stops a `claude --bg` session: `claude stop <shortId>`. */
  stopAgent?: ((shortId: string) => Promise<void>) | undefined;
  /** Sends a signal to another program's process, such as a terminal's. */
  signal?: ((pid: number, signal: "SIGTERM" | "SIGKILL") => void) | undefined;
  /** How often a take-over asks `claude agents` again, when it sends SIGKILL, and when it gives up. */
  takeOverTimings?: { pollMs: number; killAfterMs: number; giveUpAfterMs: number } | undefined;
  /** How long an open request may go unpolled before it counts as given up on. */
  abandonAfterMs?: number | undefined;
  folderExists: (dir: string) => boolean;
  /** The working folder a session's transcript last recorded, for a resume. */
  cwdOf: (sessionId: string) => string | null;
  /** The permission mode a session's transcript last recorded; a resume keeps it over the settings' mode. */
  modeOf: (sessionId: string) => string | null;
  /** Each session's settings; in memory when unset (design §13.4). */
  settingsStore?: SettingsRecord | undefined;
  /** Records each session before its process starts, so the index lists it (design §13.6). */
  recordRun?: ((sessionId: string, origin: Origin) => void) | undefined;
  /** Records each process's pid while it runs, so nothing outlives the service (design §13.1). */
  pids?: { add(pid: number): void; remove(pid: number): void } | undefined;
  now?: () => number;
};

/**
 * A supervisor agent session (GH-1099): its flags (its agent, tools and settings) and its own
 * idle limit, both kept on every resume. It never counts against `maxRunning`.
 */
export type ConverseOptions = { flags: SessionFlags; idleEndMinutes: number };

export type SessionOptions = {
  converse?: ConverseOptions | undefined;
  permissionMode?: string | undefined;
  flags?: SessionFlags | undefined;
  /** Added to the session's environment, after the chat tokens are removed. */
  env?: Record<string, string> | undefined;
};

/** An idle process is checked against `claude agents` before it is written to (design §13.2). */
const RECHECK_IDLE_MS = 10_000;
/** A take-over's checks: every half second, SIGKILL after 10 seconds, failure after 15 (design §13.2). */
const TAKE_OVER_TIMINGS = { pollMs: 500, killAfterMs: 10_000, giveUpAfterMs: 15_000 };
/** How long a `/rename` may take; Claude Code answers one in well under a second (design A.14). */
const COMMAND_TIMEOUT_MS = 60_000;
/**
 * The plugin's hook polls its request again the moment each poll answers, so a request nobody has
 * polled for this long was given up on, as when Claude Code ends the hook at its time limit (GH-1149).
 */
const ABANDON_AFTER_MS = 10_000;

type Entry = {
  sessionId: string;
  dir: string;
  token: string;
  process: SessionProcess;
  state: RunState;
  idleTimer: NodeJS.Timeout | undefined;
  converse: ConverseOptions | undefined;
  /** Settles once Claude Code reports the session started, or rejects when it exits before. */
  started: Promise<void>;
  /** Why the runner is ending the process, set before it kills it; unset means it ended on its own. */
  ending?: ExitReason;
  /**
   * Messages written that Claude Code hasn't taken yet, oldest first; its replay of each says when
   * it takes one. Between turns it answers a message with a turn of its own, started when the turn
   * before reports its result; during a tool call it folds the message into the running turn.
   */
  untaken: { origin: Origin; queued: boolean }[];
  /** The mode the process last reported; "unknown" before its first report and after a change. */
  confirmedMode: string;
  /** A new effort level or default model waits for the turn's end, which closes the process. */
  closeAfterTurn: boolean;
  /** Messages sent while `closeAfterTurn` was set, written to the resumed process. */
  held: { content: UserContent; origin: Origin; settle: () => void }[];
  /** A `/rename` running in the process: who waits for it, and whether it resumed the session for it. */
  command: {
    waiters: ((o: RenameOutcome) => void)[];
    resumedForIt: boolean;
    timer: NodeJS.Timeout;
  } | null;
};

type Pending = {
  sessionId: string;
  request: RunnerRequest;
  /** The token of the process that opened it; only that process may poll it. */
  token: string;
  answer: RunnerAnswer | null;
  gone: boolean;
  waiters: (() => void)[];
  /** Closes the request when nobody polls it, cleared while a poll waits on it. */
  unpolled?: NodeJS.Timeout;
};

/** A call waiting for a free process because every process is mid-turn. */
type Waiting = {
  sessionId: string;
  content: UserContent;
  origin: Origin;
  options: SessionOptions & { dir: string };
  settle: (r: { ok: true } | { ok: false; error: RunnerError }) => void;
};

/**
 * Runs every session the service runs as one `claude -p` process per session (design §13.2). One
 * entry per session id is created in the same synchronous step that checks for it, so two callers
 * never start two processes.
 */
export class SessionRunner {
  private readonly entries = new Map<string, Entry>();
  private lastTurnEndedAt: number | null = null;
  private readonly byToken = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  private readonly waiting: Waiting[] = [];
  /** Each supervisor agent session's options, for its resumes. */
  private readonly converse = new Map<string, ConverseOptions>();
  /** Renames waiting for the session's process to be free of turns, the latest name per session. */
  private readonly renames = new Map<
    string,
    { name: string; waiters: ((o: RenameOutcome) => void)[] }
  >();
  private readonly listeners = new Set<(event: RunnerEvent) => void>();

  private readonly config: RunnerConfig;
  private readonly record: SettingsRecord;

  constructor(config: RunnerConfig) {
    this.config = config;
    this.record = config.settingsStore ?? memorySettings();
  }

  private now(): number {
    return (this.config.now ?? Date.now)();
  }

  /** The Claude Code executable sessions run, for other `claude` commands such as `claude agents`. */
  claudeCommand(): string {
    return this.config.claudeCommand;
  }

  subscribe(listener: (event: RunnerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RunnerEvent): void {
    // A turn or a command ended, or a process exited mid-turn: the automatic update waits for quiet (design §7.3).
    if (
      event.type === "turn_ended" ||
      event.type === "command_ended" ||
      (event.type === "exited" && event.inTurn)
    )
      this.lastTurnEndedAt = this.now();
    for (const listener of this.listeners) listener(event);
  }

  /**
   * The sessions mid-turn, renames included, but no supervisor agent's: a restart that cuts off
   * the agent asking for it costs only that conversation's reply in progress.
   */
  turnsOpen(): { sessionId: string; dir: string }[] {
    return this.running()
      .filter((e) => e.state.phase === "starting" || e.state.phase === "turn")
      .map((e) => ({ sessionId: e.sessionId, dir: e.dir }));
  }

  /** What the runner is doing, for `GET /api/chat/status` (design §7.3). */
  activity(): Activity {
    return {
      open_turns: this.turnsOpen().length,
      last_turn_ended_at:
        this.lastTurnEndedAt === null ? null : new Date(this.lastTurnEndedAt).toISOString(),
    };
  }

  state(sessionId: string): RunState | null {
    return this.entries.get(sessionId)?.state ?? null;
  }

  /**
   * The session's settings: the record's, with a mode the record lacks taken from the transcript,
   * then auto mode, and an effort level it lacks medium (design Part 1.5); a null model is the
   * operator's default.
   */
  settings(sessionId: string): SessionSettings {
    const recorded = this.record.get(sessionId);
    return {
      model: recorded?.model ?? null,
      effort: recorded?.effort ?? NEW_SESSION_EFFORT,
      permissionMode: recorded?.permissionMode ?? this.config.modeOf(sessionId) ?? NEW_SESSION_MODE,
    };
  }

  /** Every running process, for the web app's list (design §13.2). */
  list(): RunnerProcess[] {
    return [...this.entries.values()].map((entry) => ({
      sessionId: entry.sessionId,
      pid: entry.process.pid ?? 0,
      origin: entry.state.origin,
      state: entry.state,
      settings: this.settings(entry.sessionId),
    }));
  }

  /** The mode the running process last reported; null with no process (design §13.2). */
  confirmedMode(sessionId: string): string | null {
    return this.entries.get(sessionId)?.confirmedMode ?? null;
  }

  /**
   * Records a change, then applies it to a running process (design §13.4): a model or mode as a
   * control request at once, a new effort level, or a return to the default model, by closing the
   * process now when idle or at its turn's end, so the next message resumes with the new flags.
   */
  setSettings(sessionId: string, change: Partial<SessionSettings>): void {
    const before = this.settings(sessionId);
    const next = { ...before, ...change };
    // Only the owner's choices are recorded, so a default never outranks a transcript's mode.
    const recorded = this.record.get(sessionId) ?? {
      model: null,
      effort: null,
      permissionMode: null,
    };
    this.record.put(sessionId, { ...recorded, ...change });
    const entry = this.entries.get(sessionId);
    if (entry !== undefined) {
      if (change.model !== undefined && change.model !== before.model && change.model !== null)
        entry.process.control({ subtype: "set_model", model: change.model });
      if (
        change.permissionMode !== undefined &&
        change.permissionMode !== null &&
        change.permissionMode !== entry.confirmedMode
      ) {
        entry.confirmedMode = "unknown";
        entry.process.control({ subtype: "set_permission_mode", mode: change.permissionMode });
      }
      const restart =
        (change.effort !== undefined && change.effort !== before.effort) ||
        (change.model === null && before.model !== null);
      if (restart) {
        if (entry.state.phase === "idle") this.close(entry);
        else entry.closeAfterTurn = true;
      }
    }
    this.emit({ type: "settings_changed", sessionId, settings: next });
  }

  /** The session a plugin token belongs to, or null for a token no running process holds. */
  sessionOfToken(token: string): string | null {
    return this.byToken.get(token) ?? null;
  }

  /** Starts a new session in `dir` with its first message. */
  async start(
    o: {
      dir: string;
      sessionId: string;
      firstMessage: UserContent;
      origin: Origin;
    } & SessionOptions,
  ): Promise<void> {
    if (this.entries.has(o.sessionId)) {
      await this.send(o.sessionId, o.firstMessage, o.origin, o);
      return;
    }
    if (!this.config.folderExists(o.dir))
      throw runnerError("folder_missing", `${o.dir} does not exist`);
    this.recordOptions(o.sessionId, o);
    if (o.converse === undefined) await this.whenCapacity(o.sessionId);
    const entry = this.spawn(o.sessionId, o.dir, o, o.origin, { newSessionId: o.sessionId });
    this.write(entry, o.firstMessage, o.origin);
    // A headless Claude Code never titles its session itself, so ask for the title a terminal
    // session gets; Claude Code saves it as the session's AI title (GH-461).
    const description = textOf(o.firstMessage);
    if (description !== "")
      entry.process.control({ subtype: "generate_session_title", description, persist: true });
    await entry.started;
  }

  /**
   * Sends a message: the next turn of a running process, or a resume in the session's folder.
   * "queued" when it waits: for a free process at the cap, a restart for a new setting, or a rename
   * (`waitsFor` says which). `held_elsewhere` when another program, a terminal or `claude --bg`,
   * runs the session: nothing is written; from the web app, which can't ask the owner to take it
   * over, that is the `busy_elsewhere` error instead.
   */
  async send(
    sessionId: string,
    content: UserContent,
    origin: Origin,
    options: SessionOptions & { dir?: string; fromQueue?: boolean } = {},
  ): Promise<SendOutcome> {
    const fromQueue = options.fromQueue === true;
    this.recordOptions(sessionId, options);
    const running = this.entries.get(sessionId);
    if (running !== undefined && (running.closeAfterTurn || running.command !== null)) {
      // The process closes at its turn's end for a new setting, and the resumed one takes this; or
      // a rename is running, and this goes in as the next turn once its result comes (§13.2).
      running.held.push({ content, origin, settle: () => {} });
      this.emit({ type: "queued", sessionId });
      return "queued";
    }
    if (running !== undefined) {
      if (running.state.phase === "idle" && this.now() - running.state.since > RECHECK_IDLE_MS) {
        const other = await this.otherProcess(sessionId, running.process.pid);
        if (other !== null) return held(sessionId, other, origin);
      }
      // The entry may have closed while the check ran; resume below.
      if (this.entries.get(sessionId) === running) {
        this.write(running, content, origin, fromQueue);
        return "sent";
      }
    }

    const dir = options.dir ?? this.config.cwdOf(sessionId);
    if (dir === null || !this.config.folderExists(dir))
      throw runnerError("folder_missing", `the folder of session ${sessionId} is gone`);
    const other = await this.otherProcess(sessionId, undefined);
    if (other !== null) return held(sessionId, other, origin);
    // Another caller may have resumed it while this one checked.
    const raced = this.entries.get(sessionId);
    if (raced !== undefined) {
      this.write(raced, content, origin, fromQueue);
      return "sent";
    }
    if (!this.isConverse(sessionId, options) && !this.hasCapacity()) {
      this.waiting.push({
        sessionId,
        content,
        origin,
        options: { ...options, dir },
        // The caller already has "queued"; a resume that fails later is reported as an exit.
        settle: (r) => {
          if (!r.ok) this.reportFailure(sessionId, r.error);
        },
      });
      this.emit({ type: "queued", sessionId });
      return "queued";
    }
    const entry = this.spawn(sessionId, dir, options, origin, { resumeId: sessionId });
    this.write(entry, content, origin, fromQueue);
    await entry.started;
    return "sent";
  }

  /** A failure found after the caller had its answer, reported as an exit that started nothing. */
  private reportFailure(sessionId: string, error: RunnerError): void {
    this.emit({
      type: "exited",
      sessionId,
      code: null,
      signal: null,
      reason: "crashed",
      inTurn: false,
      stderrTail: "",
      error,
    });
  }

  /**
   * The process other than `ownPid` that `claude agents` lists for the session, or null. When there
   * is one, the runner's own idle process for the session is closed: the other one has the session,
   * so a later write goes to a fresh resume (design §13.2).
   */
  private async otherProcess(
    sessionId: string,
    ownPid: number | undefined,
  ): Promise<RunningAgent | null> {
    const agents = await this.config.listAgents().catch(() => []);
    const other = agents.find(
      (a) => a.sessionId === sessionId && (a.pid === null || a.pid !== ownPid),
    );
    if (other === undefined) return null;
    const own = this.entries.get(sessionId);
    if (own !== undefined && own.state.phase === "idle" && own.command === null) this.close(own);
    return other;
  }

  /**
   * The take-over step the owner's messages and the supervisor's share (GH-59-D5): another program's
   * process for the session is stopped when it is idle (CC-39). `free`: none runs it; `taken_over`:
   * it was stopped; `mid_turn`: it runs a turn and is left alone, for the caller to ask or go around
   * it. A stop that fails throws `takeover_failed`.
   */
  async takeOverIdle(
    sessionId: string,
  ): Promise<"free" | "taken_over" | { mid_turn: HeldElsewhere }> {
    const other = await this.otherProcess(sessionId, this.entries.get(sessionId)?.process.pid);
    if (other === null) return "free";
    if (other.busy) return { mid_turn: heldOf(other) };
    await this.takeOver(sessionId);
    return "taken_over";
  }

  /**
   * Starts the session's process with no message, for a message between sessions to reach it
   * (SV-R66), and calls `opened` once it runs: at once, or `queued` while every place under the cap
   * is mid-turn, once one frees. A process already running counts as opened.
   */
  resumeIdle(sessionId: string, opened: () => void): "resumed" | "queued" {
    if (this.entries.has(sessionId)) {
      opened();
      return "resumed";
    }
    const dir = this.config.cwdOf(sessionId);
    if (dir === null || !this.config.folderExists(dir))
      throw runnerError("folder_missing", `the folder of session ${sessionId} is gone`);
    const start = () => {
      if (!this.entries.has(sessionId)) {
        const entry = this.spawn(sessionId, dir, {}, "supervisor", { resumeId: sessionId });
        // Idle, so the turn the message starts on its own shows as one (see `spawn`).
        entry.state = { ...entry.state, phase: "idle" };
        this.closeWhenQuiet(entry);
      }
      opened();
    };
    if (this.hasCapacity()) {
      start();
      return "resumed";
    }
    void this.whenCapacity(sessionId).then(start);
    return "queued";
  }

  /**
   * Why a message `send` answered "queued" for waits (CC-40), in the order `send` checks: the process
   * closes at its turn's end for a new setting, a rename runs in it, or every place is mid-turn.
   */
  waitsFor(sessionId: string): "restart" | "rename" | "slot" {
    const running = this.entries.get(sessionId);
    if (running?.closeAfterTurn === true) return "restart";
    if (running !== undefined && running.command !== null) return "rename";
    return "slot";
  }

  /**
   * Stops the process another program runs the session in (design §13.2): `claude stop <shortId>`
   * for a background session, SIGTERM to a terminal's pid and SIGKILL when `claude agents` still
   * lists it after 10 seconds. Resolves once the listing no longer shows the session, or fails with
   * `takeover_failed` after 15 seconds. The session then resumes in auto mode, like any session
   * nothing runs.
   */
  async takeOver(sessionId: string): Promise<void> {
    const t = this.config.takeOverTimings ?? TAKE_OVER_TIMINGS;
    const own = () => this.entries.get(sessionId)?.process.pid;
    const other = await this.otherProcess(sessionId, own());
    if (other === null) return;
    let problem = "";
    try {
      if (other.kind === "background") await this.config.stopAgent?.(other.shortId);
      else if (other.pid !== null) this.config.signal?.(other.pid, "SIGTERM");
    } catch (error) {
      problem = `: ${error instanceof Error ? error.message : String(error)}`;
    }
    let killed = false;
    for (let waited = 0; waited < t.giveUpAfterMs; waited += t.pollMs) {
      await new Promise((r) => setTimeout(r, t.pollMs));
      const still = await this.otherProcess(sessionId, own());
      if (still === null) {
        this.recordOptions(sessionId, { permissionMode: TAKEN_OVER_MODE });
        return;
      }
      if (
        !killed &&
        still.kind === "interactive" &&
        still.pid !== null &&
        waited + t.pollMs >= t.killAfterMs
      ) {
        killed = true;
        try {
          this.config.signal?.(still.pid, "SIGKILL");
        } catch {
          // Gone between the listing and the signal: the next check finds it gone.
        }
      }
    }
    throw runnerError(
      "takeover_failed",
      `the session's ${other.kind === "background" ? "background session" : "terminal"} was still running after ${t.giveUpAfterMs / 1000} seconds${problem}`,
    );
  }

  /**
   * Runs Claude Code's own `/rename <name>` in the session's process (design §13.2): at once when it
   * is idle, after a running turn, or by resuming the session, then closing that process again. It
   * never goes through `send`'s queues, which replay plain messages; a later call replaces the name.
   */
  rename(sessionId: string, name: string): Promise<RenameOutcome> {
    const clean = name.replace(/\s+/g, " ").trim();
    // `/rename` with no name asks Claude Code to make one up, which nobody asked for.
    if (clean === "") return Promise.resolve({ outcome: "failed", detail: "the name is empty" });
    return new Promise((resolve) => {
      const pending = this.renames.get(sessionId);
      if (pending === undefined) this.renames.set(sessionId, { name: clean, waiters: [resolve] });
      else {
        pending.name = clean;
        pending.waiters.push(resolve);
      }
      void this.tryRename(sessionId);
    });
  }

  private settleRename(sessionId: string, outcome: RenameOutcome): void {
    const pending = this.renames.get(sessionId);
    this.renames.delete(sessionId);
    for (const wake of pending?.waiters ?? []) wake(outcome);
  }

  /**
   * Runs a pending rename when the session's process is free of turns, or resumes it for one; a
   * session another program runs answers `busy_elsewhere` at once.
   */
  private async tryRename(sessionId: string): Promise<void> {
    const pending = this.renames.get(sessionId);
    if (pending === undefined) return;
    const running = this.entries.get(sessionId);
    if (running !== undefined) {
      const free = () =>
        running.state.phase === "idle" &&
        running.untaken.length === 0 &&
        !running.closeAfterTurn &&
        running.command === null;
      // Otherwise the turn's end, the command's end or the process's exit tries again.
      if (!free()) return;
      if (this.now() - running.state.since > RECHECK_IDLE_MS) {
        const other = await this.otherProcess(sessionId, running.process.pid);
        if (other !== null) return this.refuseRename(sessionId, other);
        if (this.entries.get(sessionId) !== running) return void this.tryRename(sessionId);
        // A turn may have started while the check ran; its end tries again.
        if (!free()) return;
      }
      this.runCommand(running, false);
      return;
    }
    const dir = this.config.cwdOf(sessionId);
    if (dir === null || !this.config.folderExists(dir)) {
      this.settleRename(sessionId, {
        outcome: "failed",
        detail: `the folder of session ${sessionId} is gone`,
      });
      return;
    }
    const other = await this.otherProcess(sessionId, undefined);
    if (other !== null) return this.refuseRename(sessionId, other);
    // No "queued" event: no message waits, only a command.
    if (!this.isConverse(sessionId, {})) await this.whenCapacity(sessionId, false);
    // Another caller may have resumed it meanwhile; that process's turn ends try again.
    if (this.entries.has(sessionId)) return void this.tryRename(sessionId);
    if (!this.renames.has(sessionId)) return;
    const entry = this.spawn(sessionId, dir, {}, "chat", { resumeId: sessionId });
    this.runCommand(entry, true);
  }

  /** Another program runs the session: the rename is its to make there (design §13.2). */
  private refuseRename(sessionId: string, other: RunningAgent): void {
    this.settleRename(sessionId, {
      outcome: "busy_elsewhere",
      detail: `session ${sessionId} runs ${other.kind === "background" ? "in the background" : "in a terminal"}`,
    });
  }

  private runCommand(entry: Entry, resumedForIt: boolean): void {
    const pending = this.renames.get(entry.sessionId);
    if (pending === undefined) return;
    this.renames.delete(entry.sessionId);
    clearTimeout(entry.idleTimer);
    // A command Claude Code never answers fails, and its process is closed, so nothing waits on it.
    const timer = setTimeout(() => {
      if (entry.command !== command) return;
      for (const wake of command.waiters.splice(0))
        wake({ outcome: "failed", detail: "Claude Code did not answer the rename" });
      this.close(entry);
    }, COMMAND_TIMEOUT_MS);
    timer.unref?.();
    const command = { waiters: pending.waiters, resumedForIt, timer };
    entry.command = command;
    // A turn's phase, so nothing else is written meanwhile, but no turn_started: no turn runs.
    entry.state = { ...entry.state, phase: "turn", origin: "chat", since: this.now() };
    entry.process.write(`/rename ${pending.name}`);
  }

  /** The command's result: idle again, its callers answered, held messages written. */
  private endCommand(entry: Entry, message: Record<string, unknown>): void {
    const command = entry.command;
    if (command === null) return;
    clearTimeout(command.timer);
    entry.command = null;
    entry.state = { ...entry.state, phase: "idle", since: this.now() };
    const outcome: RenameOutcome =
      message["is_error"] === true
        ? {
            outcome: "failed",
            detail: typeof message["result"] === "string" ? message["result"] : "the rename failed",
          }
        : { outcome: "renamed" };
    for (const wake of command.waiters) wake(outcome);
    this.afterCommand(entry, command.resumedForIt);
    // Last, once held messages are written: a start this wakes may close the process if it is idle.
    this.emit({ type: "command_ended", sessionId: entry.sessionId });
  }

  private afterCommand(entry: Entry, resumedForIt: boolean): void {
    if (entry.closeAfterTurn) {
      this.endTurnTail(entry);
      return;
    }
    const held = entry.held.splice(0);
    for (const h of held) this.write(entry, h.content, h.origin, true);
    if (held.length > 0) return;
    if (this.renames.has(entry.sessionId)) {
      void this.tryRename(entry.sessionId);
      return;
    }
    if (resumedForIt) {
      this.close(entry);
      this.drainWaiting();
      return;
    }
    this.endTurnTail(entry);
  }

  /** Ends the session's process now and cancels its open requests. */
  stop(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return;
    this.cancelRequests(sessionId);
    entry.ending ??= "stopped";
    entry.process.kill();
  }

  stopAll(): void {
    for (const entry of this.entries.values()) entry.ending ??= "service_stopping";
    for (const sessionId of Array.from(this.entries.keys())) this.stop(sessionId);
  }

  /** Opens a request from the plugin of the process holding `token`; null for an unknown token. */
  openRequest(token: string, request: RunnerRequest): string | null {
    const sessionId = this.byToken.get(token);
    if (sessionId === undefined) return null;
    const requestId = randomUUID();
    this.pending.set(requestId, {
      sessionId,
      request,
      token,
      answer: null,
      gone: false,
      waiters: [],
    });
    this.emit({ type: "request", sessionId, requestId, request });
    this.awaitPoll(requestId);
    return requestId;
  }

  /**
   * Waits up to `waitMs` for a request's answer: the answer, "pending" when none came in time,
   * "gone" when it was cancelled, or "unknown" for a request the token doesn't own.
   */
  async poll(
    token: string,
    requestId: string,
    waitMs: number,
  ): Promise<RunnerAnswer | "pending" | "gone" | "unknown"> {
    const pending = this.pending.get(requestId);
    if (pending === undefined || pending.token !== token) return "unknown";
    clearTimeout(pending.unpolled);
    if (pending.answer === null && !pending.gone) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        pending.waiters.push(done);
      });
    }
    if (pending.gone) {
      this.pending.delete(requestId);
      return "gone";
    }
    if (pending.answer === null) {
      this.awaitPoll(requestId);
      return "pending";
    }
    this.pending.delete(requestId);
    return pending.answer;
  }

  /** Closes the request, with no answer, unless its hook polls it again in time. */
  private awaitPoll(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined) return;
    pending.unpolled = setTimeout(() => {
      this.pending.delete(requestId);
      this.closeRequest(requestId, pending, null);
    }, this.config.abandonAfterMs ?? ABANDON_AFTER_MS);
    pending.unpolled.unref?.();
  }

  /** The session's requests still waiting for an answer, oldest first (design §13.2). */
  openRequests(sessionId: string): { requestId: string; request: RunnerRequest }[] {
    return Array.from(this.pending)
      .filter(([, p]) => p.sessionId === sessionId && p.answer === null && !p.gone)
      .map(([requestId, p]) => ({ requestId, request: p.request }));
  }

  /** Answers a request; the first answer wins, so a later one returns false. */
  answer(requestId: string, answer: RunnerAnswer): boolean {
    const pending = this.pending.get(requestId);
    if (pending === undefined || pending.answer !== null || pending.gone) return false;
    pending.answer = answer;
    this.closeRequest(requestId, pending, answer);
    return true;
  }

  private cancelRequests(sessionId: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.sessionId !== sessionId || pending.answer !== null) continue;
      // Kept until the plugin's poll reads it as gone.
      pending.gone = true;
      this.closeRequest(requestId, pending, null);
    }
  }

  /** Wakes the request's polls and tells the request closed. */
  private closeRequest(requestId: string, pending: Pending, answer: RunnerAnswer | null): void {
    clearTimeout(pending.unpolled);
    for (const wake of pending.waiters.splice(0)) wake();
    this.emit({ type: "request_closed", sessionId: pending.sessionId, requestId, answer });
  }

  /** The processes `maxRunning` counts: every one but the supervisor agents'. */
  private running(): Entry[] {
    return [...this.entries.values()].filter((e) => e.converse === undefined);
  }

  private isConverse(sessionId: string, options: SessionOptions): boolean {
    return options.converse !== undefined || this.converse.has(sessionId);
  }

  private hasCapacity(): boolean {
    if (this.running().length < this.config.maxRunning) return true;
    return this.closeIdleLongest();
  }

  /** At the cap, closes the process idle longest; false when every process is mid-turn. */
  private closeIdleLongest(): boolean {
    const idle = this.running()
      .filter((e) => e.state.phase === "idle")
      .sort((a, b) => a.state.since - b.state.since)
      .at(0);
    if (idle === undefined) return false;
    this.close(idle);
    return true;
  }

  private async whenCapacity(sessionId: string, announce = true): Promise<void> {
    if (this.hasCapacity()) return;
    if (announce) this.emit({ type: "queued", sessionId });
    await new Promise<void>((resolve) => {
      const check = this.subscribe((event) => {
        if (
          event.type !== "exited" &&
          event.type !== "turn_ended" &&
          event.type !== "command_ended"
        )
          return;
        if (!this.hasCapacity()) return;
        check();
        resolve();
      });
    });
  }

  /** Removes an entry at once, so the next send resumes; the process ends after its kill. */
  private close(entry: Entry): void {
    this.drop(entry);
    entry.ending ??= "closed";
    entry.process.kill();
  }

  private drop(entry: Entry): void {
    if (this.entries.get(entry.sessionId) !== entry) return;
    clearTimeout(entry.idleTimer);
    this.entries.delete(entry.sessionId);
    this.byToken.delete(entry.token);
  }

  private spawn(
    sessionId: string,
    dir: string,
    options: SessionOptions,
    origin: Origin,
    id: { resumeId?: string; newSessionId?: string },
  ): Entry {
    if (options.converse !== undefined) this.converse.set(sessionId, options.converse);
    const converse = this.converse.get(sessionId);
    // A supervisor agent is no one's work: unrecorded, no session list or snapshot holds it.
    if (converse === undefined) this.config.recordRun?.(sessionId, origin);
    const token = randomBytes(32).toString("hex");
    const recorded = this.settings(sessionId);
    const permissionMode =
      options.permissionMode ??
      this.record.get(sessionId)?.permissionMode ??
      (id.resumeId !== undefined ? this.config.modeOf(id.resumeId) : null) ??
      NEW_SESSION_MODE;
    const flags = {
      ...options.flags,
      ...(options.flags?.model === undefined && recorded.model !== null
        ? { model: recorded.model }
        : {}),
      ...(options.flags?.effort === undefined && recorded.effort !== null
        ? { effort: recorded.effort }
        : {}),
      ...converse?.flags,
    };
    const process = this.config.spawn({
      command: this.config.claudeCommand,
      args: claudeArgs({
        pluginDir: this.config.pluginDir,
        permissionMode,
        flags,
        ...id,
      }),
      cwd: dir,
      env: {
        ...sessionEnv({ ...this.config.env, ...options.env }, desktopEnv()),
        CC_API_URL: this.config.apiUrl(),
        CC_SESSION_TOKEN: token,
        // The plugin leaves an ask to the mode when nobody is asked in it (auto mode's classifier).
        CC_PERMISSION_MODE: permissionMode,
        // This service answers "the mode decides" from the mode the process confirmed (design §13.3).
        CC_MODE_ANSWERS: "1",
      },
    });
    let settleStart: { resolve: () => void; reject: (e: RunnerError) => void } | undefined;
    const started = new Promise<void>((resolve, reject) => {
      settleStart = { resolve, reject };
    });
    // A caller that never awaits `started` must not see an unhandled rejection.
    started.catch(() => {});
    const entry: Entry = {
      sessionId,
      dir,
      token,
      process,
      state: { phase: "starting", origin: "web", since: this.now(), startedAt: this.now() },
      idleTimer: undefined,
      converse,
      started,
      untaken: [],
      confirmedMode: "unknown",
      closeAfterTurn: false,
      held: [],
      command: null,
    };
    this.entries.set(sessionId, entry);
    if (process.pid !== undefined) this.config.pids?.add(process.pid);
    this.byToken.set(token, sessionId);

    process.on("message", (message) => {
      if (message["type"] === "system" && message["subtype"] === "init") settleStart?.resolve();
      const reported = message["permissionMode"];
      if (message["type"] === "system" && typeof reported === "string")
        this.confirmMode(entry, reported);
      if (message["type"] === "user" && message["isReplay"] === true) {
        const taken = entry.untaken.shift();
        if (taken !== undefined)
          this.emit({ type: "message_taken", sessionId, queued: taken.queued });
      }
      // Claude Code starts a turn on its own when a background command ends: `init`, then the turn.
      const ownTurn =
        (message["type"] === "system" && message["subtype"] === "init") ||
        message["type"] === "assistant";
      if (ownTurn && entry.state.phase === "idle" && entry.ending === undefined) {
        clearTimeout(entry.idleTimer);
        this.startTurn(entry, entry.state.origin);
      }
      if (message["type"] === "result" && entry.state.phase === "turn") {
        if (entry.command !== null) this.endCommand(entry, message);
        else this.endTurn(entry);
      }
      this.emit({ type: "message", sessionId, message });
    });
    process.on("exit", (exit) => this.onExit(entry, exit, id.resumeId !== undefined, settleStart));
    return entry;
  }

  /** `fromQueue`: the message waited in the runner's queue for a free process. */
  /**
   * The settings a web app start or send names, recorded before any process starts; for a running
   * process, the ones that differ are changed as `setSettings` changes them (design §13.4).
   */
  recordOptions(sessionId: string, options: SessionOptions): void {
    const current = this.settings(sessionId);
    const { permissionMode } = options;
    const model = options.flags?.model;
    const effort = options.flags?.effort;
    const changed: Partial<SessionSettings> = {
      ...(permissionMode === undefined || permissionMode === current.permissionMode
        ? {}
        : { permissionMode }),
      ...(model === undefined || model === current.model ? {} : { model }),
      ...(effort === undefined || effort === current.effort ? {} : { effort }),
    };
    if (Object.keys(changed).length > 0) this.setSettings(sessionId, changed);
  }

  /** A mode the process reported: its confirmed mode, and the record's (design §13.4). */
  private confirmMode(entry: Entry, mode: string): void {
    entry.confirmedMode = mode;
    const settings = this.settings(entry.sessionId);
    if (this.record.get(entry.sessionId)?.permissionMode === mode) return;
    const next = { ...settings, permissionMode: mode };
    this.record.put(entry.sessionId, next);
    this.emit({ type: "settings_changed", sessionId: entry.sessionId, settings: next });
  }

  private write(entry: Entry, content: UserContent, origin: Origin, fromQueue = false): void {
    clearTimeout(entry.idleTimer);
    const behind = entry.state.phase === "turn";
    entry.untaken.push({ origin, queued: behind || fromQueue });
    entry.process.write(content);
    if (!behind) this.startTurn(entry, origin);
  }

  private startTurn(entry: Entry, origin: Origin): void {
    entry.state = { ...entry.state, phase: "turn", origin, since: this.now() };
    this.emit({
      type: "turn_started",
      sessionId: entry.sessionId,
      origin,
      at: entry.state.since,
      pid: entry.process.pid ?? 0,
    });
  }

  private endTurn(entry: Entry): void {
    const at = this.now();
    const { origin } = entry.state;
    entry.state = { ...entry.state, phase: "idle", origin, since: at };
    this.emit({
      type: "turn_ended",
      sessionId: entry.sessionId,
      origin,
      at,
      pid: entry.process.pid ?? 0,
    });
    // A message the ended turn didn't take starts the next one.
    const next = entry.untaken[0];
    if (next !== undefined) {
      this.startTurn(entry, next.origin);
      return;
    }
    // A rename waiting for the turn to end runs now, in this process.
    if (this.renames.has(entry.sessionId) && !entry.closeAfterTurn) {
      void this.tryRename(entry.sessionId);
      return;
    }
    this.endTurnTail(entry);
  }

  /** What follows a turn or a command that leaves the process idle with nothing to write. */
  private endTurnTail(entry: Entry): void {
    if (entry.closeAfterTurn) {
      this.close(entry);
      // The resume carries the new settings; messages held for it go in as its turns.
      for (const held of entry.held.splice(0))
        void this.send(entry.sessionId, held.content, held.origin, { fromQueue: true }).catch(
          () => {},
        );
      return;
    }
    this.closeWhenQuiet(entry);
    this.drainWaiting();
  }

  /** A quiet process is closed; the next message resumes it. */
  private closeWhenQuiet(entry: Entry): void {
    const idleMs =
      entry.converse === undefined
        ? this.config.idleEndHours * 3_600_000
        : entry.converse.idleEndMinutes * 60_000;
    entry.idleTimer = setTimeout(() => this.close(entry), idleMs);
    entry.idleTimer.unref?.();
  }

  private onExit(
    entry: Entry,
    exit: ProcessExit,
    resumed: boolean,
    settleStart: { resolve: () => void; reject: (e: RunnerError) => void } | undefined,
  ): void {
    // A rename command is no turn, so its process ending cuts nothing off.
    const inTurn = entry.state.phase === "turn" && entry.command === null;
    const command = entry.command;
    entry.command = null;
    this.drop(entry);
    if (entry.process.pid !== undefined) this.config.pids?.remove(entry.process.pid);
    this.cancelRequests(entry.sessionId);
    // A resume that exits before the session starts failed; it is never restarted fresh under the
    // same id, which would lose its history.
    const error =
      !exit.sawInit && resumed
        ? runnerError("resume_failed", exit.stderrTail || `claude exited with code ${exit.code}`)
        : undefined;
    if (!exit.sawInit)
      settleStart?.reject(
        error ?? runnerError("resume_failed", exit.stderrTail || "claude exited before starting"),
      );
    this.emit({
      type: "exited",
      sessionId: entry.sessionId,
      code: exit.code,
      signal: exit.signal,
      reason: entry.ending ?? "crashed",
      inTurn,
      stderrTail: exit.stderrTail,
      ...(error ? { error } : {}),
    });
    if (command !== null) clearTimeout(command.timer);
    for (const wake of command?.waiters ?? [])
      wake({
        outcome: "failed",
        detail: exit.stderrTail || `claude exited with code ${exit.code}`,
      });
    // A stop, from the web app or the service, starts nothing again.
    const stopping = entry.ending === "stopped" || entry.ending === "service_stopping";
    if (stopping)
      this.settleRename(entry.sessionId, { outcome: "failed", detail: "the session was stopped" });
    // Messages held behind a command that never ended go to a resumed process, as after a close.
    if (command !== null && !stopping)
      for (const held of entry.held.splice(0))
        void this.send(entry.sessionId, held.content, held.origin, { fromQueue: true }).catch(
          () => {},
        );
    // A rename that waited for this process resumes the session now.
    if (!stopping && this.renames.has(entry.sessionId) && !this.entries.has(entry.sessionId))
      void this.tryRename(entry.sessionId);
    this.drainWaiting();
  }

  /** Writes the oldest waiting call once a process can run it. */
  private drainWaiting(): void {
    while (this.waiting.length > 0 && this.hasCapacity()) {
      const next = this.waiting.shift();
      if (next === undefined) return;
      this.send(next.sessionId, next.content, next.origin, {
        ...next.options,
        fromQueue: true,
      }).then(
        () => next.settle({ ok: true }),
        (error: unknown) =>
          next.settle({
            ok: false,
            error: isRunnerError(error) ? error : runnerError("resume_failed", String(error)),
          }),
      );
    }
  }
}

/** A message's typed text, its text blocks joined, trimmed; empty for one with no text. */
const textOf = (content: UserContent): string =>
  (typeof content === "string"
    ? content
    : content
        .map((block) =>
          "type" in block && block.type === "text" && "text" in block ? String(block.text) : "",
        )
        .filter((text) => text !== "")
        .join("\n")
  ).trim();

export const runnerError = (kind: RunnerError["kind"], detail: string): RunnerError => ({
  kind,
  detail,
});

export const isRunnerError = (value: unknown): value is RunnerError =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  ["resume_failed", "folder_missing", "busy_elsewhere", "takeover_failed"].includes(
    String(value.kind),
  );

/**
 * `send`'s answer for a session another program runs: `held_elsewhere`, or for the web app, which
 * has no take-over question, the `busy_elsewhere` error it already shows (design §13.2).
 */
const held = (sessionId: string, other: RunningAgent, origin: Origin): SendOutcome => {
  if (origin === "web")
    throw runnerError(
      "busy_elsewhere",
      `session ${sessionId} is open in ${other.kind === "background" ? "the background" : "a terminal"}`,
    );
  return { held_elsewhere: heldOf(other) };
};

const heldOf = (other: RunningAgent): HeldElsewhere => ({
  where: other.kind === "background" ? "background" : "terminal",
  pid: other.pid,
  shortId: other.shortId,
});
