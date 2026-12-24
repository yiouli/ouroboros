import { describe, expect, it } from "vitest";
import type { RunState } from "../runner/SessionRunner.ts";
import {
  backgroundChanged,
  type LiveSessions,
  usageLimitChanged,
  parseTerminalAgents,
  sessionStatus,
  type TerminalState,
} from "./sessionStatus.ts";

const live = (o: {
  runner?: Record<string, RunState>;
  terminal?: string[] | Record<string, TerminalState>;
  /** When each terminal session's process started; 100 when not given. */
  startedAt?: Record<string, number>;
  waiting?: string[];
  cutOff?: string[];
  now?: number;
}): LiveSessions => ({
  runner: (id) => o.runner?.[id] ?? null,
  terminal: new Map(
    (Array.isArray(o.terminal)
      ? o.terminal.map((id): [string, TerminalState] => [id, null])
      : Object.entries(o.terminal ?? {})
    ).map(([id, state]) => [id, { state, startedAt: o.startedAt?.[id] ?? 100 }]),
  ),
  waiting: new Set(o.waiting ?? []),
  cutOff: (id) => o.cutOff?.includes(id) ?? false,
  now: () => o.now ?? 1000,
});
const turn: RunState = { phase: "turn", origin: "chat", since: 1, startedAt: 100 };
const idle: RunState = { phase: "idle", origin: "web", since: 1, startedAt: 100 };

describe("sessionStatus", () => {
  it("reads a runner session from the runner: needs approval, working, waiting for input", () => {
    expect(
      sessionStatus(
        { id: "a", lastEntryKind: "assistant_end", backgroundSinceMs: null },
        live({ runner: { a: turn }, waiting: ["a"] }),
      ),
    ).toBe("needs_approval");
    expect(
      sessionStatus(
        { id: "a", lastEntryKind: "assistant_end", backgroundSinceMs: null },
        live({ runner: { a: turn } }),
      ),
    ).toBe("working");
    expect(
      sessionStatus(
        { id: "a", lastEntryKind: "user", backgroundSinceMs: null },
        live({ runner: { a: { ...turn, phase: "starting" } } }),
      ),
    ).toBe("working");
    expect(
      sessionStatus(
        { id: "a", lastEntryKind: "user", backgroundSinceMs: null },
        live({ runner: { a: idle } }),
      ),
    ).toBe("waiting_for_input");
  });

  it("reads a terminal session from the state `claude agents` reports (GH-380)", () => {
    // Stopped on a question or a permission prompt: the transcript ends on that tool call.
    const waiting = live({ terminal: { t: "waiting" } });
    expect(
      sessionStatus({ id: "t", lastEntryKind: "assistant_tool", backgroundSinceMs: null }, waiting),
    ).toBe("waiting_for_input");
    expect(
      sessionStatus({ id: "t", lastEntryKind: "user", backgroundSinceMs: null }, waiting),
    ).toBe("waiting_for_input");
    const busy = live({ terminal: { t: "busy" } });
    expect(
      sessionStatus({ id: "t", lastEntryKind: "assistant_end", backgroundSinceMs: null }, busy),
    ).toBe("working");
  });

  it("reads a terminal session from its transcript's last entry when `claude agents` reports no state", () => {
    const t = live({ terminal: ["t"] });
    expect(sessionStatus({ id: "t", lastEntryKind: "user", backgroundSinceMs: null }, t)).toBe(
      "working",
    );
    expect(
      sessionStatus({ id: "t", lastEntryKind: "assistant_tool", backgroundSinceMs: null }, t),
    ).toBe("working");
    expect(
      sessionStatus({ id: "t", lastEntryKind: "assistant_end", backgroundSinceMs: null }, t),
    ).toBe("waiting_for_input");
  });

  it("calls a session nothing runs idle when its last turn ended", () => {
    expect(
      sessionStatus({ id: "x", lastEntryKind: "assistant_end", backgroundSinceMs: null }, live({})),
    ).toBe("idle");
  });

  it("calls a session interrupted when nothing runs it and its last turn was cut off (GH-273)", () => {
    // The chat database recorded the cut-off, whatever the transcript's last entry.
    expect(
      sessionStatus(
        { id: "x", lastEntryKind: "assistant_end", backgroundSinceMs: null },
        live({ cutOff: ["x"] }),
      ),
    ).toBe("interrupted");
    // The transcript ends partway through a turn, whatever ran it.
    expect(
      sessionStatus({ id: "x", lastEntryKind: "user", backgroundSinceMs: null }, live({})),
    ).toBe("interrupted");
    expect(
      sessionStatus(
        { id: "x", lastEntryKind: "assistant_tool", backgroundSinceMs: null },
        live({}),
      ),
    ).toBe("interrupted");
    // Something runs it again: its own status wins.
    expect(
      sessionStatus(
        { id: "x", lastEntryKind: "user", backgroundSinceMs: null },
        live({ runner: { x: turn }, cutOff: ["x"] }),
      ),
    ).toBe("working");
    expect(
      sessionStatus(
        { id: "x", lastEntryKind: "assistant_end", backgroundSinceMs: null },
        live({ terminal: ["x"], cutOff: ["x"] }),
      ),
    ).toBe("waiting_for_input");
  });

  it("keeps each listed session's state from `claude agents --json` (GH-380)", () => {
    const listed = parseTerminalAgents(
      JSON.stringify([
        { sessionId: "busy", kind: "interactive", status: "busy" },
        { sessionId: "idle", kind: "interactive", status: "idle" },
        { sessionId: "asks", kind: "interactive", status: "waiting", waitingFor: "input needed" },
        { sessionId: "bg", kind: "background", state: "blocked", startedAt: 5 },
      ]),
    );
    expect(listed).toEqual(
      new Map([
        ["busy", { state: "busy", startedAt: null }],
        ["idle", { state: "idle", startedAt: null }],
        ["asks", { state: "waiting", startedAt: null }],
        ["bg", { state: null, startedAt: 5 }],
      ]),
    );
    expect(parseTerminalAgents("not json")).toBeNull();
    expect(parseTerminalAgents(JSON.stringify({ sessionId: "x" }))).toBeNull();
  });

  it("calls a terminal session working while background work it started runs (GH-386)", () => {
    // `claude agents` reports a finished turn as idle while a background task still runs.
    const t = live({ terminal: { t: "idle" }, startedAt: { t: 100 } });
    const s = (backgroundSinceMs: number | null): Parameters<typeof sessionStatus>[0] => ({
      id: "t",
      lastEntryKind: "assistant_end",
      backgroundSinceMs,
    });
    expect(sessionStatus(s(150), t)).toBe("working");
    expect(sessionStatus(s(null), t)).toBe("waiting_for_input");
    // Started by an earlier process, which took it down when it ended.
    expect(sessionStatus(s(50), t)).toBe("waiting_for_input");
    // A question or a permission prompt waits on the person whatever else runs.
    expect(sessionStatus(s(150), live({ terminal: { t: "waiting" } }))).toBe("waiting_for_input");
  });

  it("calls a runner session working while background work its process started runs (GH-386)", () => {
    const s = (backgroundSinceMs: number | null): Parameters<typeof sessionStatus>[0] => ({
      id: "a",
      lastEntryKind: "assistant_end",
      backgroundSinceMs,
    });
    const run = live({ runner: { a: idle } });
    expect(sessionStatus(s(150), run)).toBe("working");
    expect(sessionStatus(s(null), run)).toBe("waiting_for_input");
    // Started by a process the runner has since closed.
    expect(sessionStatus(s(50), run)).toBe("waiting_for_input");
    // An open request waits on the owner whatever else runs.
    expect(sessionStatus(s(150), live({ runner: { a: idle }, waiting: ["a"] }))).toBe(
      "needs_approval",
    );
  });

  it("notices the row's background work changing, so the status line is redrawn (GH-386)", () => {
    // A completion notice's turn can start and end between two `claude agents` polls.
    expect(backgroundChanged({ backgroundSinceMs: 150 }, { backgroundSinceMs: null })).toBe(true);
    expect(backgroundChanged(null, { backgroundSinceMs: 150 })).toBe(true);
    expect(backgroundChanged({ backgroundSinceMs: 150 }, { backgroundSinceMs: 150 })).toBe(false);
    expect(backgroundChanged(null, null)).toBe(false);
  });

  it("calls a session usage limited while its account's limit holds, until the reset or a new turn (GH-670)", () => {
    const limited = (resetsAtMs: number | null): Parameters<typeof sessionStatus>[0] => ({
      id: "a",
      lastEntryKind: "assistant_end",
      backgroundSinceMs: null,
      usageLimit: { resetsAtMs },
    });
    // The turn ended on Claude Code's "You've hit your limit" reply, before the reset time.
    expect(sessionStatus(limited(5000), live({ runner: { a: idle }, now: 1000 }))).toBe(
      "usage_limit",
    );
    expect(sessionStatus(limited(5000), live({ terminal: { a: "idle" }, now: 1000 }))).toBe(
      "usage_limit",
    );
    expect(sessionStatus(limited(5000), live({ now: 1000 }))).toBe("usage_limit");
    // A reply that names no reset time holds until the next turn.
    expect(sessionStatus(limited(null), live({ runner: { a: idle }, now: 1000 }))).toBe(
      "usage_limit",
    );
    // Past the reset time, the session is back to waiting on the person.
    expect(sessionStatus(limited(5000), live({ runner: { a: idle }, now: 6000 }))).toBe(
      "waiting_for_input",
    );
    // A running turn, or a request waiting on the owner, still shows as such.
    expect(sessionStatus(limited(5000), live({ runner: { a: turn }, now: 1000 }))).toBe("working");
    expect(
      sessionStatus(limited(5000), live({ runner: { a: idle }, waiting: ["a"], now: 1000 })),
    ).toBe("needs_approval");
  });

  it("notices the row's usage limit changing, so the status line is redrawn (GH-670)", () => {
    expect(usageLimitChanged(null, { usageLimit: { resetsAtMs: 5000 } })).toBe(true);
    expect(usageLimitChanged({ usageLimit: { resetsAtMs: 5000 } }, { usageLimit: null })).toBe(
      true,
    );
    expect(
      usageLimitChanged({ usageLimit: { resetsAtMs: 5000 } }, { usageLimit: { resetsAtMs: 9000 } }),
    ).toBe(true);
    expect(
      usageLimitChanged({ usageLimit: { resetsAtMs: 5000 } }, { usageLimit: { resetsAtMs: 5000 } }),
    ).toBe(false);
    expect(usageLimitChanged(null, { usageLimit: null })).toBe(false);
  });
});

describe("a session that waits although background work is open (GH-98)", () => {
  const s = { id: "a", lastEntryKind: "assistant_end" as const, backgroundSinceMs: 200 };
  const waits = () => true;

  it("counts as waiting once its turn ended, run by the command center or by a terminal", () => {
    expect(sessionStatus(s, live({ runner: { a: idle } }))).toBe("working");
    expect(sessionStatus(s, { ...live({ runner: { a: idle } }), waits })).toBe("waiting_for_input");
    const terminal = live({ terminal: { a: "idle" }, startedAt: { a: 100 } });
    expect(sessionStatus(s, terminal)).toBe("working");
    expect(sessionStatus(s, { ...terminal, waits })).toBe("waiting_for_input");
  });

  it("counts as working while a turn runs", () => {
    expect(sessionStatus(s, { ...live({ runner: { a: turn } }), waits })).toBe("working");
    expect(sessionStatus(s, { ...live({ terminal: { a: "busy" } }), waits })).toBe("working");
  });
});
