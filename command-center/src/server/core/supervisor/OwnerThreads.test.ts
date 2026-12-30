import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, WorkCard } from "@pixie/command-center-relay";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { describe, expect, it } from "vitest";
import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import type { SendOutcome } from "../runner/SessionRunner.ts";
import type { Route, RouteInput, WriterInput, WriterOutput } from "./ai.ts";
import { pieces, type SupervisorEvent } from "./events.ts";
import {
  ABANDON_WORDS,
  FROM_BUILD,
  OwnerThreads,
  RESUME_WORDS,
  SUPERVISOR_ASKS,
} from "./OwnerThreads.ts";
import { Reports } from "./Reports.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";
import type { Blocker, SessionFacts, Snapshot, WorkFacts } from "./Snapshot.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = new Date(2026, 10, 22, 14, 5).getTime();
/** A Slack ts for a time in milliseconds. */
const tsAt = (ms: number) => `${Math.floor(ms / 1000)}.000100`;

const session = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  id: "s1",
  projectDir: "/work/app",
  projectName: "app",
  folder: "/work/app",
  title: "Supervisor build",
  status: "working",
  process: "command_center",
  processStartedAt: T0 - 5 * HOUR,
  processSeenAt: T0,
  lastEntryAt: T0,
  lastMessage: null,
  usageResetsAt: null,
  firstRunAt: T0 - 5 * HOUR,
  workId: "w1",
  ...over,
});

const work = (over: Partial<WorkFacts> = {}): WorkFacts => ({
  id: "w1",
  projectDir: "/work/app",
  ticket: "GH-717",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  updatedAt: T0 - HOUR,
  sessions: ["s1"],
  ticketView: null,
  ticketReadAt: null,
  ticketReadFor: null,
  pullRequests: [],
  trackerError: null,
  readyPrs: [],
  prsRead: true,
  ...over,
  reached: over.reached ?? over.stage ?? "building",
});

const snap = (sessions: SessionFacts[], works: WorkFacts[]): Snapshot => ({
  at: T0,
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  work: Object.fromEntries(works.map((w) => [w.id, w])),
  obErrors: {},
});

type Options = {
  write?: (input: WriterInput) => WriterOutput | null;
  /** What the runner's typed send answers. */
  send?: (sessionId: string, text: string) => SendOutcome | Promise<SendOutcome>;
  /** What another program's process for the session is doing, for the take-over step. */
  other?: "idle" | "mid_turn";
  inTurn?: boolean;
  snapshot?: Snapshot;
  entries?: Record<string, MirrorEntry[]>;
  off?: boolean;
  /** supervisor.yaml's `enabled`, read at every message. */
  enabled?: { on: boolean };
  /** What Abandon's `ob work abandon` does; it records the call either way. */
  abandon?: () => Promise<void>;
  /** What the runner's take-over, and the shared take-over step's stop, does; it records the call either way. */
  takeOver?: () => Promise<void>;
  /** What a reply typed under a session's open request does to it (GH-1017). */
  typed?: "answered" | "denied" | "none";
  /** Whether the supervisor agent fails to take a message. */
  agentFails?: (text: string) => boolean;
  /** What a message between Claude Code sessions answers: null once sent, else why not. */
  peers?: string | null;
  /** The router's label for each message, null when it fails; the supervisor unless a test says. */
  route?: (input: RouteInput) => Route | null;
};

const setup = (o: Options = {}) => {
  const now = { t: T0 };
  const messenger = new FakeMessenger();
  const db = SupervisorDb.open(
    join(mkdtempSync(join(tmpdir(), "cc-owner-threads-")), "supervisor.db"),
  );
  const snapshot =
    o.snapshot ??
    snap(
      [session(), session({ id: "s2", title: "Login test", workId: null, status: "idle" })],
      [work(), work({ id: "w9", ticket: "GH-600", stage: "delivered", sessions: [] })],
    );
  db.saveSnapshot(snapshot, () => T0);
  const logged: string[] = [];
  const toAgent: { sessionId: string; text: string; first: boolean }[] = [];
  const sent: { sessionId: string; text: string; origin: string }[] = [];
  /** The owner's words recorded for each session's dive. */
  const deliveries: { sessionId: string; text: string }[] = [];
  const abandoned: { dir: string; workId: string }[] = [];
  const tookOver: string[] = [];
  const typed: { sessionId: string; text: string }[] = [];
  const started: { dir: string; firstMessage: string }[] = [];
  const toPeer: { sessionId: string; text: string }[] = [];
  const asked: { sessionId: string; root: string; where: string }[] = [];
  const stopped: string[] = [];
  const routed: RouteInput[] = [];
  /** Each redraw after an answer changed: the build, then each of its blockers' answer state. */
  const answered: string[][] = [];
  let agents = 0;
  const owner = new OwnerThreads({
    projects: () => [
      { name: "pixie-swe", dir: "/work/pixie-swe" },
      { name: "ouroboros", dir: "/work/ouroboros" },
    ],
    startSession: (s) => {
      started.push(s);
      return Promise.resolve({ sessionId: "new-session" });
    },
    recordDelivery: (sessionId, text) => deliveries.push({ sessionId, text }),
    route: (input) => {
      routed.push(input);
      return Promise.resolve(
        o.route === undefined ? { to: "supervisor", work: null, blocker: null } : o.route(input),
      );
    },
    requests: {
      open: () => o.typed !== undefined && o.typed !== "none",
      typed: (sessionId, text) => {
        typed.push({ sessionId, text });
        return Promise.resolve(o.typed ?? "none");
      },
    },
    owners: ["U0OWNER"],
    abandon: async (dir, workId) => {
      abandoned.push({ dir, workId });
      await o.abandon?.();
    },
    messenger,
    db,
    machine: "yol-desktop",
    log: (msg) => logged.push(msg),
    now: () => now.t,
    settings: () => ({ ...DEFAULT_SETTINGS, enabled: o.enabled?.on ?? true }),
    ...(o.off === true
      ? {}
      : {
          agent: {
            name: "command-center:supervisor",
            newSessionId: () => `agent-${++agents}`,
            stop: (sessionId: string) => stopped.push(sessionId),
            send: (sessionId: string, text: string, first: boolean) => {
              if (o.agentFails?.(text) === true) return Promise.reject(new Error("claude exited"));
              toAgent.push({ sessionId, text, first });
              return Promise.resolve();
            },
          },
        }),
    runner: {
      send: async (sessionId, text, origin) => {
        sent.push({ sessionId, text, origin });
        return o.send ? o.send(sessionId, text) : "sent";
      },
      inTurn: () => o.inTurn ?? false,
      takeOver: async (sessionId) => {
        tookOver.push(sessionId);
        await o.takeOver?.();
      },
      takeOverIdle: async (sessionId) => {
        if (o.other === "mid_turn")
          return { mid_turn: { where: "terminal", pid: 688642, shortId: "s1" } };
        if (o.other !== "idle") return "free";
        tookOver.push(sessionId);
        await o.takeOver?.();
        return "taken_over";
      },
      state: () => ({ phase: "idle", origin: "chat", since: T0, startedAt: T0 }),
      resumeIdle: (_sessionId, opened) => {
        opened();
        return "resumed";
      },
      waitsFor: () => "slot",
    },
    peers: (sessionId, text) => {
      toPeer.push({ sessionId, text });
      return Promise.resolve(o.peers ?? null);
    },
    delivered: () => {},
    askTakeOver: (sessionId, thread, where) => {
      asked.push({ sessionId, root: thread.root ?? "", where });
      return Promise.resolve();
    },
    entries: (sessionId) => o.entries?.[sessionId] ?? [],
    answerChanged: (key) => {
      const blockers = pieces(db.loadSnapshot() ?? snapshot).get(key)?.work?.blockers ?? [];
      answered.push([key, ...blockers.map((b) => db.answerOf(key, b.opened_at)?.state ?? "open")]);
      return Promise.resolve();
    },
  });
  return {
    messenger,
    db,
    owner,
    now,
    logged,
    toAgent,
    sent,
    deliveries,
    routed,
    abandoned,
    tookOver,
    typed,
    started,
    toPeer,
    asked,
    stopped,
    answered,
  };
};

type World = ReturnType<typeof setup>;

/** A click as the messenger passes it on; it answers what the click settled with, each time it was settled. */
const click = async (
  w: World,
  e: Omit<Parameters<OwnerThreads["button"]>[0], "settle">,
): Promise<(string | null)[]> => {
  const settled: (string | null)[] = [];
  await w.owner.button({ ...e, settle: (done) => Promise.resolve(void settled.push(done)) });
  return settled;
};

const replies = (messenger: FakeMessenger) =>
  messenger.posts.map((p) => [p.thread.root, p.message.kind === "markdown" ? p.message.text : ""]);

const REPORT = "*GH-717 · Supervisor* needs you. Answer in this thread.";

/** An action about GH-717 the supervisor sent; its ts is the thread's root. */
const reportThread = async (w: World, text = REPORT) => {
  const dm = (await w.messenger.ownerDm()).id;
  const root = tsAt(T0 - HOUR);
  w.db.addSent({
    workKey: "work:w1",
    kind: "action",
    channel: dm,
    ts: root,
    threadTs: root,
    sentAt: T0 - HOUR,
    text,
  });
  return root;
};

const ownerSays = (w: World, text: string, root?: string): IncomingMessage =>
  w.messenger.directMessage(text, root, { play: false, sentAt: T0 });

/** The owner's words the agent got, without what the supervisor put before them. */
const ownerWords = (w: World) => w.toAgent.map((a) => a.text.split("The owner wrote:\n\n")[1]);

/** The owner's words typed for GH-717 in an action's dialog on its status message `root`. */
const passOn = (w: World, words: string, root = tsAt(T0), openedAt?: string) =>
  w.owner.typed({
    person: { id: "U0OWNER" },
    at: { channel: "D0OWNER", id: root },
    workKey: "work:w1",
    ...(openedAt === undefined ? {} : { openedAt }),
    text: words,
  });

describe("OwnerThreads: each thread's supervisor agent (GH-1099)", () => {
  it("starts a thread's agent with the owner's message, and gives the next reply in the thread to the same agent", async () => {
    const w = setup();
    const m = ownerSays(w, "how is it going?");
    await w.owner.message(m);
    await w.owner.message(ownerSays(w, "and GH-717?", m.at.id));
    await w.owner.message(ownerSays(w, "something else"));
    expect(w.toAgent).toEqual([
      { sessionId: "agent-1", text: "The owner wrote:\n\nhow is it going?", first: true },
      { sessionId: "agent-1", text: "The owner wrote:\n\nand GH-717?", first: false },
      { sessionId: "agent-2", text: "The owner wrote:\n\nsomething else", first: true },
    ]);
    expect(w.db.agentSessionOf(m.at.id)).toBe("agent-1");
    expect(w.messenger.threadStatuses[0]).toMatchObject({
      thread: { root: m.at.id },
      status: "is thinking…",
    });
  });

  it("tells a new thread's agent which work the supervisor's message above the thread is about", async () => {
    const w = setup();
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "why does it lean that way?", root));
    expect(w.toAgent[0]?.text).toBe(
      `This thread is under the supervisor's message about GH-717 (work key work:w1). That message reads:\n\n${REPORT}\n\nThe owner wrote:\n\nwhy does it lean that way?`,
    );
  });

  it("gives a new thread's agent the morning summary it is under, so the owner can point at a line of it (teeth)", async () => {
    const w = setup();
    const dm = (await w.messenger.ownerDm()).id;
    const root = tsAt(T0 - HOUR);
    const summary =
      "*Blockers*\n• GH-717 needs a database picked\n*In progress*\n• GH-600 billing totals";
    w.db.addSent({
      workKey: "machine",
      kind: "summary",
      channel: dm,
      ts: root,
      sentAt: T0 - HOUR,
      text: summary,
    });
    await w.owner.message(ownerSays(w, "tell the second one to use staging", root));
    expect(w.toAgent[0]?.text).toBe(
      `This thread is under the supervisor's message about all the work. That message reads:\n\n${summary}\n\nThe owner wrote:\n\ntell the second one to use staging`,
    );
  });

  it("gives a new thread under a build's status message only the build, not the card's data", async () => {
    const w = setup();
    const dm = (await w.messenger.ownerDm()).id;
    const root = tsAt(T0 - HOUR);
    w.db.addSent({
      workKey: "work:w1",
      kind: "root",
      channel: dm,
      ts: root,
      threadTs: root,
      sentAt: T0 - HOUR,
      text: '{"workKey":"work:w1"}',
    });
    await w.owner.message(ownerSays(w, "how far along is it?", root));
    expect(w.toAgent[0]?.text).toBe(
      `This thread is under the supervisor's message about GH-717 (work key work:w1).\n\nThe owner wrote:\n\nhow far along is it?`,
    );
  });

  it("hands a message to the agent only once", async () => {
    const w = setup();
    const m = ownerSays(w, "what needs me?");
    await w.owner.message(m);
    await w.owner.message(m);
    expect(w.toAgent).toHaveLength(1);
  });

  it("says it couldn't answer, and clears the status line, when the agent can't take the message", async () => {
    const w = setup({ agentFails: () => true });
    const m = ownerSays(w, "what needs me?");
    await w.owner.message(m);
    expect(replies(w.messenger)).toEqual([[m.at.id, expect.stringContaining("couldn't answer")]]);
    expect(w.messenger.threadStatuses.at(-1)?.status).toBe("");
  });

  it("clears the status line once the agent replies", async () => {
    const w = setup();
    const m = ownerSays(w, "hi");
    await w.owner.message(m);
    expect(await w.owner.reply("Hello.", m.at.id)).toBe(true);
    expect(replies(w.messenger)).toEqual([[m.at.id, "Hello."]]);
    expect(w.messenger.threadStatuses.at(-1)?.status).toBe("");
  });

  it("gives the agent the owner's pick of its question, and settles the click with the pick", async () => {
    const w = setup();
    const m = ownerSays(w, "start a session to fix the flaky test");
    await w.owner.message(m);
    expect(await w.owner.ask("Which project?", ["pixie-swe", "ouroboros"], m.at.id)).toBe(true);
    const asked = w.messenger.posts.at(-1);
    expect(asked?.message.kind === "markdown" ? asked.message.buttons : []).toEqual([
      { action: "agent_choice", label: "pixie-swe", value: "pixie-swe" },
      { action: "agent_choice", label: "ouroboros", value: "ouroboros" },
    ]);
    const at = asked?.at ?? { channel: "", id: "" };
    expect(
      await click(w, { person: { id: "U0OTHER" }, action: "agent_choice", value: "ouroboros", at }),
    ).toEqual([null]);
    expect(
      await click(w, { person: { id: "U0OWNER" }, action: "agent_choice", value: "ouroboros", at }),
    ).toEqual(["_You picked ouroboros._"]);
    expect(w.toAgent.at(-1)).toEqual({
      sessionId: "agent-1",
      text: "The owner picked: ouroboros.",
      first: false,
    });
    expect(w.toAgent).toHaveLength(2);
  });

  it("reads enabled at every message, so turning the supervisor off or on applies without a restart", async () => {
    const enabled = { on: false };
    const w = setup({ enabled });
    await w.owner.message(ownerSays(w, "what needs me?"));
    expect(w.toAgent).toEqual([]);
    expect(replies(w.messenger)[0]?.[1]).toMatch(/\boff\b/);
    expect(replies(w.messenger)[0]?.[1]).toContain("enabled: true");
    enabled.on = true;
    await w.owner.message(ownerSays(w, "thanks!"));
    expect(ownerWords(w)).toEqual(["thanks!"]);
  });

  it("says the supervisor is off when this machine turned it off", async () => {
    const w = setup({ off: true });
    await w.owner.message(ownerSays(w, "what needs me?"));
    expect(replies(w.messenger)[0]?.[1]).toMatch(/\boff\b/);
    expect(replies(w.messenger)[0]?.[1]).toContain("yol-desktop");
  });
});

describe("OwnerThreads: the reply floor at a supervisor agent's turn end", () => {
  /** The owner's message in a new thread, and the turn it starts in that thread's agent. */
  const turn = async (w: World) => {
    const m = ownerSays(w, "what's GH-717 waiting on?");
    await w.owner.message(m);
    w.owner.agentTurnStarted("agent-1");
    return m.at.id;
  };

  it("posts the turn's final text when the agent posted nothing in its thread, and clears the status (teeth)", async () => {
    const w = setup();
    const root = await turn(w);
    await w.owner.agentTurnEnded("agent-1", "It's waiting on your pick of a database.");
    expect(replies(w.messenger)).toEqual([[root, "It's waiting on your pick of a database."]]);
    expect(w.messenger.threadStatuses.at(-1)).toMatchObject({ thread: { root }, status: "" });
  });

  it("posts nothing extra when the agent replied during the turn (teeth)", async () => {
    const w = setup();
    const root = await turn(w);
    await w.owner.reply("It's waiting on your pick of a database.", root);
    await w.owner.agentTurnEnded("agent-1", "It's waiting on your pick of a database.");
    expect(replies(w.messenger)).toEqual([[root, "It's waiting on your pick of a database."]]);
  });

  it("counts the dashboard button and a status card as the agent's answer", async () => {
    const w = setup();
    const root = await turn(w);
    await w.owner.postDashboard(root);
    await w.owner.agentTurnEnded("agent-1", "Here's the overview.");
    w.owner.agentTurnStarted("agent-1");
    const card: WorkCard = {
      workKey: "work:w1",
      state: "in_progress",
      name: "GH-717",
      title: null,
      link: null,
      stage: "Building",
      progress: { done: 4, total: 9 },
      actions: [],
      pullRequests: [],
      latest: null,
      dive: null,
    };
    await w.owner.postCard(root, card);
    await w.owner.agentTurnEnded("agent-1", "That's GH-717's card.");
    expect(w.messenger.posts.map((p) => p.message.kind)).toEqual(["dashboard", "workCard"]);
  });

  it("judges each turn by its own posts: a reply in the turn before doesn't count", async () => {
    const w = setup();
    const root = await turn(w);
    await w.owner.reply("Looking.", root);
    await w.owner.agentTurnEnded("agent-1", "Looking.");
    w.owner.agentTurnStarted("agent-1");
    await w.owner.agentTurnEnded("agent-1", "Still waiting on the database pick.");
    expect(replies(w.messenger)).toEqual([
      [root, "Looking."],
      [root, "Still waiting on the database pick."],
    ]);
  });

  it("posts nothing for an empty final text, and still clears the status", async () => {
    const w = setup();
    const root = await turn(w);
    await w.owner.agentTurnEnded("agent-1", "  ");
    expect(w.messenger.posts).toEqual([]);
    expect(w.messenger.threadStatuses.at(-1)).toMatchObject({ thread: { root }, status: "" });
  });

  it("does nothing at the turn end of a session that is no thread's agent", async () => {
    const w = setup();
    w.owner.agentTurnStarted("s1");
    await w.owner.agentTurnEnded("s1", "Tests pass.");
    expect(w.messenger.posts).toEqual([]);
    expect(w.messenger.threadStatuses).toEqual([]);
  });
});

describe("OwnerThreads: a supervisor agent whose definition didn't load", () => {
  it("stops the process, logs it and tells the owner in the thread, when Claude Code didn't load the agent (teeth)", async () => {
    const w = setup();
    const m = ownerSays(w, "how's it going?");
    await w.owner.message(m);
    await w.owner.agentStarted("agent-1", ["general-purpose", "Explore"]);
    expect(w.stopped).toEqual(["agent-1"]);
    expect(w.logged).toEqual([expect.stringContaining("command-center:supervisor")]);
    expect(replies(w.messenger)).toEqual([
      [m.at.id, expect.stringContaining("command-center:supervisor")],
    ]);
    expect(w.messenger.threadStatuses.at(-1)?.status).toBe("");
  });

  it("lets an agent that loaded run, and leaves other sessions alone", async () => {
    const w = setup();
    await w.owner.message(ownerSays(w, "how's it going?"));
    await w.owner.agentStarted("agent-1", ["general-purpose", "command-center:supervisor"]);
    await w.owner.agentStarted("s1", ["general-purpose"]);
    expect(w.stopped).toEqual([]);
    expect(w.messenger.posts).toEqual([]);
  });
});

describe("OwnerThreads: the session's answer to the owner's words", () => {
  it("quotes the session's Markdown answer in the owner's thread", async () => {
    const w = setup();
    const root = await reportThread(w);
    await passOn(w, "Use the staging database instead.", root);
    const check = w.db.checksOf("s1").find((c) => c.reason === "owner_decision");
    expect(check?.thread).toBe(root);
    w.db.answer(
      check?.id ?? 0,
      "Use **SQLite**, see [notes](https://x.test/n) & <done>",
      T0 + MINUTE,
    );
    await w.owner.handle([], [{ kind: "answered", checkId: check?.id ?? 0 }]);
    expect(replies(w.messenger).at(-1)).toEqual([
      root,
      "The session working on GH-717 answered:\n> Use **SQLite**, see [notes](https://x.test/n) & <done>",
    ]);
  });

  it("says in the thread that the session hasn't answered, after answer_minutes", async () => {
    const w = setup();
    const root = await reportThread(w);
    await passOn(w, "why did it pick SQLite?", root);
    const check = w.db.checksOf("s1")[0];
    await w.owner.handle([{ kind: "no_answer", key: "work:w1", checkId: check?.id ?? 0 }], []);
    expect(replies(w.messenger).at(-1)?.[0]).toBe(root);
    expect(replies(w.messenger).at(-1)?.[1]).toMatch(/hasn't answered/);
    expect(replies(w.messenger).at(-1)?.[1]).toContain("30 minutes");
  });

  it("doesn't report an unanswered owner message as stuck work in the batch", async () => {
    const w = setup();
    await passOn(w, "why did it pick SQLite?");
    const check = w.db.checksOf("s1")[0];
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve({ text: "batch" }) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => T0,
    });
    const snapshot = w.db.loadSnapshot();
    if (snapshot === null) throw new Error("no snapshot");
    await reports.handle(
      [{ kind: "no_answer", key: "work:w1", checkId: check?.id ?? 0 }],
      snapshot,
    );
    expect(w.db.outbox("action")).toEqual([]);
  });
});

describe("OwnerThreads: replies under a session's open request (GH-1017)", () => {
  it("answers a session's open question with the owner's reply in the build's thread, before the agent sees it (teeth)", async () => {
    const w = setup({ typed: "answered" });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "The staging one.", root));
    expect(w.typed).toEqual([{ sessionId: "s1", text: "The staging one." }]);
    expect(w.toAgent).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(replies(w.messenger).at(-1)).toEqual([
      root,
      expect.stringContaining("answered the session's question"),
    ]);
  });

  it("denies an open permission, then passes the owner's words on to the session", async () => {
    const w = setup({ typed: "denied" });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "Don't delete it; move it aside.", root));
    expect(w.toAgent).toEqual([]);
    expect(w.sent[0]?.text).toContain("Don't delete it; move it aside.");
  });
});

describe("OwnerThreads: a check mark on the owner's reply once the session has it (GH-1017, SV-R39)", () => {
  const marked = (w: World) =>
    w.messenger.calls.filter((c) => c.method === "markReceived").map((c) => c.args[0]);

  it("marks a reply that answered the session's question, and one passed on to the session (teeth)", async () => {
    for (const typed of ["answered", "denied"] as const) {
      const w = setup({ typed });
      const root = await reportThread(w);
      const reply = ownerSays(w, "The staging one.", root);
      await w.owner.message(reply);
      expect(marked(w)).toEqual([reply.at]);
    }
  });

  it("marks no reply the session didn't get", async () => {
    const failed = setup({
      typed: "denied",
      send: () => Promise.reject({ kind: "folder_missing", detail: "gone" }),
    });
    await failed.owner.message(ownerSays(failed, "go with B", await reportThread(failed)));
    const toAgent = setup();
    await toAgent.owner.message(ownerSays(toAgent, "how is it going?"));
    expect([...marked(failed), ...marked(toAgent)]).toEqual([]);
  });
});

describe("OwnerThreads: the owner's words reach the session unchanged (owner-replies design)", () => {
  it("sends exactly the owner's words as typed input, records them for the dive, and says they were delivered (teeth)", async () => {
    const w = setup();
    const root = await reportThread(w);
    await passOn(w, "Only under needs you.", root);
    expect(w.sent).toEqual([{ sessionId: "s1", text: "Only under needs you.", origin: "chat" }]);
    expect(w.deliveries).toEqual([{ sessionId: "s1", text: "Only under needs you." }]);
    expect(replies(w.messenger)).toEqual([[root, expect.stringMatching(/delivered/i)]]);
  });

  it("says they wait for the session's turn to end when it is mid-turn", async () => {
    const w = setup({ inTurn: true });
    await passOn(w, "go with B");
    expect(replies(w.messenger)[0]?.[1]).toMatch(/turn ends/);
  });

  it("says they are queued when the runner queues them, and gives the reason when it fails", async () => {
    const queued = setup({ send: () => "queued" });
    await passOn(queued, "go with B");
    expect(replies(queued.messenger)[0]?.[1]).toMatch(/queued/i);
    const failed = setup({
      send: () =>
        Promise.reject({ kind: "folder_missing", detail: "the folder of session s1 is gone" }),
    });
    await passOn(failed, "go with B");
    expect(failed.deliveries).toEqual([]);
    expect(replies(failed.messenger)[0]?.[1]).toMatch(/couldn't/i);
    expect(replies(failed.messenger)[0]?.[1]).toContain("the folder of session s1 is gone");
  });

  const terminal = { held_elsewhere: { where: "terminal", pid: 688642, shortId: "s1" } } as const;
  const decisionCheck = (w: World) =>
    w.db.checksOf("s1").find((c) => c.reason === "owner_decision");

  it("takes over a session only a work record lists that an idle terminal holds, and types the words in, never between sessions (CC-39, CC-41)", async () => {
    let held = true;
    const w = setup({
      snapshot: snap([session({ origin: "work_record", process: "elsewhere" })], [work()]),
      send: () => {
        if (!held) return "sent";
        held = false;
        return terminal;
      },
      other: "idle",
    });
    const root = await reportThread(w);
    await passOn(w, "Merge", root);
    expect(w.tookOver).toEqual(["s1"]);
    expect(w.toPeer).toEqual([]);
    expect(w.sent.map((m) => [m.text, m.origin])).toEqual([
      ["Merge", "chat"],
      ["Merge", "chat"],
    ]);
    expect(decisionCheck(w)?.thread).toBe(root);
    expect(replies(w.messenger)).toEqual([[root, "Delivered to the session working on GH-717."]]);
  });

  it("asks the take-over question for a session mid-turn in a terminal, and types the words in once it is stopped (CC-30, CC-41)", async () => {
    let held = true;
    const w = setup({
      snapshot: snap([session({ process: "elsewhere" })], [work()]),
      send: () => (held ? terminal : "sent"),
      other: "mid_turn",
    });
    const root = await reportThread(w);
    await passOn(w, "go with B", root);
    expect(w.tookOver).toEqual([]);
    expect(w.toPeer).toEqual([]);
    expect(decisionCheck(w)).toBeUndefined();
    expect(w.asked).toEqual([{ sessionId: "s1", root, where: "terminal" }]);
    expect(replies(w.messenger)).toEqual([
      [
        root,
        "The session working on GH-717 is mid-turn in a terminal. Stop it and send your words, or cancel, below.",
      ],
    ]);
    held = false;
    await w.owner.takeOverAnswered("s1", "taken_over");
    expect(w.sent.map((m) => [m.text, m.origin])).toEqual([
      ["go with B", "chat"],
      ["go with B", "chat"],
    ]);
    expect(w.toPeer).toEqual([]);
    expect(replies(w.messenger).at(-1)).toEqual([
      root,
      "Delivered to the session working on GH-717.",
    ]);
  });

  it("says the words didn't go when the owner cancels the take-over question (CC-30)", async () => {
    const w = setup({
      snapshot: snap([session({ process: "elsewhere" })], [work()]),
      send: () => terminal,
      other: "mid_turn",
    });
    const root = await reportThread(w);
    await passOn(w, "go with B", root);
    await w.owner.takeOverAnswered("s1", "cancelled");
    await w.owner.takeOverAnswered("s1", "cancelled");
    expect(w.sent).toHaveLength(1);
    expect(replies(w.messenger).slice(1)).toEqual([
      [
        root,
        "You cancelled the take-over, so the session keeps running where it is and didn't get your words.",
      ],
    ]);
  });

  it("says plainly why, and keeps no check, when the take-over fails", async () => {
    const w = setup({
      snapshot: snap([session({ process: "elsewhere" })], [work()]),
      send: () => terminal,
      other: "idle",
      takeOver: () =>
        Promise.reject(new Error("the session's terminal was still running after 15 seconds")),
    });
    await passOn(w, "go with B");
    expect(decisionCheck(w)).toBeUndefined();
    expect(replies(w.messenger)[0]?.[1]).toBe(
      "I couldn't pass it on to the session working on GH-717: the command center couldn't take it over from its terminal: the session's terminal was still running after 15 seconds.",
    );
  });

  it("gives words for a session with an open question to the question, the way a dive's answer does", async () => {
    const w = setup({ typed: "answered" });
    const root = await reportThread(w);
    await passOn(w, "The staging one.", root);
    expect(w.typed).toEqual([{ sessionId: "s1", text: "The staging one." }]);
    expect(w.sent).toEqual([]);
    expect(replies(w.messenger).at(-1)).toEqual([
      root,
      expect.stringContaining("answered the session's question"),
    ]);
  });

  it("sends words to a session that needs approval but holds no request the owner can answer, as the dive would", async () => {
    const w = setup({ snapshot: snap([session({ status: "needs_approval" })], [work()]) });
    await passOn(w, "yes, allow it");
    expect(w.sent.map((m) => m.text)).toEqual(["yes, allow it"]);
  });
});

describe("OwnerThreads: the owner's answer to a blocker (owner-replies design)", () => {
  const first: Blocker = {
    needs: "Pick the database",
    question: { text: "Which database?", options: ["Staging", "A copy of production"] },
    opened_at: "2026-11-22T13:50:00.000Z",
    cleared_at: null,
  };
  const second: Blocker = {
    needs: "Approve the deploy window",
    opened_at: "2026-11-22T13:55:00.000Z",
    cleared_at: null,
  };

  it("sends words typed in a blocker's dialog alone with one blocker open, marking it answered, then delivered", async () => {
    const w = setup({ snapshot: snap([session()], [work({ blockers: [first] })]) });
    await passOn(w, "Use the staging database", tsAt(T0), first.opened_at);
    expect(w.sent.map((m) => m.text)).toEqual(["Use the staging database"]);
    expect(w.answered).toEqual([
      ["work:w1", "sent"],
      ["work:w1", "delivered"],
    ]);
    expect(w.db.answerOf("work:w1", first.opened_at)?.words).toBe("Use the staging database");
  });

  it("names the blocker in one line before the words when the build has several open", async () => {
    const w = setup({ snapshot: snap([session()], [work({ blockers: [first, second] })]) });
    await passOn(w, "Saturday night", tsAt(T0), second.opened_at);
    expect(w.sent.map((m) => m.text)).toEqual([
      'Re: your blocker "Approve the deploy window":\n\nSaturday night',
    ]);
    expect(w.answered.at(-1)).toEqual(["work:w1", "open", "delivered"]);
  });

  it("opens the blocker again everywhere when the words don't reach the session", async () => {
    const w = setup({
      snapshot: snap([session()], [work({ blockers: [first] })]),
      send: () => Promise.reject({ kind: "resume_failed", detail: "No conversation found" }),
    });
    await passOn(w, "Use the staging database", tsAt(T0), first.opened_at);
    expect(w.answered).toEqual([
      ["work:w1", "sent"],
      ["work:w1", "open"],
    ]);
    expect(w.db.answerOf("work:w1", first.opened_at)).toBeNull();
  });
});

describe("OwnerThreads: where the owner's message goes (owner-replies design, Routing)", () => {
  const toSession: Route = { to: "session", work: null, blocker: null };
  const first: Blocker = {
    needs: "Pick the database",
    question: { text: "Which database?", options: ["Staging", "A copy of production"] },
    opened_at: "2026-11-22T13:50:00.000Z",
    cleared_at: null,
  };
  const second: Blocker = {
    needs: "Approve the deploy window",
    opened_at: "2026-11-22T13:55:00.000Z",
    cleared_at: null,
  };

  it("gives a reply in a build's thread to its session as typed, never to the agent, when the router says so (teeth)", async () => {
    const w = setup({ route: () => toSession });
    const root = await reportThread(w);
    const reply = ownerSays(w, "go with staging", root);
    await w.owner.message(reply);
    expect(w.sent.map((m) => [m.text, m.origin])).toEqual([["go with staging", "chat"]]);
    expect(w.toAgent).toEqual([]);
    expect(w.routed[0]).toMatchObject({ place: "build_thread", message: "go with staging" });
    expect(w.routed[0]?.builds.map((b) => b.key)).toEqual(["work:w1"]);
  });

  it("keeps a build's thread the build's after the agent asked a question there", async () => {
    const w = setup({ route: () => toSession });
    const root = await reportThread(w);
    expect(await w.owner.ask("Which one?", ["A", "B"], root)).toBe(true);
    await w.owner.message(ownerSays(w, "go with staging", root));
    expect(w.routed[0]?.place).toBe("build_thread");
    expect(w.sent.map((m) => m.text)).toEqual(["go with staging"]);
  });

  it("gives a reply in a build's thread to its session when the router fails, or the supervisor is off", async () => {
    for (const w of [setup({ route: () => null }), setup({ enabled: { on: false } })]) {
      const root = await reportThread(w);
      await w.owner.message(ownerSays(w, "go with staging", root));
      expect(w.sent.map((m) => m.text)).toEqual(["go with staging"]);
      expect(w.toAgent).toEqual([]);
    }
  });

  it("gives a reply in a build's thread the router sends to the supervisor to the agent, after saying in the thread that the supervisor answers it", async () => {
    const w = setup();
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "what else is running on this machine?", root));
    expect(w.sent).toEqual([]);
    expect(replies(w.messenger).at(-1)).toEqual([root, FROM_BUILD]);
    expect(w.toAgent[0]?.text).toContain(
      "The owner wrote:\n\nwhat else is running on this machine?",
    );
    expect(w.toAgent[0]?.text).not.toContain(FROM_BUILD);
  });

  it("marks answered the blocker the router numbers for a thread reply, and none when it numbers none", async () => {
    const one = setup({
      snapshot: snap([session()], [work({ blockers: [first] })]),
      route: () => ({ ...toSession, blocker: 1 }),
    });
    await one.owner.message(ownerSays(one, "Staging", await reportThread(one)));
    expect(one.db.answerOf("work:w1", first.opened_at)?.words).toBe("Staging");
    const several = setup({
      snapshot: snap([session()], [work({ blockers: [first, second] })]),
      route: () => ({ ...toSession, blocker: 2 }),
    });
    await several.owner.message(ownerSays(several, "Saturday", await reportThread(several)));
    expect(several.db.answerOf("work:w1", second.opened_at)?.words).toBe("Saturday");
    expect(several.db.answerOf("work:w1", first.opened_at)).toBeNull();
    expect(several.sent[0]?.text).toBe('Re: your blocker "Approve the deploy window":\n\nSaturday');
    const unsure = setup({
      snapshot: snap([session()], [work({ blockers: [first, second] })]),
      route: () => toSession,
    });
    await unsure.owner.message(ownerSays(unsure, "hmm, wait", await reportThread(unsure)));
    expect(unsure.sent[0]?.text).toBe("hmm, wait");
    expect(unsure.answered).toEqual([]);
  });

  it("gives a direct message to the agent unless the router names a build in progress it answers", async () => {
    const w = setup({
      route: (i) => (i.message.includes("GH-717") ? { ...toSession, work: "work:w1" } : null),
    });
    await w.owner.message(ownerSays(w, "how is it going?"));
    expect(w.toAgent).toHaveLength(1);
    expect(w.routed[0]).toMatchObject({ place: "direct_message" });
    expect(w.routed[0]?.builds.map((b) => b.key)).toEqual(["work:w1"]);
    await w.owner.message(ownerSays(w, "GH-717: use staging"));
    expect(w.toAgent).toHaveLength(1);
    expect(w.sent.map((m) => m.text)).toEqual(["GH-717: use staging"]);
    const unknown = setup({ route: () => ({ ...toSession, work: "work:w9" }) });
    await unknown.owner.message(ownerSays(unknown, "GH-600: ship it"));
    expect(unknown.sent).toEqual([]);
    expect(unknown.toAgent).toHaveLength(1);
  });
});

describe("OwnerThreads: the supervisor agent's own question to a session", () => {
  it("sends it as the supervisor's message between sessions, never as the owner's typed words, and waits for the answer in the thread (SV-R66)", async () => {
    const w = setup();
    const found = w.owner.pieceOf("GH-717");
    if (found === null) throw new Error("no GH-717 in the snapshot");
    expect(await w.owner.askSession("Why SQLite?", "root-1", found.piece)).toBe(true);
    expect(w.sent).toEqual([]);
    expect(w.toPeer).toEqual([
      {
        sessionId: "s1",
        text: `${SUPERVISOR_ASKS}:\n\nWhy SQLite?\n\nAnswer in one short paragraph, which the supervisor reads. Then carry on.`,
      },
    ]);
    expect(w.deliveries).toEqual([]);
    expect(w.db.checksOf("s1")[0]).toMatchObject({ reason: "owner_question", thread: "root-1" });
  });
});

describe("OwnerThreads: catch-up at a reconnect", () => {
  it("with nothing handled, hands its agents the direct messages of the last 24 hours, replies under its threads of the last 7 days included", async () => {
    const w = setup();
    const dm = (await w.messenger.ownerDm()).id;
    const now = w.now.t;
    const sentAt = (ms: number, key: string) =>
      w.db.addSent({ workKey: key, kind: "action", channel: dm, ts: tsAt(ms), sentAt: ms });
    sentAt(now - 3 * DAY, "work:GH-1");
    sentAt(now - 2 * DAY, "work:GH-3");
    // A report sent 8 days ago is too old to be a root.
    sentAt(now - 8 * DAY, "work:GH-2");
    const at = (text: string, ms: number, root?: string) =>
      w.messenger.directMessage(text, root, { play: false, sentAt: ms });
    const old = at("two days ago", now - 2 * DAY);
    at("while you were away", now - HOUR);
    at("about this one", now - 30 * MINUTE, tsAt(now - 3 * DAY));
    const inOther = at("what's stuck?", now - 10 * MINUTE, tsAt(now - 2 * DAY));
    await w.owner.reconnected();
    const read = w.messenger.calls.filter((c) => c.method === "dmHistory");
    expect(read).toHaveLength(1);
    expect(read[0]?.args[0]).toBe(now - DAY);
    expect(read[0]?.args[1]).toHaveLength(2);
    expect(read[0]?.args[1]).toEqual(
      expect.arrayContaining([tsAt(now - 3 * DAY), tsAt(now - 2 * DAY)]),
    );
    expect(ownerWords(w)).toEqual(["while you were away", "about this one", "what's stuck?"]);
    expect(ownerWords(w)).not.toContain(old.text);
    expect(w.db.newestHandled()).toBe(inOther.sentAt);
  });

  it("at a later reconnect, reads from the newest handled message and its answer's thread, handing on only what it hasn't handled", async () => {
    const w = setup();
    const first = w.messenger.directMessage("first", undefined, {
      play: false,
      sentAt: T0 - MINUTE,
    });
    await w.owner.message(first);
    w.messenger.directMessage("second", undefined, {
      play: false,
      sentAt: T0 - 30_000,
    });
    await w.owner.reconnected();
    const read = w.messenger.calls.find((c) => c.method === "dmHistory");
    expect(read?.args[0]).toBe(first.sentAt);
    // The first message's thread is the one root.
    expect(read?.args[1]).toEqual([first.at.id]);
    expect(ownerWords(w)).toEqual(["first", "second"]);
    await w.owner.reconnected();
    expect(w.toAgent).toHaveLength(2);
  });

  it("hands the rest of the missed messages to their agents when one fails", async () => {
    const w = setup({ agentFails: (text) => text.endsWith("first") });
    const first = w.messenger.directMessage("first", undefined, {
      play: false,
      sentAt: T0 - 2 * MINUTE,
    });
    w.messenger.directMessage("second", undefined, { play: false, sentAt: T0 - MINUTE });
    await w.owner.reconnected();
    expect(ownerWords(w)).toEqual(["second"]);
    expect(replies(w.messenger)).toEqual([
      [first.at.id, expect.stringContaining("couldn't answer")],
    ]);
  });

  it("logs a failed catch-up read and carries on", async () => {
    const w = setup();
    w.messenger.dmHistoryError = new Error("ratelimited");
    await w.owner.reconnected();
    expect(w.logged.some((l) => l.includes("ratelimited"))).toBe(true);
  });
});

describe("OwnerThreads: a click on a blocker's option (GH-1017)", () => {
  const blocker = {
    needs: "Pick the database the totals are checked against",
    why: "The fixtures miss refunds.",
    question: { text: "Which database do I read?", options: ["Staging", "A copy of production"] },
    opened_at: new Date(T0 - MINUTE).toISOString(),
    cleared_at: null,
  };
  const asked = async (w: World) => {
    const root = await reportThread(w);
    const dm = (await w.messenger.ownerDm()).id;
    const at = await w.messenger.postDm(
      "*GH-717 · Supervisor* Blocker to clear: which database?",
      root,
      [
        { action: "answer_0", label: "Staging", value: "work:w1", style: "primary" },
        { action: "answer_1", label: "A copy of production", value: "work:w1" },
      ],
    );
    w.db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: dm,
      ts: at.id,
      threadTs: root,
      cause: `need:${blocker.opened_at}:${blocker.needs}`,
      sentAt: T0,
      text: "asked",
    });
    return { root, at };
  };

  it("sends the pick to the session as the owner's words and settles the click with it, leaving the blocker off its status message (teeth)", async () => {
    const w = setup({ snapshot: snap([session()], [work({ blockers: [blocker] })]) });
    const { at } = await asked(w);
    const settled = await click(w, {
      person: { id: "U0OWNER" },
      action: "answer_1",
      value: "work:w1",
      at,
    });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ text: "A copy of production", origin: "chat" });
    expect(settled).toEqual(["_You picked A copy of production._"]);
    expect(w.answered).toEqual([
      ["work:w1", "sent"],
      ["work:w1", "delivered"],
    ]);
  });

  it("settles the click with the buttons back, and lists the blocker again, when the pick can't reach the session", async () => {
    const w = setup({
      snapshot: snap([session()], [work({ blockers: [blocker] })]),
      send: () => Promise.reject({ kind: "resume_failed", detail: "No conversation found" }),
    });
    const { root, at } = await asked(w);
    const settled = await click(w, {
      person: { id: "U0OWNER" },
      action: "answer_1",
      value: "work:w1",
      at,
    });
    expect(settled).toEqual([null]);
    expect(w.answered).toEqual([
      ["work:w1", "sent"],
      ["work:w1", "open"],
    ]);
    expect(replies(w.messenger).at(-1)).toEqual([
      root,
      expect.stringContaining("couldn't pass it on"),
    ]);
  });

  it("sends nothing, and says so, for a blocker the build already cleared", async () => {
    const cleared = { ...blocker, cleared_at: new Date(T0).toISOString() };
    const w = setup({ snapshot: snap([session()], [work({ blockers: [cleared] })]) });
    const { root, at } = await asked(w);
    expect(
      await click(w, { person: { id: "U0OWNER" }, action: "answer_0", value: "work:w1", at }),
    ).toEqual(["_Already cleared._"]);
    expect(w.sent).toEqual([]);
    expect(replies(w.messenger).at(-1)).toEqual([root, expect.stringContaining("already cleared")]);
  });
});

describe("OwnerThreads: a click in a blockers reply (quiet-slack design)", () => {
  const first = {
    needs: "Grant read access",
    question: { text: "Which role?", options: ["Reader", "Admin"] },
    opened_at: new Date(T0 - 2 * MINUTE).toISOString(),
    cleared_at: null,
  };
  const second = {
    needs: "Pick the database",
    question: { text: "Which database?", options: ["Staging", "A copy of production"] },
    opened_at: new Date(T0 - MINUTE).toISOString(),
    cleared_at: null,
  };

  it("passes the pick of the blocker the button names, and settles the click with it", async () => {
    const w = setup({
      snapshot: snap([session({ status: "idle" })], [work({ blockers: [first, second] })]),
    });
    const root = await reportThread(w);
    const dm = (await w.messenger.ownerDm()).id;
    const reply = await w.messenger.post(
      { channel: dm, root },
      {
        kind: "blockers",
        mention: "U0OWNER",
        name: "GH-717",
        blockers: [],
      },
    );
    w.db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: dm,
      ts: reply.id,
      threadTs: root,
      cause: `halted:${T0}`,
      sentAt: T0,
      text: "{}",
    });
    const settled = await click(w, {
      person: { id: "U0OWNER" },
      action: "answer_1",
      value: `work:w1 ${second.opened_at}`,
      at: reply,
    });
    expect(settled).toEqual(["_You picked A copy of production._"]);
    expect(w.sent[0]?.text).toBe('Re: your blocker "Which database?":\n\nA copy of production');
    expect(w.messenger.posts.find((p) => p.at.id === reply.id)?.message.kind).toBe("blockers");
    expect(replies(w.messenger).at(-1)).toEqual([root, expect.stringContaining("Delivered")]);
  });
});

describe("OwnerThreads: Resume and Abandon (GH-1135)", () => {
  it("settles Resume with what the owner did once the session took it", async () => {
    const w = setup({ snapshot: snap([session({ status: "idle" })], [work()]) });
    const at = await w.messenger.postDm("Session can't be got going.");
    expect(
      await click(w, { person: { id: "U0OWNER" }, action: "resume", value: "work:w1", at }),
    ).toEqual(["_You resumed it._"]);
    expect(w.sent).toEqual([{ sessionId: "s1", text: RESUME_WORDS, origin: "chat" }]);
  });

  it("tells the session of Abandon in the owner's own words, with no supervisor wrapper", async () => {
    const w = setup({ snapshot: snap([session({ status: "idle" })], [work()]) });
    const at = await w.messenger.postDm("Session can't be got going.");
    await click(w, { person: { id: "U0OWNER" }, action: "abandon", value: "work:w1", at });
    expect(w.sent.map((m) => [m.text, m.origin])).toEqual([[ABANDON_WORDS, "chat"]]);
    expect(ABANDON_WORDS).toBe("I abandoned this work. Stop working on it, and end your turn.");
  });

  it("settles Abandon with the buttons back when ob can't drop the build", async () => {
    const w = setup({
      snapshot: snap([session({ status: "idle" })], [work()]),
      abandon: () => Promise.reject(new Error("ob exited 1")),
    });
    const at = await w.messenger.postDm("Session can't be got going.");
    expect(
      await click(w, { person: { id: "U0OWNER" }, action: "abandon", value: "work:w1", at }),
    ).toEqual([null]);
    expect(w.sent).toEqual([]);
  });
});

describe("OwnerThreads: a build's action dialog (status-card design)", () => {
  const blocker = {
    needs: "Pick the database",
    question: { text: "Which database?", options: ["Staging", "A copy of production"] },
    opened_at: new Date(T0 - MINUTE).toISOString(),
    cleared_at: null,
  };
  /** A build's status message, as the reports post it: a root row holding its card. */
  const card = async (w: World) => {
    const dm = (await w.messenger.ownerDm()).id;
    const at = await w.messenger.post({ channel: dm }, { kind: "notice", text: "card" });
    w.db.addSent({
      workKey: "work:w1",
      kind: "root",
      channel: dm,
      ts: at.id,
      threadTs: at.id,
      sentAt: T0,
      text: JSON.stringify({ workKey: "work:w1" }),
    });
    return at;
  };

  it("passes a pick made in the dialog to the session, replies in the card's thread, and leaves the blocker off the card", async () => {
    const w = setup({
      snapshot: snap([session({ status: "idle" })], [work({ blockers: [blocker] })]),
    });
    const at = await card(w);
    const settled = await click(w, {
      person: { id: "U0OWNER" },
      action: "answer_1",
      value: `work:w1 ${blocker.opened_at}`,
      at,
    });
    expect(settled).toEqual(["_You picked A copy of production._"]);
    expect(w.answered).toEqual([
      ["work:w1", "sent"],
      ["work:w1", "delivered"],
    ]);
    expect(w.sent[0]?.text).toBe("A copy of production");
    expect(w.messenger.posts.find((p) => p.at.id === at.id)?.message).toEqual({
      kind: "notice",
      text: "card",
    });
    expect(replies(w.messenger).at(-1)).toEqual([at.id, expect.stringContaining("Delivered")]);
  });

  it("passes words typed in the dialog to the session working on the dialog's build, answering in the card's thread", async () => {
    const w = setup({
      snapshot: snap([session({ status: "idle" })], [work({ blockers: [blocker] })]),
    });
    const at = await card(w);
    const typed = (person: string, workKey: string, text: string) =>
      w.owner.typed({ person: { id: person }, at, workKey, text });
    await typed("U0OWNER", "work:w1", "Stored the token.");
    expect(w.sent[0]?.text).toContain("Stored the token.");
    expect(replies(w.messenger).at(-1)).toEqual([at.id, expect.stringContaining("Delivered")]);
    await typed("U0OTHER", "work:w1", "Not the owner.");
    await typed("U0OWNER", "nope", "No build.");
    expect(w.sent).toHaveLength(1);
  });
});

describe("OwnerThreads: starting a session for the agent (quiet-slack design)", () => {
  it("starts a build in the named project, with /ob:build and the task, and offers Dive in", async () => {
    const w = setup();
    const m = ownerSays(w, "start a session in pixie-swe to fix the flaky Reports test");
    expect(
      await w.owner.startIn("pixie-swe", "build", "Fix the flaky Reports test.", m.at.id),
    ).toBe("new-session");
    expect(w.started).toEqual([
      { dir: "/work/pixie-swe", firstMessage: "/ob:build Fix the flaky Reports test." },
    ]);
    const answer = w.messenger.posts.at(-1);
    expect(answer?.thread.root).toBe(m.at.id);
    expect(answer?.message).toEqual({
      kind: "markdown",
      text: "I started a build in **pixie-swe** with:\n> Fix the flaky Reports test.",
      buttons: [{ action: "dive", label: "Dive in", value: "new-session", dive: true }],
    });
  });

  it("starts a plain session with the task alone, and says it started a session", async () => {
    const w = setup();
    const m = ownerSays(w, "start a session in pixie-swe to find why the nightly job is slow");
    expect(
      await w.owner.startIn("pixie-swe", "session", "Find why the nightly job is slow.", m.at.id),
    ).toBe("new-session");
    expect(w.started).toEqual([
      { dir: "/work/pixie-swe", firstMessage: "Find why the nightly job is slow." },
    ]);
    expect(w.messenger.posts.at(-1)?.message).toEqual({
      kind: "markdown",
      text: "I started a session in **pixie-swe** with:\n> Find why the nightly job is slow.",
      buttons: [{ action: "dive", label: "Dive in", value: "new-session", dive: true }],
    });
  });

  it("asks which project, and starts nothing, for a project that isn't set up", async () => {
    const w = setup();
    const m = ownerSays(w, "start a session to fix the flaky test");
    expect(await w.owner.startIn("nowhere", "build", "Fix the flaky test.", m.at.id)).toBeNull();
    expect(w.started).toEqual([]);
    expect(replies(w.messenger)).toEqual([
      [m.at.id, "Which project should it work in: pixie-swe, ouroboros?"],
    ]);
  });
});

describe("OwnerThreads: the dashboard button", () => {
  it("posts the Open status dashboard button in the thread it answers, or at the top level, even before the first snapshot", async () => {
    const w = setup();
    const m = ownerSays(w, "How's everything going?");
    await w.owner.postDashboard(m.at.id);
    expect(w.messenger.posts.map((p) => [p.thread.root, p.message])).toEqual([
      [m.at.id, { kind: "dashboard" }],
    ]);
    await w.owner.postDashboard();
    expect(w.messenger.posts.at(-1)?.thread.root).toBeUndefined();
  });
});

describe("OwnerThreads: watches (GH-1099)", () => {
  const design: SupervisorEvent = {
    kind: "milestone",
    key: "work:w1",
    milestone: 4,
    of: null,
    link: "https://x.test/design",
    detail: "Supervisor agent",
  };

  it("sends the watching thread's agent the point its build reached, once, and drops that watch (teeth)", async () => {
    const w = setup();
    const m = ownerSays(w, "tell me when GH-717's design is ready");
    await w.owner.message(m);
    w.owner.watch(m.at.id, "work:w1", "design");
    w.owner.watch(m.at.id, "work:w1", "merged");
    w.owner.watch(m.at.id, "work:w9", "design");
    await w.owner.handle([design], []);
    expect(w.toAgent.at(-1)).toEqual({
      sessionId: "agent-1",
      text: "From the command center's supervisor: GH-717 reached a design ready (https://x.test/design). Tell the owner.",
      first: false,
    });
    expect(w.owner.watchesOf(m.at.id)).toEqual([
      { id: 2, work: "work:w1", point: "merged" },
      { id: 3, work: "work:w9", point: "design" },
    ]);
    await w.owner.handle([design], []);
    expect(w.toAgent).toHaveLength(2);
  });

  it("keeps a watch whose agent couldn't take the news, and logs why", async () => {
    const w = setup({ agentFails: (text) => text.startsWith("From the command center") });
    const m = ownerSays(w, "tell me when GH-717's design is ready");
    await w.owner.message(m);
    w.owner.watch(m.at.id, "work:w1", "design");
    await w.owner.handle([design], []);
    expect(w.owner.watchesOf(m.at.id)).toHaveLength(1);
    expect(w.logged.some((l) => l.includes("claude exited"))).toBe(true);
  });
});

describe("OwnerThreads: a ticket's thread after its build moved to a new record", () => {
  /** GH-717's first record is delivered, and its session works on the second. */
  const moved = () =>
    snap(
      [session({ workId: "w2" })],
      [work({ stage: "delivered" }), work({ id: "w2", updatedAt: T0 })],
    );

  it("gives a reply in the thread to the session on the new record (teeth)", async () => {
    const w = setup({
      snapshot: moved(),
      route: () => ({ to: "session", work: null, blocker: null }),
    });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "go with staging", root));
    expect(w.sent.map((m) => [m.sessionId, m.text])).toEqual([["s1", "go with staging"]]);
    expect(w.routed[0]?.builds.map((b) => b.key)).toEqual(["work:w2"]);
  });

  it("answers the open question of the session on the new record", async () => {
    const w = setup({ snapshot: moved(), typed: "answered" });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "The staging one.", root));
    expect(w.typed).toEqual([{ sessionId: "s1", text: "The staging one." }]);
  });

  it("tells a new agent in the thread the new record's key", async () => {
    const w = setup({ snapshot: moved() });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "what else runs?", root));
    expect(w.toAgent[0]?.text).toContain("GH-717 (work key work:w2)");
  });

  it("keeps the thread with a record still in progress, whatever other record of the ticket changed last", async () => {
    const w = setup({
      snapshot: snap(
        [session(), session({ id: "s2", workId: "w2" })],
        [work(), work({ id: "w2", updatedAt: T0 })],
      ),
      typed: "answered",
    });
    const root = await reportThread(w);
    await w.owner.message(ownerSays(w, "The staging one.", root));
    expect(w.typed.map((t) => t.sessionId)).toEqual(["s1"]);
  });

  it("finds the new record by the ticket, and the old one by its own key", () => {
    const w = setup({ snapshot: moved() });
    expect(w.owner.pieceOf("GH-717")?.key).toBe("work:w2");
    expect(w.owner.pieceOf("work:w1")?.key).toBe("work:w1");
  });

  it("tells a watch set on the old record what either record reached", async () => {
    const w = setup({ snapshot: moved() });
    const m = ownerSays(w, "tell me about GH-717");
    await w.owner.message(m);
    w.owner.watch(m.at.id, "work:w1", "delivered");
    w.owner.watch(m.at.id, "work:w1", "design");
    const milestone = { kind: "milestone", of: null, link: null, detail: "" } as const;
    await w.owner.handle(
      [
        { ...milestone, key: "work:w1", milestone: 9 },
        { ...milestone, key: "work:w2", milestone: 4 },
      ],
      [],
    );
    expect(w.owner.watchesOf(m.at.id)).toEqual([]);
  });
});
