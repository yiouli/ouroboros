import type { Origin, SupervisorSendOutcome } from "../runner/SessionRunner.ts";
import { errorText } from "./common.ts";

export type DeliverDeps = {
  /**
   * The runner's send. A supervisor message without `resume` goes only to a process it runs, never
   * starting one; with `resume`, and an owner's message always, it goes as a message typed in the
   * session's channel, resuming a session no process runs.
   */
  runner: {
    send: (
      sessionId: string,
      text: string,
      origin: Origin,
      options?: { resume?: boolean },
    ) => Promise<SupervisorSendOutcome>;
    /** Ends the process another program, such as a terminal, runs the session in (SV-R26). */
    takeOver: (sessionId: string) => Promise<void>;
  };
  /** Sends text to a session another program runs as a message between Claude Code sessions: null once sent, else why not. */
  peers: (sessionId: string, text: string) => Promise<string | null>;
  log: (msg: string) => void;
};

/**
 * What became of a supervisor message: `sent` or `queued` reached the session or waits for a free
 * place; `not_running` found no process to write to without `resume`; `held_elsewhere` and `failed`
 * didn't reach it, with why.
 */
export type Delivery =
  | "sent"
  | "queued"
  | "not_running"
  | { held_elsewhere: string }
  | { failed: string };

/**
 * The one way a supervisor message, or the owner's words with the `chat` origin, reaches a working
 * session (SV-R66): the runner's process; a message between sessions when another program runs it
 * (SV-R53); with `resume`, a session no process runs is resumed (SV-R55), and one whose other
 * program the message didn't reach is taken over and sent again (SV-R26).
 */
export const deliver = async (
  deps: DeliverDeps,
  sessionId: string,
  text: string,
  resume: boolean,
  origin: "supervisor" | "chat" = "supervisor",
): Promise<Delivery> => {
  const send = () =>
    deps.runner.send(sessionId, text, origin, ...(resume ? [{ resume: true }] : []));
  try {
    const outcome = await send();
    if (typeof outcome !== "object") return outcome;
    const runs = outcome.held_elsewhere.where === "terminal" ? "terminal" : "background session";
    const peerWhy = await deps.peers(sessionId, text);
    if (peerWhy === null) return "sent";
    deps.log(`[Supervisor] message for session ${sessionId} not sent between sessions: ${peerWhy}`);
    if (!resume) return { held_elsewhere: `it runs in a ${runs}, outside the command center` };
    try {
      await deps.runner.takeOver(sessionId);
    } catch (error) {
      return {
        held_elsewhere: `the command center couldn't take it over from its ${runs}: ${errorText(error)}`,
      };
    }
    const again = await send();
    return typeof again === "object"
      ? { held_elsewhere: `it runs in a ${runs}, outside the command center` }
      : again;
  } catch (error) {
    return { failed: errorText(error) };
  }
};
