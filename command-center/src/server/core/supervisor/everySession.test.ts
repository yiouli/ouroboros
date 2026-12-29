import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveSessions } from "../chat/sessionStatus.ts";
import { diff, pieces, sessionOf } from "./events.ts";
import { stillOpen } from "./Reports.ts";
import { DEFAULT_SETTINGS, type SupervisorSettings } from "./settings.ts";
import {
  EMPTY_SNAPSHOT,
  lastAskIn,
  SnapshotCollector,
  type CollectorDeps,
  type ObCommands,
  type SessionFacts,
  type SessionSource,
  type Snapshot,
  type TicketView,
  type WorkFacts,
  type WorkRecordJson,
  workRecordSchema,
} from "./Snapshot.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

// The supervisor follows every ob session, not only the command center's.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = new Date(2026, 10, 29, 14, 0).getTime();
const APP = { id: "p-app", dir: "/work/app", name: "app" };

const source = (over: Partial<SessionSource> = {}): SessionSource => ({
  projectId: APP.id,
  title: "Terminal build",
  cwd: "/work/app",
  filePath: "/nowhere/s.jsonl",
  fileMtimeMs: T0 - MINUTE,
  lastEntryKind: "assistant_end",
  backgroundSinceMs: null,
  backgroundTasks: [],
  usageLimit: null,
  ...over,
});

const record = (over: Partial<WorkRecordJson> = {}): WorkRecordJson => ({
  id: "w1",
  ticket: "GH-900",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  sessions: ["t1"],
  updated_at: new Date(T0 - 5 * MINUTE).toISOString(),
  ...over,
});

const ticket = (): TicketView => ({
  id: "GH-900",
  title: "Terminal work",
  url: "https://github.com/o/r/issues/900",
  state: "open",
  lastActivityAt: new Date(T0 - 5 * MINUTE).toISOString(),
  pullRequests: [],
});

const fakeOb = (records: WorkRecordJson[]): ObCommands => ({
  workList: () => Promise.resolve(records.map((r) => workRecordSchema.parse(r))),
  trackerShow: () => Promise.resolve(ticket()),
  pullRequests: () => Promise.resolve([]),
});

const live = (over: Partial<LiveSessions> = {}): LiveSessions => ({
  runner: () => null,
  terminal: new Map(),
  waiting: new Set(),
  cutOff: () => false,
  ...over,
});

const collector = (over: Partial<CollectorDeps> & { ob: ObCommands }, now = T0) =>
  new SnapshotCollector({
    runSessions: () => [{ sessionId: "s1", firstRunAt: T0 - HOUR }],
    relaySessions: () => new Set(),
    sessions: (ids) =>
      Promise.resolve(
        new Map(ids.filter((id) => id !== "gone").map((id) => [id, source({ title: id })])),
      ),
    projects: () => [APP],
    live: () => live(),
    lastMessage: () => "the last reply",
    lastAsk: () => null,
    now: () => now,
    ...over,
  });

const session = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  id: "t1",
  projectDir: "/work/app",
  projectName: "app",
  folder: "/work/app",
  title: "Terminal build",
  status: "working",
  process: "elsewhere",
  processStartedAt: null,
  processSeenAt: T0,
  lastEntryAt: T0 - 3 * HOUR,
  lastMessage: null,
  usageResetsAt: null,
  firstRunAt: T0 - 5 * HOUR,
  workId: "w1",
  origin: "work_record",
  waitingOn: null,
  ...over,
});

const work = (over: Partial<WorkFacts> = {}): WorkFacts => ({
  id: "w1",
  projectDir: "/work/app",
  ticket: "GH-900",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  updatedAt: T0 - 3 * HOUR,
  sessions: ["t1"],
  ticketView: null,
  pullRequests: [],
  ticketReadAt: null,
  ticketReadFor: null,
  trackerError: null,
  readyPrs: [],
  prsRead: true,
  reached: "building",
  ...over,
});

const snap = (at: number, sessions: SessionFacts[], works: WorkFacts[] = []): Snapshot => ({
  at,
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  work: Object.fromEntries(works.map((w) => [w.id, w])),
  obErrors: {},
});

const settings = (over: Partial<SupervisorSettings> = {}): SupervisorSettings => ({
  ...DEFAULT_SETTINGS,
  morningSummary: "off",
  ...over,
});

const dbs: SupervisorDb[] = [];
const openDb = () => {
  const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-every-")), "supervisor.db"));
  dbs.push(db);
  return db;
};
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

describe("the snapshot follows every ob session", () => {
  it("holds a session only a work record lists, marked as found through the work record", async () => {
    const snapshot = await collector({ ob: fakeOb([record()]) }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.sessions.t1?.origin).toBe("work_record");
    expect(snapshot.sessions.s1?.origin).toBe("command_center");
    expect(snapshot.sessions.t1?.workId).toBe("w1");
  });

  it("leaves out a session no work record lists and the run record doesn't hold, and one the index lacks", async () => {
    const snapshot = await collector({
      ob: fakeOb([record({ sessions: ["gone"] })]),
      sessions: (ids) =>
        Promise.resolve(
          new Map(
            [...ids, "stray"]
              .filter((id) => id !== "gone")
              .map((id) => [id, source({ title: id })]),
          ),
        ),
    }).collect(EMPTY_SNAPSHOT);
    expect(Object.keys(snapshot.sessions).toSorted()).toEqual(["s1"]);
    expect(Object.keys(snapshot.work)).toEqual(["w1"]);
  });

  it("keeps a record that finished for a day, so the next morning summary finds it, then drops it", async () => {
    const delivered = record({ stage: "delivered", updated_at: new Date(T0).toISOString() });
    const first = await collector({ ob: fakeOb([record()]) }).collect(EMPTY_SNAPSHOT);
    const done = await collector({ ob: fakeOb([delivered]) }, T0 + MINUTE).collect(first);
    expect(done.work.w1?.stage).toBe("delivered");
    const morning = await collector({ ob: fakeOb([delivered]) }, T0 + 18 * HOUR).collect(done);
    expect(morning.work.w1?.stage).toBe("delivered");
    const after = await collector({ ob: fakeOb([delivered]) }, T0 + 24 * HOUR).collect(morning);
    expect(after.work.w1).toBeUndefined();
  });

  it("takes what a runner session waits on from its open request", async () => {
    const snapshot = await collector({
      ob: fakeOb([]),
      live: () =>
        live({
          runner: (id) =>
            id === "s1" ? { phase: "turn", origin: "chat", since: T0, startedAt: T0 } : null,
          waiting: new Set(["s1"]),
          request: (id) =>
            id === "s1"
              ? {
                  kind: "question",
                  questions: [
                    {
                      question: "Which store?",
                      header: "Store",
                      multiSelect: false,
                      options: [
                        { label: "Postgres", description: "" },
                        { label: "SQLite", description: "" },
                      ],
                    },
                  ],
                }
              : null,
        }),
    }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.sessions.s1?.waitingOn).toBe("Which store? (Postgres / SQLite)");
  });

  it("takes what a terminal session waits on from its transcript's last tool call", async () => {
    const snapshot = await collector({
      ob: fakeOb([record()]),
      live: () => live({ terminal: new Map([["t1", { state: "waiting", startedAt: T0 - HOUR }]]) }),
      lastAsk: (path) => (path === "/nowhere/s.jsonl" ? "Run `rm -rf build`? (Bash)" : null),
    }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.sessions.t1?.waitingOn).toBe("Run `rm -rf build`? (Bash)");
  });
});

describe("lastAskIn", () => {
  const write = (lines: unknown[]) => {
    const path = join(mkdtempSync(join(tmpdir(), "cc-ask-")), "t.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return path;
  };

  it("reads an AskUserQuestion's questions and options from the last message line", () => {
    const path = write([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Ship it?",
                    header: "Ship",
                    multiSelect: false,
                    options: [
                      { label: "Yes", description: "" },
                      { label: "No", description: "" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
      { type: "file-history-snapshot", snapshot: {} },
    ]);
    expect(lastAskIn(path)).toBe("Ship it? (Yes / No)");
  });

  it("reads a permission prompt's tool and command, and nothing when the last message is a reply", () => {
    const tool = write([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "rm -rf build" } }],
        },
      },
    ]);
    expect(lastAskIn(tool)).toBe("Bash: rm -rf build");
    const reply = write([
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
      },
    ]);
    expect(lastAskIn(reply)).toBeNull();
  });
});

describe("events for sessions the supervisor can't nudge", () => {
  it("opens a thread for a terminal build new to the snapshot and sends the understanding it recorded", () => {
    const db = openDb();
    const prev = snap(T0, []);
    const next = snap(
      T0 + MINUTE,
      [session({ lastEntryAt: T0 })],
      [
        work({
          stage: "setting_criteria",
          reached: "setting_criteria",
          requirements: "What must be true",
        }),
      ],
    );
    const events = diff(prev, next, T0 + MINUTE, settings(), db);
    expect(events).toContainEqual({ kind: "root", key: "work:w1" });
    expect(events).toContainEqual({
      kind: "recorded",
      key: "work:w1",
      what: "understanding",
      link: null,
    });
  });

  it("raises a stop to nudge, not outside, when a session only a work record lists stops (SV-R26)", () => {
    const db = openDb();
    const stoppedAt = T0 - HOUR;
    const was = session({ status: "working", process: "elsewhere", processSeenAt: T0 - MINUTE });
    const now = session({ status: "idle", process: null, processSeenAt: stoppedAt });
    const prev = snap(T0 - MINUTE, [was], [work()]);
    const next = snap(T0, [now], [work()]);
    const events = diff(prev, next, T0, settings(), db);
    expect(events).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "t1" }]);
  });

  it("raises a no-movement check for a session another program runs that stalled, which is sent as a message between sessions (SV-R53)", () => {
    const db = openDb();
    const s = session({ lastEntryAt: T0 - 3 * HOUR });
    expect(
      diff(snap(T0 - MINUTE, [s], [work()]), snap(T0, [s], [work()]), T0, settings(), db),
    ).toEqual([expect.objectContaining({ kind: "no_movement", sessionId: s.id })]);
  });

  it("raises nothing for a session another program runs whose transcript moved within the stall hours", () => {
    const db = openDb();
    const s = session({ lastEntryAt: T0 - 10 * MINUTE });
    expect(
      diff(snap(T0 - MINUTE, [s], [work()]), snap(T0, [s], [work()]), T0, settings(), db),
    ).toEqual([]);
  });

  it("raises a waiting blocker for a terminal session that waits on a question, and its build stops on the owner (GH-38)", () => {
    const db = openDb();
    const was = session({ lastEntryAt: T0 - MINUTE });
    const asking = session({
      lastEntryAt: T0,
      status: "waiting_for_input",
      waitingOn: "Ship it? (Yes / No)",
    });
    const events = diff(
      snap(T0 - MINUTE, [was], [work()]),
      snap(T0, [asking], [work()]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([
      {
        kind: "blocker",
        key: "work:w1",
        cause: "waiting",
        lastMessage: "Ship it? (Yes / No)",
      },
      { kind: "halted", key: "work:w1", at: T0 },
    ]);
  });

  it("never asks a session only a work record lists to record its work", () => {
    const db = openDb();
    const s = session({
      workId: null,
      process: "command_center",
      lastEntryAt: T0,
      firstRunAt: T0 - HOUR,
    });
    const events = diff(snap(T0 - MINUTE, [s]), snap(T0, [s]), T0, settings(), db);
    expect(events.filter((e) => e.kind === "no_record")).toEqual([]);
  });
});

describe("reports and replies for sessions the supervisor can't nudge", () => {
  it("no longer stands by an outside item an earlier release sent, so it closes and leaves the morning summary (GH-1042)", () => {
    const piece = pieces(snap(T0, [session()], [work()])).get("work:w1");
    expect(stillOpen(piece, "blocker:outside")).toBe(false);
  });

  it("passes the owner's words to a session the command center started, when the work has one too", () => {
    const terminal = session({ lastEntryAt: T0 });
    const own = session({
      id: "s1",
      origin: "command_center",
      process: "command_center",
      lastEntryAt: T0 - HOUR,
    });
    const piece = pieces(snap(T0, [terminal, own], [work({ sessions: ["t1", "s1"] })])).get(
      "work:w1",
    );
    expect(piece === undefined ? undefined : sessionOf(piece)?.id).toBe("s1");
  });

  it("keeps the terminal session that waits on the owner, so the owner's words go to the session asking", () => {
    const asking = session({ lastEntryAt: T0 - HOUR, status: "waiting_for_input" });
    const own = session({
      id: "s1",
      origin: "command_center",
      process: "command_center",
      lastEntryAt: T0,
    });
    const piece = pieces(snap(T0, [asking, own], [work({ sessions: ["t1", "s1"] })])).get(
      "work:w1",
    );
    expect(piece === undefined ? undefined : sessionOf(piece)?.id).toBe("t1");
  });
});
