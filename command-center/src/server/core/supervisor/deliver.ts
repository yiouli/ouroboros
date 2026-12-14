import type { HeldElsewhere, RunState } from "../runner/SessionRunner.ts";
import { errorText } from "./common.ts";

export type DeliverDeps = {
  runner: {
    state: (sessionId: string) => RunState | null;
    /** The take-over step the owner's messages share (GH-59-D5): stops another program's idle process. */
    takeOverIdle: (
      sessionId: string,
    ) => Promise<"free" | "taken_over" | { mid_turn: HeldElsewhere }>;
    /** Starts the session's process with no message, calling `opened` once it runs. */
    resumeIdle: (sessionId: string, opened: () => void) => "resumed" | "queued";
  };
  /** Sends text to a live session as a message between Claude Code sessions: null once sent, else why not. */
  peers: (sessionId: string, text: string) => Promise<string | null>;
  /** Records a message that reached the session, so its dive shows it as the supervisor's. */
  delivered: (sessionId: string, text: string) => void;
  log: (msg: string) => void;
};

/**
 * What became of a supervisor message: `sent` reached the session; `queued` goes once a place
 * frees for its resume; `not_running` found no process and wasn't asked to resume one;
 * `held_elsewhere` and `failed` didn't reach it, with why.
 */
export type Delivery =
  | "sent"
  | "queued"
  | "not_running"
  | { held_elsewhere: string }
  | { failed: string };

/**
 * The one way a supervisor message reaches a working session (SV-R66): always as a message between
 * Claude Code sessions. A session another program runs idle is taken over and resumed first
 * (SV-R26); one mid-turn there gets the message where it runs, nothing stopped (GH-59-D6); one
 * nothing runs is resumed only with `resume` (SV-R55).
 */
export const deliver = async (
  deps: DeliverDeps,
  sessionId: string,
  text: string,
  resume: boolean,
): Promise<Delivery> => {
  const send = async (): Promise<string | null> => {
    const why = await deps.peers(sessionId, text);
    if (why === null) deps.delivered(sessionId, text);
    return why;
  };
  try {
    let step;
    try {
      step = await deps.runner.takeOverIdle(sessionId);
    } catch (error) {
      return {
        held_elsewhere: `the command center couldn't take it over from the process that runs it: ${errorText(error)}`,
      };
    }
    if (typeof step === "object") {
      const runs = step.mid_turn.where === "terminal" ? "terminal" : "background session";
      const why = await send();
      return why === null
        ? "sent"
        : { held_elsewhere: `it is mid-turn in a ${runs}, and the message to it failed: ${why}` };
    }
    if (deps.runner.state(sessionId) === null) {
      if (step === "free" && !resume) return "not_running";
      let waited = false;
      const sendWhenOpen = () => {
        if (!waited) return;
        void send().then(
          (why) => {
            if (why !== null)
              deps.log(`[Supervisor] queued message for session ${sessionId} not sent: ${why}`);
          },
          (error: unknown) =>
            deps.log(
              `[Supervisor] queued message for session ${sessionId} not sent: ${errorText(error)}`,
            ),
        );
      };
      // At once, `opened` runs before this returns, and the message goes below instead.
      waited = deps.runner.resumeIdle(sessionId, sendWhenOpen) === "queued";
      if (waited) return "queued";
    }
    const why = await send();
    return why === null ? "sent" : { failed: `the message between sessions failed: ${why}` };
  } catch (error) {
    return { failed: errorText(error) };
  }
};
