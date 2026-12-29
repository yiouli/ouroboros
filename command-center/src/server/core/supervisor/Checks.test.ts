import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { afterEach, describe, expect, it } from "vitest";
import { MID_TURN_CHECK, midTurnAnswer, midTurnLines } from "../chat/threads/testMidTurn.ts";
import { type MirrorEntry, toMirrorEntries } from "../chat/threads/transcriptEntries.ts";
import { parseJsonl } from "../claude-code/functions/parseJsonl.ts";
import type { WriterInput, WriterOutput } from "./ai.ts";
import {
  answerAfter,
  backgroundText,
  type CheckNotice,
  Checks,
  type ChecksDeps,
  noMovementText,
  noRecordText,
  staleRecordText,
  stoppedText,
} from "./Checks.ts";
import { movedSince, type SupervisorEvent } from "./events.ts";
import { Reports } from "./Reports.ts";
import { DEFAULT_SETTINGS, type SupervisorSettings } from "./settings.ts";
import type { SessionFacts, Snapshot, WorkFacts } from "./Snapshot.ts";
import { Supervisor } from "./Supervisor.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = new Date(2026, 10, 22, 14, 5).getTime();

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
  updatedAt: T0 - 2 * HOUR,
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

const snap = (at: number, sessions: SessionFacts[], works: WorkFacts[] = []): Snapshot => ({
  at,
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  work: Object.fromEntries(works.map((w) => [w.id, w])),
  obErrors: {},
});

const dbs: SupervisorDb[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
const openDb = () => {
  const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-checks-")), "supervisor.db"));
  dbs.push(db);
  return db;
};

/** A runner whose own process runs the session, idle. */
const runsIt: ChecksDeps["runner"] = {
  state: () => ({ phase: "idle", origin: "chat", since: T0, startedAt: T0 }),
  takeOverIdle: () => Promise.resolve("free"),
  resumeIdle: (_sessionId, opened) => {
    opened();
    return "resumed";
  },
};

/**
 * The runner as the checks see it: whether it runs the session, and what another program's process
 * for it is doing; `peers` is what a message between sessions answers.
 */
type RunnerWorld = {
  running?: boolean;
  other?: "idle" | "mid_turn" | null;
  takeOverFails?: string;
  peers?: string | null;
  resumeFails?: string;
};

/** Checks over a fake runner in the world `o` describes, and a transcript the test appends to. */
const setup = (o: RunnerWorld = {}) => {
  const db = openDb();
  const tookOver: string[] = [];
  const resumed: string[] = [];
  const sent: { sessionId: string; text: string }[] = [];
  const delivered: { sessionId: string; text: string }[] = [];
  const transcript: MirrorEntry[] = [];
  let running = o.running ?? true;
  const checks = new Checks({
    db,
    runner: {
      state: () => (running ? { phase: "idle", origin: "chat", since: T0, startedAt: T0 } : null),
      takeOverIdle: (sessionId) => {
        if (o.takeOverFails !== undefined) return Promise.reject(new Error(o.takeOverFails));
        if (o.other === "mid_turn")
          return Promise.resolve({
            mid_turn: { where: "terminal", pid: 4242, shortId: "11111111" },
          });
        if (o.other !== "idle") return Promise.resolve("free");
        tookOver.push(sessionId);
        return Promise.resolve("taken_over");
      },
      resumeIdle: (sessionId, opened) => {
        if (o.resumeFails !== undefined) throw { kind: "folder_missing", detail: o.resumeFails };
        resumed.push(sessionId);
        running = true;
        opened();
        return "resumed";
      },
    },
    peers: (sessionId, text) => {
      sent.push({ sessionId, text });
      return Promise.resolve(o.peers ?? null);
    },
    delivered: (sessionId, text) => delivered.push({ sessionId, text }),
    entries: () => transcript,
    log: () => {},
  });
  return { db, sent, transcript, checks, tookOver, resumed, delivered };
};

const stall: SupervisorEvent = {
  kind: "no_movement",
  key: "work:w1",
  sessionId: "s1",
  since: T0 - 2 * HOUR,
};

describe("check texts (supervisor design, Movement checks)", () => {
  it("names the time it was sent, the work's ticket and when it last moved, and says it isn't the owner", () => {
    expect(noMovementText(T0, "GH-717", T0 - 2 * HOUR)).toBe(
      "From the command center's supervisor, not the owner, at 14:05: your work on GH-717 has had no update on its ticket, its pull requests or its ob work record since 12:05. In one short paragraph, say what you are doing, whether anything blocks you, and what you will do next. Then carry on.",
    );
  });

  it("speaks of the session itself when no work record lists it", () => {
    const text = noMovementText(T0, null, T0 - 2 * HOUR);
    expect(text.startsWith("From the command center's supervisor, not the owner, at 14:05:")).toBe(
      true,
    );
    expect(text).toContain("since 12:05");
    expect(text).not.toContain("GH-");
  });

  it("asks a session with no work record to record its work with ob, or to say in one line what it does", () => {
    const text = noRecordText(T0);
    expect(text.startsWith("From the command center's supervisor, not the owner, at 14:05:")).toBe(
      true,
    );
    expect(text).toMatch(/no ob work record/);
    expect(text).toMatch(/ob command/);
    expect(text).toMatch(/one line/);
  });
});

describe("the stop nudge (supervisor design, Movement checks)", () => {
  it("names the time, the work, its stage, says it is unfinished and not recorded as blocked, and says to record a blocker on the work record", () => {
    expect(stoppedText(T0, "GH-717", "planning_tasks")).toBe(
      "From the command center's supervisor, not the owner, at 14:05: your work on GH-717 stopped at its planning tasks stage, unfinished, and its work record holds no hard blocker. Carry on with it now. If something only the owner can do or approve stops you, or a question only the owner can answer, call work_block with what they do and why. Any other question is yours to decide: take the best option and carry on.",
    );
  });

  it("resumes a stopped session no process runs, then sends it the stop nudge between sessions (SV-R66)", async () => {
    const w = setup({ running: false });
    const ended = session({ status: "idle", process: null, processStartedAt: null });
    const notices = await w.checks.raise(
      [{ kind: "stopped", key: "work:w1", sessionId: "s1" }],
      snap(T0, [ended], [work()]),
      T0,
    );
    expect(notices).toEqual([]);
    expect(w.resumed).toEqual(["s1"]);
    expect(w.sent).toEqual([{ sessionId: "s1", text: stoppedText(T0, "GH-717", "building") }]);
    expect(w.delivered).toEqual(w.sent);
    expect(w.db.checksOf("s1")).toEqual([
      expect.objectContaining({ reason: "stopped", sent_at: T0, outcome: "delivered" }),
    ]);
  });

  it("takes a stopped session over from the terminal that runs it, then nudges it (SV-R26, teeth)", async () => {
    const w = setup({ running: false, other: "idle" });
    const waiting = session({
      status: "waiting_for_input",
      process: "elsewhere",
      origin: "work_record",
    });
    const notices = await w.checks.raise(
      [{ kind: "stopped", key: "work:w1", sessionId: "s1" }],
      snap(T0, [waiting], [work()]),
      T0,
    );
    expect(notices).toEqual([]);
    expect(w.tookOver).toEqual(["s1"]);
    expect(w.resumed).toEqual(["s1"]);
    expect(w.sent.map((m) => m.text)).toEqual([stoppedText(T0, "GH-717", "building")]);
    expect(w.db.checksOf("s1")).toEqual([
      expect.objectContaining({ reason: "stopped", outcome: "delivered" }),
    ]);
  });

  it("reports a stop it couldn't take over from the terminal as undelivered, with why", async () => {
    const w = setup({
      running: false,
      takeOverFails: "the session's terminal was still running after 15 seconds",
    });
    const notices = await w.checks.raise(
      [{ kind: "stopped", key: "work:w1", sessionId: "s1" }],
      snap(T0, [session({ status: "waiting_for_input", process: "elsewhere" })], [work()]),
      T0,
    );
    expect(notices).toEqual([
      {
        kind: "undelivered",
        checkId: w.db.checksOf("s1")[0]?.id,
        why: "the command center couldn't take it over from the process that runs it: the session's terminal was still running after 15 seconds",
      },
    ]);
  });
});

describe("sending checks", () => {
  it("sends a no-movement check to a session the runner runs between sessions, never typed, and records it delivered (SV-R66)", async () => {
    const w = setup();
    const notices = await w.checks.raise([stall], snap(T0, [session()], [work()]), T0);
    expect(notices).toEqual([]);
    expect(w.sent).toEqual([
      { sessionId: "s1", text: noMovementText(T0, "GH-717", T0 - 2 * HOUR) },
    ]);
    expect(w.resumed).toEqual([]);
    const [row] = w.db.checksOf("s1");
    expect(row).toMatchObject({
      reason: "no_movement",
      work_id: "w1",
      text: noMovementText(T0, "GH-717", T0 - 2 * HOUR),
      sent_at: T0,
      outcome: "delivered",
    });
  });

  it("sends a no-work-record check once, with its own text", async () => {
    const w = setup();
    const s = session({ workId: null });
    await w.checks.raise([{ kind: "no_record", sessionId: "s1" }], snap(T0, [s]), T0);
    expect(w.sent.map((x) => x.text)).toEqual([noRecordText(T0)]);
    expect(w.db.checksOf("s1")[0]).toMatchObject({ reason: "no_record", outcome: "delivered" });
  });

  it("sends no check to a session no process runs", async () => {
    const w = setup();
    await w.checks.raise([stall], snap(T0, [session({ process: null })], [work()]), T0);
    expect(w.sent).toEqual([]);
    expect(w.db.checksOf("s1")).toEqual([]);
  });

  it("takes over a session a terminal runs idle, resumes it, and sends its check between sessions (CC-39, SV-R66, teeth)", async () => {
    const w = setup({ running: false, other: "idle" });
    const notices = await w.checks.raise(
      [stall],
      snap(T0, [session({ process: "elsewhere" })], [work()]),
      T0,
    );
    expect(notices).toEqual([]);
    expect(w.tookOver).toEqual(["s1"]);
    expect(w.resumed).toEqual(["s1"]);
    expect(w.sent).toEqual([
      { sessionId: "s1", text: noMovementText(T0, "GH-717", T0 - 2 * HOUR) },
    ]);
    expect(w.db.checksOf("s1")).toEqual([
      expect.objectContaining({ reason: "no_movement", outcome: "delivered" }),
    ]);
  });

  it("sends a session mid-turn in a terminal its nudge between sessions, stopping nothing (GH-59-D6)", async () => {
    const w = setup({ running: false, other: "mid_turn" });
    const notices = await w.checks.raise(
      [{ kind: "stopped", key: "work:w1", sessionId: "s1" }],
      snap(T0, [session({ status: "waiting_for_input", process: "elsewhere" })], [work()]),
      T0,
    );
    expect(notices).toEqual([]);
    expect(w.sent.map((m) => m.text)).toEqual([stoppedText(T0, "GH-717", "building")]);
    expect(w.tookOver).toEqual([]);
    expect(w.resumed).toEqual([]);
    expect(w.db.checksOf("s1")[0]).toMatchObject({ reason: "stopped", outcome: "delivered" });
  });

  it("writes nothing and keeps no check when no process runs the session and the check resumes none (not running)", async () => {
    const w = setup({ running: false });
    const notices = await w.checks.raise([stall], snap(T0, [session()], [work()]), T0);
    expect(notices).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(w.resumed).toEqual([]);
    expect(w.db.checksOf("s1")).toEqual([]);
  });

  it("reports a check for a session mid-turn elsewhere that the message didn't reach as undelivered, with why, and never waits for its answer", async () => {
    const w = setup({
      running: false,
      other: "mid_turn",
      peers: "no live Claude Code session to message",
    });
    const notices = await w.checks.raise([stall], snap(T0, [session()], [work()]), T0);
    const [row] = w.db.checksOf("s1");
    expect(row?.outcome).toBe("held_elsewhere");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "undelivered", checkId: row?.id });
    expect(notices[0]?.kind === "undelivered" && notices[0].why).toMatch(/terminal/);
    expect(w.db.unansweredChecks()).toEqual([]);
  });

  it("reports a check the runner failed to deliver, with the runner's reason", async () => {
    const w = setup({ running: false, other: "idle", resumeFails: "the folder is gone" });
    const notices = await w.checks.raise([stall], snap(T0, [session()], [work()]), T0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "undelivered", checkId: w.db.checksOf("s1")[0]?.id });
    expect(notices[0]?.kind === "undelivered" && notices[0].why).toMatch(/folder is gone/);
    expect(w.db.unansweredChecks()).toEqual([]);
  });
});

describe("answers read from the transcript", () => {
  it("is the first assistant text after the user entry whose text equals the check's", () => {
    const entries: MirrorEntry[] = [
      { uuid: "a", kind: "reply", text: "before" },
      { uuid: "b", kind: "user", text: "the check" },
      { uuid: "c", kind: "other" },
      { uuid: "d", kind: "reply", text: "I am building increment 6; nothing blocks me." },
      { uuid: "e", kind: "reply", text: "later" },
    ];
    expect(answerAfter(entries, "the check")?.text).toBe(
      "I am building increment 6; nothing blocks me.",
    );
    expect(answerAfter(entries.slice(0, 3), "the check")).toBeNull();
    expect(answerAfter(entries, "another text")).toBeNull();
  });

  it("also finds the answer after the check sent as a message between sessions (SV-R66)", () => {
    const entries: MirrorEntry[] = [
      { uuid: "b", kind: "peer", text: "the check" },
      { uuid: "d", kind: "reply", text: "Back on it; nothing blocks me." },
    ];
    expect(answerAfter(entries, "the check")?.text).toBe("Back on it; nothing blocks me.");
  });

  it("also finds the answer after the check written mid-turn, which Claude Code records as a queued_command attachment", () => {
    const entries = toMirrorEntries(
      parseJsonl([...midTurnLines, midTurnAnswer].map((e) => JSON.stringify(e)).join("\n")),
    );
    expect(answerAfter(entries, MID_TURN_CHECK)?.text).toMatch(
      /^I'm reading the 110 decision files .* Nothing blocks me\./,
    );
  });

  it("fills the check's answer, restarts the stall clock, and gives an answered notice", async () => {
    const w = setup();
    await w.checks.raise([stall], snap(T0, [session()], [work()]), T0);
    const text = w.sent[0]?.text ?? "";
    expect(await w.checks.readAnswers(T0 + MINUTE, DEFAULT_SETTINGS.answerMinutes)).toEqual([]);
    w.transcript.push(
      { uuid: "u", kind: "user", text },
      { uuid: "r", kind: "reply", text: "Waiting on CI; then I open the pull request." },
    );
    const notices = await w.checks.readAnswers(T0 + 2 * MINUTE, DEFAULT_SETTINGS.answerMinutes);
    const [row] = w.db.checksOf("s1");
    expect(notices).toEqual([{ kind: "answered", checkId: row?.id }]);
    expect(row).toMatchObject({
      answer: "Waiting on CI; then I open the pull request.",
      answered_at: T0 + 2 * MINUTE,
    });
    expect(movedSince(snap(T0, [session()], [work()]), "work:w1", w.db)).toBe(T0 + 2 * MINUTE);
    // Read once: the next pass gives no second notice.
    expect(await w.checks.readAnswers(T0 + 3 * MINUTE, DEFAULT_SETTINGS.answerMinutes)).toEqual([]);
  });

  it("gives the session's last reply, for a no-answer report", async () => {
    const w = setup();
    w.transcript.push(
      { uuid: "a", kind: "reply", text: "Running the suite." },
      { uuid: "b", kind: "other" },
    );
    expect(await w.checks.lastReply("s1")).toBe("Running the suite.");
  });
});

/** Reports over a fake writer: `reply` answers each input. */
const reportsWorld = (
  db: SupervisorDb,
  reply: (input: WriterInput) => WriterOutput | null,
  lastReply: (sessionId: string) => string | null = () => null,
) => {
  const messenger = new FakeMessenger();
  const inputs: WriterInput[] = [];
  const clock = { t: T0 };
  const reports = new Reports({
    messenger,
    db,
    writer: {
      write: (input) => {
        inputs.push(input);
        return Promise.resolve(reply(input));
      },
    },
    settings: () => DEFAULT_SETTINGS,
    log: () => {},
    lastReply,
    now: () => clock.t,
  });
  const texts = () =>
    messenger.posts.map((p) => (p.message.kind === "markdown" ? p.message.text : p.message.kind));
  return { messenger, inputs, clock, reports, texts };
};

const answeredCheck = (db: SupervisorDb, answer: string) => {
  const id = db.addCheck({
    sessionId: "s1",
    workId: "w1",
    reason: "no_movement",
    text: "the check",
    dueAt: T0 - 10 * MINUTE,
  });
  db.markSent(id, T0 - 10 * MINUTE);
  db.answer(id, answer, T0);
  return id;
};

describe("reporting checks to the owner", () => {
  it("tells the owner nothing of a nudge's answer: the session opens an owner task itself when it reaches one", async () => {
    const db = openDb();
    const id = answeredCheck(db, "I am blocked: the test account lacks a permission.");
    const r = reportsWorld(db, () => ({ text: "nope" }));
    await r.reports.handle([], snap(T0, [session()], [work()]), [
      { kind: "answered", checkId: id },
    ]);
    r.clock.t = T0 + 11 * MINUTE;
    await r.reports.handle([], snap(r.clock.t, [session()], [work()]));
    expect(r.inputs).toEqual([]);
    expect(r.messenger.posts).toEqual([]);
  });

  it("tells the owner, without the writer, that work whose nudge didn't reach it looks stuck and to send continue, never why (SV-R54)", async () => {
    const db = openDb();
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "x",
      dueAt: T0,
    });
    db.markSent(id, T0, "held_elsewhere");
    const r = reportsWorld(db, () => ({ text: "nope" }));
    await r.reports.handle([], snap(T0, [session()], [work()]), [
      {
        kind: "undelivered",
        checkId: id,
        why: "it runs in a terminal, outside the command center",
      },
    ]);
    expect(r.inputs).toEqual([]);
    const text = r.texts().at(-1);
    expect(text).toContain("GH-717");
    expect(text).toContain('Dive in from its status message and send "continue"');
    expect(text).not.toContain("terminal");
    expect(db.sentRows().map((x) => x.kind)).toEqual(["root", "check"]);
  });
});

describe("the supervisor's loop with checks", () => {
  it("sends a stalled session the check as its next message, reads its answer, and reports a session that doesn't answer as stuck", async () => {
    const db = openDb();
    const sent: string[] = [];
    const transcript: MirrorEntry[] = [];
    const checks = new Checks({
      db,
      runner: runsIt,
      peers: (_id, text) => {
        sent.push(text);
        return Promise.resolve(null);
      },
      delivered: () => {},
      entries: () => transcript,
      log: () => {},
    });
    const handled: { events: SupervisorEvent[]; notices: CheckNotice[] }[] = [];
    const clock = { t: T0 };
    const settings: SupervisorSettings = { ...DEFAULT_SETTINGS, morningSummary: "off" };
    const supervisor = new Supervisor({
      collector: { collect: () => Promise.resolve(snap(clock.t, [session()], [work()])) },
      db,
      settings: () => settings,
      log: { info: () => {}, warn: () => {} },
      checks,
      reports: {
        handle: (events, _snapshot, notices = []) => {
          handled.push({ events: [...events], notices: [...notices] });
          return Promise.resolve();
        },
      },
    });
    await supervisor.tick();
    expect(sent).toEqual([noMovementText(T0, "GH-717", T0 - 2 * HOUR)]);
    // The session answers: the check is answered and nothing more is sent.
    transcript.push(
      { uuid: "u", kind: "user", text: sent[0] ?? "" },
      { uuid: "r", kind: "reply", text: "Building; nothing blocks me." },
    );
    clock.t = T0 + MINUTE;
    await supervisor.tick();
    expect(handled.at(-1)?.notices).toEqual([
      { kind: "answered", checkId: db.checksOf("s1")[0]?.id },
    ]);
    expect(db.checksOf("s1")[0]?.answer).toBe("Building; nothing blocks me.");
    // Two hours after the answer, with nothing new on the work since the check, it stalls again:
    // a second check goes to the session (GH-1017).
    clock.t = T0 + MINUTE + 2 * HOUR;
    await supervisor.tick();
    expect(sent).toHaveLength(2);
    // Two hours later, still with nothing new: Session can't be got going goes to the owner, and
    // no third check to the session.
    clock.t = T0 + MINUTE + 4 * HOUR;
    await supervisor.tick();
    expect(sent).toHaveLength(2);
    expect(handled.at(-1)?.events).toEqual([
      expect.objectContaining({ kind: "blocker", key: "work:w1", cause: "cannot_resume" }),
    ]);
  });
});

describe("checks nobody answers (review of #739)", () => {
  it("stops reading a check's transcript once no answer was raised and its batch went out", async () => {
    const db = openDb();
    let reads = 0;
    const checks = new Checks({
      db,
      runner: runsIt,
      peers: () => Promise.resolve(null),
      delivered: () => {},
      entries: () => {
        reads += 1;
        return [];
      },
      log: () => {},
    });
    const clock = { t: T0 };
    const raised: SupervisorEvent[] = [];
    const supervisor = new Supervisor({
      collector: { collect: () => Promise.resolve(snap(clock.t, [session()], [work()])) },
      db,
      settings: () => ({ ...DEFAULT_SETTINGS, morningSummary: "off" }),
      log: { info: () => {}, warn: () => {} },
      checks,
    });
    await supervisor.tick();
    expect(db.unansweredChecks()).toHaveLength(1);
    for (let m = 1; m <= 60; m += 1) {
      clock.t = T0 + m * MINUTE;
      raised.push(...(await supervisor.tick()));
    }
    expect(raised.filter((e) => e.kind === "blocker")).toHaveLength(1);
    const before = reads;
    for (let m = 61; m <= 70; m += 1) {
      clock.t = T0 + m * MINUTE;
      await supervisor.tick();
    }
    expect(reads).toBe(before);
  });
});

describe("no answer after a restart (GH-717 live run)", () => {
  /** A check sent 31 minutes ago, before a restart, whose answer the transcript already holds. */
  const oldCheck = (db: SupervisorDb) => {
    const text = noMovementText(T0 - 31 * MINUTE, "GH-717", T0 - 3 * HOUR);
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text,
      dueAt: T0 - 31 * MINUTE,
    });
    db.markSent(id, T0 - 31 * MINUTE);
    // The last snapshot stored before the restart, from before the check's deadline.
    db.saveSnapshot(snap(T0 - 2 * MINUTE, [session()], [work()]), () => T0 - 2 * HOUR);
    return { id, text };
  };

  it("reads the answer in the first snapshot after a restart, from the index, before raising no answer", async () => {
    const db = openDb();
    const { id, text } = oldCheck(db);
    const transcript: MirrorEntry[] = [
      { uuid: "u", kind: "queued", text },
      { uuid: "r", kind: "reply", text: "Reading the decision files; nothing blocks me." },
    ];
    // The index is read asynchronously, as after a restart nothing is cached yet.
    const checks = new Checks({
      db,
      runner: runsIt,
      peers: () => Promise.resolve(null),
      delivered: () => {},
      entries: () => Promise.resolve(transcript),
      log: () => {},
    });
    const supervisor = new Supervisor({
      collector: { collect: () => Promise.resolve(snap(T0, [session()], [work()])) },
      db,
      settings: () => ({ ...DEFAULT_SETTINGS, morningSummary: "off" }),
      log: { info: () => {}, warn: () => {} },
      checks,
    });
    const events = await supervisor.tick();
    expect(events.filter((e) => e.kind === "no_answer" || e.kind === "blocker")).toEqual([]);
    expect(db.check(id)?.answer).toBe("Reading the decision files; nothing blocks me.");
  });
});

describe("stale work records (GH-1040)", () => {
  const FINDING =
    "GitHub shows GH-717 closed as completed by pull request #969, merged on 2026-12-03, but your work record still says building";
  const staleEvent: SupervisorEvent = {
    kind: "stale_record",
    key: "work:w1",
    sessionId: "s1",
    finding: FINDING,
  };

  it("asks the build to correct its own record, in fixed text naming the finding", () => {
    expect(staleRecordText(T0, "GH-717", FINDING)).toBe(
      `From the command center's supervisor, not the owner, at 14:05: your work record for GH-717 looks out of date: ${FINDING}. Bring it up to date with your work tools (stage, tasks, criteria, pull requests and blockers) so it matches what happened. Then carry on with any work that is left, or stop if none is.`,
    );
  });

  it("sends the request the way it sends the stop nudge, resuming a session no process runs", async () => {
    const w = setup({ running: false });
    const ended = session({ status: "idle", process: null, processStartedAt: null });
    const notices = await w.checks.raise([staleEvent], snap(T0, [ended], [work()]), T0);
    expect(notices).toEqual([]);
    expect(w.resumed).toEqual(["s1"]);
    expect(w.sent).toEqual([{ sessionId: "s1", text: staleRecordText(T0, "GH-717", FINDING) }]);
    expect(w.db.checksOf("s1")).toEqual([
      expect.objectContaining({ reason: "stale_record", sent_at: T0, outcome: "delivered" }),
    ]);
  });

  it("reports a request it couldn't deliver, as an undelivered nudge", async () => {
    const w = setup({ takeOverFails: "the session's terminal was still running after 15 seconds" });
    const notices = await w.checks.raise(
      [staleEvent],
      snap(T0, [session({ status: "waiting_for_input", process: "elsewhere" })], [work()]),
      T0,
    );
    expect(notices).toEqual([
      expect.objectContaining({ kind: "undelivered", checkId: w.db.checksOf("s1")[0]?.id }),
    ]);
  });
});

describe("the check about a background command (GH-98)", () => {
  const task = {
    id: "b1x2",
    command: "while pgrep -f build.mjs; do sleep 60; done",
    startedAt: T0 - HOUR,
    state: "stuck" as const,
    since: T0 - 20 * MINUTE,
    used: 0,
  };

  it("names the command and its task, and what is wrong with it", () => {
    const command = "your background command b1x2 (`while pgrep -f build.mjs; do sleep 60; done`)";
    expect(backgroundText(T0, task)).toContain(`${command} can never end.`);
    expect(backgroundText(T0, { ...task, state: "quiet" })).toContain(
      `${command} has only waited since 13:45,`,
    );
    expect(backgroundText(T0, { ...task, state: "running" })).toContain(
      `${command} has run since 13:05.`,
    );
  });

  it("goes to the session as a message, kept under its reason", async () => {
    const w = setup();
    await w.checks.raise(
      [{ kind: "background", key: "work:w1", sessionId: "s1", reason: "background_stuck", task }],
      snap(T0, [session()], [work()]),
      T0,
    );
    expect(w.sent).toEqual([{ sessionId: "s1", text: backgroundText(T0, task) }]);
    expect(w.db.checksOf("s1")).toEqual([
      expect.objectContaining({ reason: "background_stuck", work_id: "w1", sent_at: T0 }),
    ]);
  });
});
