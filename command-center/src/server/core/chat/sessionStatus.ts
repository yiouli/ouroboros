import type { SessionStatus } from "@pixie/command-center-relay";
import { z } from "zod";
import type { RunState, RunnerRequest } from "../runner/SessionRunner.ts";
import type { LastEntryKind, UsageLimit } from "../sync/functions/ingestState.ts";

/**
 * What `claude agents` reports a terminal session doing: running a turn, finished its turn, or
 * stopped on a question or a permission prompt. Null when it reports none of them.
 */
export type TerminalState = "busy" | "idle" | "waiting" | null;

/** A session a terminal runs: its state, and when its process started (null when not reported). */
export type TerminalAgent = { state: TerminalState; startedAt: number | null };

/** `claude agents --json`: the running sessions, by id, with the status interactive ones carry. */
const agentsSchema = z.array(
  z.looseObject({
    sessionId: z.string(),
    status: z.unknown().optional(),
    startedAt: z.unknown().optional(),
  }),
);

const terminalState = (status: unknown): TerminalState =>
  status === "busy" || status === "idle" || status === "waiting" ? status : null;

/** The sessions `claude agents --json` lists with each one's state, or null when its answer is garbled. */
export const parseTerminalAgents = (stdout: string): ReadonlyMap<string, TerminalAgent> | null => {
  try {
    const listed = agentsSchema.safeParse(JSON.parse(stdout));
    if (!listed.success) return null;
    return new Map(
      listed.data.map((a) => [
        a.sessionId,
        {
          state: terminalState(a.status),
          startedAt: typeof a.startedAt === "number" ? a.startedAt : null,
        },
      ]),
    );
  } catch {
    return null;
  }
};

/** Whether two reports of a terminal session say the same, so its status needn't be re-shown. */
export const sameTerminal = (a: TerminalAgent | undefined, b: TerminalAgent | undefined) =>
  a?.state === b?.state && a?.startedAt === b?.startedAt;

/** Whether background work still runs that the session's current process started; an earlier process's ended with it. */
const startedSince = (backgroundSinceMs: number | null, processStartedAt: number | null) =>
  backgroundSinceMs !== null && processStartedAt !== null && backgroundSinceMs >= processStartedAt;

/**
 * Whether a session row's background work changed, which redraws its status line: a completion
 * notice's turn can start and end between two `claude agents` polls (GH-386).
 */
export const backgroundChanged = (
  before: { backgroundSinceMs: number | null } | null,
  after: { backgroundSinceMs: number | null } | null,
) => (before?.backgroundSinceMs ?? null) !== (after?.backgroundSinceMs ?? null);

/** Whether a session row's usage limit changed, which redraws its status line (GH-670). */
export const usageLimitChanged = (
  before: { usageLimit: UsageLimit | null } | null,
  after: { usageLimit: UsageLimit | null } | null,
) =>
  (before?.usageLimit ?? null) === null
    ? (after?.usageLimit ?? null) !== null
    : (after?.usageLimit ?? null) === null ||
      before?.usageLimit?.resetsAtMs !== after?.usageLimit?.resetsAtMs;

/** What runs right now: the runner's sessions, the terminal sessions `claude agents` lists, and open requests. */
export type LiveSessions = {
  runner: (sessionId: string) => RunState | null;
  /** Sessions another program (a terminal) runs, with what `claude agents` reports of each. */
  terminal: ReadonlyMap<string, TerminalAgent>;
  /** Sessions with an approval request or question waiting for an answer. */
  waiting: ReadonlySet<string>;
  /** The open approval request or question of a session the runner runs, when one waits. */
  request?: (sessionId: string) => RunnerRequest | null;
  /** Whether the chat database records the session's last runner turn as cut off. */
  cutOff: (sessionId: string) => boolean;
  /** Whether a session whose turn ended waits although background work it started is open (GH-98). */
  waits?: (sessionId: string) => boolean;
  /** The time now, for whether a usage limit has reset; the clock when not given. */
  now?: () => number;
};

/**
 * One session's status, for its dashboard row and its chat threads' status line (design §10.1). A
 * terminal session's turn is what `claude agents` reports, since a transcript ending on a tool call
 * can be a question or a permission prompt waiting on the person (GH-380); only when it reports
 * nothing is the turn read from the transcript's last entry. A finished turn, the runner's or a
 * terminal's, still counts as working while background work its process started runs, which
 * `claude agents` reports as idle (GH-386), unless the session waits on the owner or none of that work
 * can end by itself (GH-98); work an earlier process started ended with it. A session nothing runs is interrupted
 * when its last turn was cut off, by the chat database's record or by a transcript that ends
 * partway through a turn, whatever ran it (B.20).
 */
export const sessionStatus = (
  s: {
    id: string;
    lastEntryKind: LastEntryKind;
    backgroundSinceMs: number | null;
    usageLimit?: UsageLimit | null;
  },
  live: LiveSessions,
): SessionStatus => {
  // The last turn ended on the account's usage limit, which has not reset yet (GH-670).
  const limit = s.usageLimit ?? null;
  const limited =
    limit !== null && (limit.resetsAtMs === null || (live.now ?? Date.now)() < limit.resetsAtMs);
  const worksOn = (processStartedAt: number | null) =>
    startedSince(s.backgroundSinceMs, processStartedAt) && live.waits?.(s.id) !== true;
  const run = live.runner(s.id);
  if (run !== null && live.waiting.has(s.id)) return "needs_approval";
  if (run !== null) {
    if (run.phase !== "idle") return "working";
    if (worksOn(run.startedAt)) return "working";
    return limited ? "usage_limit" : "waiting_for_input";
  }
  const midTurn = s.lastEntryKind === "user" || s.lastEntryKind === "assistant_tool";
  const terminal = live.terminal.get(s.id);
  if (terminal !== undefined) {
    if (terminal.state === "busy") return "working";
    if (terminal.state === "idle" && worksOn(terminal.startedAt)) return "working";
    if (terminal.state === "waiting") return "waiting_for_input";
    if (terminal.state === null && midTurn) return "working";
    return limited ? "usage_limit" : "waiting_for_input";
  }
  if (limited) return "usage_limit";
  return live.cutOff(s.id) || midTurn ? "interrupted" : "idle";
};
