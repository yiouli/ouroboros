import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { ProcessEvents, SessionProcess, UserContent } from "../../runner/claudeProcess.ts";
import { isRunnerError, type RunningAgent, SessionRunner } from "../../runner/SessionRunner.ts";
import { Inbox, TakeoverPrompts } from "../ChatDb.ts";
import { DeliveryRouter, type RouterDeps, type SendOutcome } from "./DeliveryRouter.ts";
import { OWNER, threadWorld } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const THREAD = { channel: "DU0OWNER", root: "1.0" };

/** A claude -p stand-in that starts at once and records each turn. */
class FakeClaude extends EventEmitter<ProcessEvents> implements SessionProcess {
  readonly pid = 77;
  readonly written: UserContent[] = [];
  readonly cwd: string;
  constructor(cwd: string, exitBeforeInit: boolean) {
    super();
    this.cwd = cwd;
    queueMicrotask(() =>
      exitBeforeInit
        ? this.emit("exit", {
            code: 1,
            signal: null,
            stderrTail: "No conversation found",
            sawInit: false,
          })
        : this.emit("message", { type: "system", subtype: "init", session_id: S1 }),
    );
  }
  write(content: UserContent) {
    this.written.push(content);
  }
  control() {}
  kill() {}
}

type Calls = { calls: { method: string; args: unknown[] }[] };

/** Each status line the router set, in order. */
const statuses = (messenger: Calls): string[] =>
  messenger.calls.flatMap((c) => {
    const line = c.args[1];
    return c.method === "setStatus" && typeof line === "object" && line !== null && "status" in line
      ? [String(line.status)]
      : [];
  });

const setup = (
  o: {
    failResume?: boolean;
    terminal?: Set<string>;
    agentsHang?: boolean;
    sendThrows?: boolean;
    /** What `claude agents` lists; by default each `terminal` session, idle in a terminal. */
    listed?: () => RunningAgent[];
    stopAgent?: (shortId: string) => Promise<void>;
    signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
    /** Runs as each message is handed to the runner. */
    onSend?: (text: string) => void;
    maxRunning?: number;
    answered?: RouterDeps["answered"];
  } = {},
) => {
  const world = threadWorld();
  const { threads } = world;
  const inbox = new Inbox(world.db);
  threads.insert({
    session_id: S1,
    person: OWNER.id,
    channel: THREAD.channel,
    root: THREAD.root,
    project_dir: "/w/app",
    mirrored_entry: null,
    pending_start: false,
    status_message: null,
  });
  const spawned: FakeClaude[] = [];
  const terminal = o.terminal ?? new Set<string>();
  const runner = new SessionRunner({
    claudeCommand: "claude",
    pluginDir: "/plugin",
    apiUrl: () => "http://127.0.0.1:0",
    maxRunning: o.maxRunning ?? 4,
    idleEndHours: 4,
    env: {},
    spawn: ({ cwd }) => {
      const p = new FakeClaude(cwd, o.failResume === true);
      spawned.push(p);
      return p;
    },
    listAgents: () =>
      o.agentsHang === true
        ? new Promise(() => {})
        : Promise.resolve(
            o.listed?.() ??
              [...terminal].map((sessionId) => ({
                sessionId,
                pid: 4242,
                shortId: sessionId.slice(0, 8),
                name: null,
                cwd: null,
                kind: "interactive" as const,
                busy: false,
              })),
          ),
    folderExists: () => true,
    cwdOf: () => "/w/app/web",
    modeOf: () => null,
    stopAgent: o.stopAgent,
    signal: o.signal,
    takeOverTimings: { pollMs: 2, killAfterMs: 10, giveUpAfterMs: 30 },
  });
  const send = async (sessionId: string, text: string): Promise<SendOutcome> => {
    if (o.sendThrows === true) throw new Error("database is locked");
    o.onSend?.(text);
    try {
      return await runner.send(sessionId, text, "chat");
    } catch (error) {
      if (isRunnerError(error)) return { error: error.kind, detail: error.detail };
      throw error;
    }
  };
  const prompts = new TakeoverPrompts(world.db);
  const router = new DeliveryRouter({
    prompts,
    takeOver: (sessionId) => runner.takeOver(sessionId),
    takeOverIdle: (sessionId) => runner.takeOverIdle(sessionId),
    waitsFor: (sessionId) => runner.waitsFor(sessionId),
    messenger: world.messenger,
    threads,
    inbox,
    status: world.status,
    owners: [OWNER.id],
    send,
    inTurn: (id) => runner.state(id)?.phase === "turn",
    answered: o.answered,
  });
  runner.subscribe((e) => {
    if (e.type === "turn_started") void router.turnStarted(e.sessionId);
    if (e.type === "message_taken" && e.queued) router.queuedTaken(e.sessionId);
  });
  return { ...world, inbox, router, runner, spawned, terminal, prompts };
};

describe("DeliveryRouter", () => {
  it("sends the owner's reply under a dive's root to the dive's session, once, and nobody else's", async () => {
    const { router, messenger, spawned } = setup();
    const reply = messenger.say(THREAD, OWNER, "run the tests");
    expect(await router.route(reply)).toBe("delivered");
    expect(await router.route(reply)).toBe("ignored");
    expect(await router.route(messenger.say(THREAD, { id: "USTRANGER" }, "hi"))).toBe("ignored");
    expect(spawned[0]?.written).toEqual(["run the tests"]);
  });

  it("resumes an idle session in the folder its transcript records, with the message as its turn", async () => {
    const { router, messenger, spawned } = setup();
    expect(await router.route(messenger.say(THREAD, OWNER, "run the tests"))).toBe("delivered");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cwd).toBe("/w/app/web");
    expect(spawned[0]?.written).toEqual(["run the tests"]);
  });

  it("sends a message to a running session as its next turn, and handles a message only once", async () => {
    const { router, messenger, spawned } = setup();
    const first = messenger.say(THREAD, OWNER, "one");
    await router.route(first);
    await router.route(messenger.say(THREAD, OWNER, "two"));
    expect(await router.route(first)).toBe("ignored");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.written).toEqual(["one", "two"]);
  });

  it("keeps a message written behind a running turn until its own turn starts (GH-273)", async () => {
    const { router, messenger, spawned, inbox } = setup();
    await router.route(messenger.say(THREAD, OWNER, "one"));
    const second = messenger.say(THREAD, OWNER, "two");
    await router.route(second);
    const third = messenger.say(THREAD, OWNER, "three");
    await router.route(third);
    // "one" started its own turn; the two written behind it wait in the chat database.
    expect(inbox.queuedFor(S1).map((q) => q.message_id)).toEqual([second.at.id, third.at.id]);
    // Claude Code's replay of each says it took it, oldest first.
    const replay = (content: string) =>
      spawned[0]?.emit("message", { type: "user", isReplay: true, message: { content } });
    replay("one");
    expect(inbox.queuedFor(S1)).toHaveLength(2);
    replay("two");
    expect(inbox.queuedFor(S1).map((q) => q.message_id)).toEqual([third.at.id]);
    replay("three");
    expect(inbox.queuedFor(S1)).toEqual([]);
  });

  it("delivers, at start, each message an earlier build held for a terminal, oldest first (GH-338)", async () => {
    const { router, inbox, spawned } = setup();
    for (const [id, text, at] of [
      ["m2", "second", 20],
      ["m1", "first", 10],
    ] as const)
      inbox.addPending({
        message_id: id,
        session_id: S1,
        channel: THREAD.channel,
        root: THREAD.root,
        text,
        sent_at: at,
      });
    await router.drainPending();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.written).toEqual(["first", "second"]);
    expect(inbox.pendingSessions()).toEqual([]);
  });

  it("marks a message undelivered when the session can't be resumed", async () => {
    const { router, messenger } = setup({ failResume: true });
    const m = messenger.say(THREAD, OWNER, "continue");
    expect(await router.route(m)).toBe("undelivered");
    const marked = messenger.calls.find((c) => c.method === "markUndelivered");
    expect(marked?.args[0]).toEqual(m.at);
    expect(String(marked?.args[2])).toContain("could not be resumed");
  });

  it("keeps a message as waiting while it is handed to the runner, so a stop meanwhile can say so (GH-273)", async () => {
    // The runner checks whether a terminal holds the session before it resumes; the service stops mid-check.
    const { router, messenger, inbox, spawned } = setup({ agentsHang: true });
    const m = messenger.say(THREAD, OWNER, "continue");
    void router.route(m);
    await new Promise((r) => setTimeout(r, 0));
    expect(spawned).toHaveLength(0);
    expect(inbox.queuedFor(S1).map((q) => q.message_id)).toEqual([m.at.id]);
  });

  it("drops the waiting record once a message starts its own turn or is marked undelivered (GH-273)", async () => {
    const { router, messenger, inbox } = setup();
    expect(await router.route(messenger.say(THREAD, OWNER, "run the tests"))).toBe("delivered");
    expect(inbox.queuedFor(S1)).toEqual([]);
    const failed = setup({ failResume: true });
    expect(await failed.router.route(failed.messenger.say(THREAD, OWNER, "continue"))).toBe(
      "undelivered",
    );
    expect(failed.inbox.queuedFor(S1)).toEqual([]);
  });

  it("drops the waiting record when handing a message over fails unexpectedly (GH-273)", async () => {
    const { router, messenger, inbox } = setup({ sendThrows: true });
    await expect(router.route(messenger.say(THREAD, OWNER, "continue"))).rejects.toThrow("locked");
    expect(inbox.queuedFor(S1)).toEqual([]);
  });

  it("ignores a message from someone who isn't an owner", async () => {
    const { router, messenger, spawned } = setup();
    expect(await router.route(messenger.say(THREAD, { id: "U0OTHER" }, "hi"))).toBe("ignored");
    expect(spawned).toHaveLength(0);
  });

  it("ignores a message that isn't a reply under a dive's root", async () => {
    const { router, messenger, spawned } = setup();
    expect(await router.route(messenger.say({ channel: THREAD.channel }, OWNER, "hi"))).toBe(
      "ignored",
    );
    expect(await router.route(messenger.say({ channel: "G1", root: "5.0" }, OWNER, "hi"))).toBe(
      "ignored",
    );
    expect(spawned).toHaveLength(0);
  });

  it("marks a message an earlier build held undelivered when its session has no dive now", async () => {
    const { router, inbox, messenger, spawned } = setup();
    inbox.addPending({
      message_id: "m1",
      session_id: S1,
      channel: "G1",
      root: "",
      text: "hi",
      sent_at: 1,
    });
    await router.drainPending();
    expect(spawned).toHaveLength(0);
    const marked = messenger.calls.find((c) => c.method === "markUndelivered");
    expect(String(marked?.args[2])).toContain("Dive in to the session");
  });
});

describe("DeliveryRouter: the take-over question (GH-717)", () => {
  const held = (busy = true): RunningAgent => ({
    sessionId: S1,
    pid: 4242,
    shortId: "11111111",
    name: null,
    cwd: null,
    kind: "interactive",
    busy,
  });
  const marked = (messenger: { calls: { method: string; args: unknown[] }[] }) =>
    messenger.calls
      .filter((c) => c.method === "markUndelivered")
      .map((c) => {
        const at = c.args[0];
        return [typeof at === "object" && at !== null && "id" in at ? at.id : null, c.args[2]];
      });

  /** Two messages to a session a terminal holds, and the question they got. */
  const asked = async (o: Parameters<typeof setup>[0] = {}) => {
    let listed: RunningAgent[] = [held()];
    const signals: [number, string][] = [];
    const world = setup({
      listed: () => listed,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        listed = [];
      },
      ...o,
    });
    const first = world.messenger.say(THREAD, OWNER, "update the docs");
    const second = world.messenger.say(THREAD, OWNER, "and the changelog");
    expect(await world.router.route(first)).toBe("queued");
    expect(await world.router.route(second)).toBe("queued");
    const at = world.prompts.get(S1);
    if (at === null) throw new Error("no question was asked");
    return { ...world, first, second, at, signals };
  };

  it("posts one question for two messages to a session a terminal holds, and keeps both with their text", async () => {
    const { messenger, inbox, spawned, first, second, at, threads } = await asked();
    const questions = messenger.calls.filter((c) => c.method === "askTakeOver");
    expect(questions.map((c) => c.args)).toEqual([[THREAD, { sessionId: S1, where: "terminal" }]]);
    expect(at).toEqual(messenger.takeOvers[0]?.at);
    expect(inbox.takeoverFor(S1).map((m) => [m.message_id, m.text])).toEqual([
      [first.at.id, "update the docs"],
      [second.at.id, "and the changelog"],
    ]);
    expect(spawned).toHaveLength(0);
    expect(marked(messenger)).toEqual([]);
    expect(threads.isDelivered(S1, "update the docs", Date.now())).toBe(false);
    const lines = messenger.calls.filter((c) => c.method === "setStatus").map((c) => c.args[1]);
    expect(lines.at(-1)).toMatchObject({ status: "awaiting_takeover" });
  });

  it("asks with where: background for a session running in the background", async () => {
    const { messenger } = await asked({
      listed: () => [{ ...held(), pid: null, kind: "background" }],
    });
    expect(messenger.takeOvers.map((t) => t.where)).toEqual(["background"]);
  });

  it("on Stop it and send stops the terminal, then delivers both messages in order", async () => {
    const { router, messenger, inbox, spawned, at, signals, prompts, threads } = await asked();
    await router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm: true });
    expect(signals).toEqual([[4242, "SIGTERM"]]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.written).toEqual(["update the docs", "and the changelog"]);
    expect(messenger.takeOvers[0]?.outcome).toBe("taken_over");
    expect(prompts.get(S1)).toBeNull();
    expect(inbox.takeoverFor(S1)).toEqual([]);
    expect(threads.isDelivered(S1, "and the changelog", Date.now())).toBe(true);
    expect(marked(messenger)).toEqual([]);
  });

  it("on Cancel marks both undelivered and stops nothing", async () => {
    const { router, messenger, inbox, spawned, at, signals, prompts, first, second } =
      await asked();
    await router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm: false });
    const reason = "You cancelled the take-over, so the session keeps running where it is.";
    expect(marked(messenger)).toEqual([
      [first.at.id, reason],
      [second.at.id, reason],
    ]);
    expect(signals).toEqual([]);
    expect(spawned).toHaveLength(0);
    expect(messenger.takeOvers[0]?.outcome).toBe("cancelled");
    expect(prompts.get(S1)).toBeNull();
    expect(inbox.queuedFor(S1)).toEqual([]);
  });

  it("answers a click from someone who isn't an owner only to them, and changes nothing", async () => {
    const { router, messenger, inbox, at, signals, prompts } = await asked();
    await router.takeOverAnswered({ person: { id: "U0OTHER" }, sessionId: S1, at, confirm: true });
    const told = messenger.calls.filter((c) => c.method === "tellOnly");
    expect(told.map((c) => c.args)).toEqual([
      [{ id: "U0OTHER" }, { id: THREAD.channel }, "Only owners can take over sessions."],
    ]);
    expect(signals).toEqual([]);
    expect(prompts.get(S1)).toEqual(at);
    expect(inbox.takeoverFor(S1)).toHaveLength(2);
    expect(messenger.takeOvers[0]?.outcome).toBeNull();
  });

  it("marks every waiting message undelivered with the reason when the take-over fails", async () => {
    const { router, messenger, at, first, second, spawned } = await asked({
      listed: () => [{ ...held(), pid: null, kind: "background" }],
      stopAgent: () => Promise.reject(new Error("no such session")),
    });
    await router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm: true });
    const reasons = marked(messenger);
    expect(reasons.map((r) => r[0])).toEqual([first.at.id, second.at.id]);
    for (const [, reason] of reasons)
      expect(String(reason)).toMatch(/^The session couldn't be taken over: /);
    expect(messenger.takeOvers[0]?.outcome).toBe("failed");
    expect(spawned).toHaveLength(0);
  });

  it("at start marks an earlier run's open question's messages undelivered once, and a click on it afterwards stops nothing", async () => {
    const { router, messenger, inbox, at, signals, prompts, first, second } = await asked();
    await router.abandonTakeovers();
    await router.abandonTakeovers();
    const reason =
      "The command center restarted before the take-over was confirmed. Send it again.";
    expect(marked(messenger)).toEqual([
      [first.at.id, reason],
      [second.at.id, reason],
    ]);
    expect(messenger.takeOvers[0]?.outcome).toBe("expired");
    expect(prompts.get(S1)).toBeNull();
    expect(inbox.queuedFor(S1)).toEqual([]);
    await router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm: true });
    expect(signals).toEqual([]);
    expect(marked(messenger)).toHaveLength(2);
    expect(messenger.calls.findLast((c) => c.method === "updateTakeOver")?.args).toEqual([
      at,
      "expired",
    ]);
  });
});

describe("DeliveryRouter: a session another process runs idle (GH-59)", () => {
  const idle: RunningAgent = {
    sessionId: S1,
    pid: 4242,
    shortId: "11111111",
    name: null,
    cwd: null,
    kind: "interactive",
    busy: false,
  };

  it("takes it over without asking and delivers the message as typed input (CC-39)", async () => {
    let listed = [idle];
    const signals: [number, string][] = [];
    const { router, messenger, spawned, prompts, inbox } = setup({
      listed: () => listed,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        listed = [];
      },
    });
    expect(await router.route(messenger.say(THREAD, OWNER, "signed in"))).toBe("delivered");
    expect(signals).toEqual([[4242, "SIGTERM"]]);
    expect(messenger.calls.filter((c) => c.method === "askTakeOver")).toEqual([]);
    expect(prompts.get(S1)).toBeNull();
    expect(spawned[0]?.written).toEqual(["signed in"]);
    expect(inbox.takeoverFor(S1)).toEqual([]);
    expect(statuses(messenger)).toContain("taking_over");
    expect(statuses(messenger)).not.toContain("queued");
  });

  it("marks the message undelivered with the reason when stopping the other process fails, asking nothing", async () => {
    const { router, messenger, spawned, inbox } = setup({
      listed: () => [{ ...idle, pid: null, kind: "background", shortId: "bg123456" }],
      stopAgent: () => Promise.reject(new Error("no such session")),
    });
    const m = messenger.say(THREAD, OWNER, "signed in");
    expect(await router.route(m)).toBe("undelivered");
    const marked = messenger.calls.find((c) => c.method === "markUndelivered");
    expect(marked?.args[0]).toEqual(m.at);
    expect(String(marked?.args[2])).toMatch(/^The session couldn't be taken over: /);
    expect(messenger.calls.filter((c) => c.method === "askTakeOver")).toEqual([]);
    expect(spawned).toHaveLength(0);
    expect(inbox.queuedFor(S1)).toEqual([]);
  });
});

describe("DeliveryRouter: the take-over question for the owner's words outside a dive (CC-30)", () => {
  const DM = { channel: "D0OWNER", root: "1700000000.000100" };
  for (const confirm of [true, false])
    it(`posts the question where the words were written, and says how it ended (${confirm ? "Stop it and send" : "Cancel"})`, async () => {
      let listed: RunningAgent[] = [
        {
          sessionId: S1,
          pid: 4242,
          shortId: "11111111",
          name: null,
          cwd: null,
          kind: "interactive",
          busy: true,
        },
      ];
      const told: [string, string][] = [];
      const { router, messenger, prompts } = setup({
        listed: () => listed,
        signal: () => {
          listed = [];
        },
        answered: (sessionId, outcome) => {
          told.push([sessionId, outcome]);
          return Promise.resolve();
        },
      });
      await router.askTakeOver(S1, DM, "terminal");
      expect(messenger.takeOvers.map((t) => t.where)).toEqual(["terminal"]);
      expect(statuses(messenger).at(-1)).toBe("awaiting_takeover");
      const at = prompts.get(S1);
      if (at === null) throw new Error("no question was asked");
      await router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm });
      expect(told).toEqual([[S1, confirm ? "taken_over" : "cancelled"]]);
      expect(statuses(messenger).at(-1)).not.toBe("awaiting_takeover");
    });
});

describe("DeliveryRouter: why a message waits (CC-40)", () => {
  const lastStatus = (messenger: Calls) => statuses(messenger).at(-1);

  it("says every session slot is busy only when every place under the cap is mid-turn", async () => {
    const { router, messenger, runner } = setup({ maxRunning: 1 });
    await runner.send("22222222-2222-4222-8222-222222222222", "busy", "chat");
    expect(await router.route(messenger.say(THREAD, OWNER, "next"))).toBe("queued");
    expect(lastStatus(messenger)).toBe("queued");
  });

  it("says the session restarts with its new settings when the message waits for that", async () => {
    const { router, messenger, runner } = setup();
    await router.route(messenger.say(THREAD, OWNER, "work"));
    runner.setSettings(S1, { effort: "high" });
    expect(await router.route(messenger.say(THREAD, OWNER, "more"))).toBe("queued");
    expect(lastStatus(messenger)).toBe("restarting");
  });
});

describe("DeliveryRouter: a message re-sent after a take-over (GH-717)", () => {
  it("keeps its waiting row, no longer marked as waiting on the question, so a restart before its turn still answers it", async () => {
    let listed: RunningAgent[] = [
      {
        sessionId: S1,
        pid: 4242,
        shortId: "11111111",
        name: null,
        cwd: null,
        kind: "interactive",
        busy: true,
      },
    ];
    const atSend: { id: string; takeover: boolean | undefined }[][] = [];
    let inboxRef: Inbox | undefined;
    const world = setup({
      listed: () => listed,
      signal: () => {
        listed = [];
      },
      onSend: () =>
        atSend.push(
          (inboxRef?.queuedFor(S1) ?? []).map((m) => ({ id: m.message_id, takeover: m.takeover })),
        ),
    });
    inboxRef = world.inbox;
    const m = world.messenger.say(THREAD, OWNER, "go on");
    await world.router.route(m);
    const at = world.prompts.get(S1);
    if (at === null) throw new Error("no question was asked");
    await world.router.takeOverAnswered({ person: OWNER, sessionId: S1, at, confirm: true });
    // The re-send found the row still there, with takeover 0.
    expect(atSend.at(-1)).toEqual([{ id: m.at.id, takeover: false }]);
  });
});
