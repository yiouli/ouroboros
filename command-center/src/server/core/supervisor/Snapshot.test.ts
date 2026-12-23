import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveSessions } from "../chat/sessionStatus.ts";
import type { RunState } from "../runner/SessionRunner.ts";
import type { BackgroundFacts } from "./backgroundWork.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";
import {
  EMPTY_SNAPSHOT,
  obCommands,
  SnapshotCollector,
  type CollectorDeps,
  type ObCommands,
  type PullRequest,
  type SessionSource,
  waitingSessions,
  type TicketView,
  type WorkRecordJson,
  workRecordSchema,
} from "./Snapshot.ts";
import { Supervisor } from "./Supervisor.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const MINUTE = 60_000;
const T0 = new Date(2026, 10, 22, 14, 0).getTime();
const APP = { id: "p-app", dir: "/work/app", name: "app" };

const source = (over: Partial<SessionSource> = {}): SessionSource => ({
  projectId: APP.id,
  title: "Supervisor build",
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
  ticket: "GH-717",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  sessions: ["s1"],
  updated_at: new Date(T0 - 10 * MINUTE).toISOString(),
  ...over,
});

const ticket = (title = "Supervisor"): TicketView => ({
  id: "GH-717",
  title,
  url: "https://github.com/o/r/issues/717",
  state: "open",
  lastActivityAt: new Date(T0 - 5 * MINUTE).toISOString(),
  pullRequests: [],
});

const pr = (n: number, draft: boolean): PullRequest => ({
  url: `https://github.com/o/r/pull/${n}`,
  number: n,
  state: "open",
  draft,
  checks: "passing",
  reviewDecision: null,
  updatedAt: new Date(T0).toISOString(),
});

type FakeOb = ObCommands & { listCalls: string[]; showCalls: string[][]; prCalls: string[][] };
const fakeOb = (
  records: WorkRecordJson[] | Error,
  show: (ticket: string) => TicketView | Error = () => ticket(),
  prs: (refs: readonly string[]) => PullRequest[] | Error = () => [],
): FakeOb => {
  const ob: FakeOb = {
    listCalls: [],
    showCalls: [],
    prCalls: [],
    workList: (dir) => {
      ob.listCalls.push(dir);
      return records instanceof Error
        ? Promise.reject(records)
        : Promise.resolve(records.map((r) => workRecordSchema.parse(r)));
    },
    trackerShow: (dir, t) => {
      ob.showCalls.push([dir, t]);
      const v = show(t);
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
    },
    pullRequests: (dir, refs) => {
      ob.prCalls.push([dir, ...refs]);
      const v = prs(refs);
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
    },
  };
  return ob;
};

const live = (over: Partial<LiveSessions> = {}): LiveSessions => ({
  runner: () => null,
  terminal: new Map(),
  waiting: new Set(),
  cutOff: () => false,
  ...over,
});

const running = (startedAt: number): RunState => ({
  phase: "turn",
  origin: "chat",
  since: startedAt,
  startedAt,
});

const collector = (over: Partial<CollectorDeps> & { ob: ObCommands }, now = T0) =>
  new SnapshotCollector({
    runSessions: () => [{ sessionId: "s1", firstRunAt: T0 - 60 * MINUTE }],
    relaySessions: () => new Set(),
    sessions: (ids) =>
      Promise.resolve(
        new Map(ids.filter((id) => id === "s1" || id === "s2").map((id) => [id, source()])),
      ),
    projects: () => [APP],
    live: () => live(),
    lastMessage: () => "the last reply",
    now: () => now,
    ...over,
  });

describe("SnapshotCollector", () => {
  it("holds the sessions the run record holds, with what the command center computes for each", async () => {
    const ob = fakeOb([]);
    const snapshot = await collector({
      ob,
      live: () => live({ runner: (id) => (id === "s1" ? running(T0 - 30 * MINUTE) : null) }),
    }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.at).toBe(T0);
    expect(Object.keys(snapshot.sessions)).toEqual(["s1"]);
    expect(snapshot.sessions["s1"]).toEqual({
      id: "s1",
      projectDir: "/work/app",
      projectName: "app",
      folder: "/work/app",
      title: "Supervisor build",
      status: "working",
      process: "command_center",
      processStartedAt: T0 - 30 * MINUTE,
      processSeenAt: T0,
      lastEntryAt: T0 - MINUTE,
      lastMessage: null,
      usageResetsAt: null,
      firstRunAt: T0 - 60 * MINUTE,
      workId: null,
      origin: "command_center",
      waitingOn: null,
      turnOver: false,
      background: [],
    });
    expect(ob.listCalls).toEqual(["/work/app"]);
  });

  it("looks up every session the run record holds in one call", async () => {
    const calls: string[][] = [];
    const snapshot = await collector({
      ob: fakeOb([]),
      runSessions: () => [
        { sessionId: "s1", firstRunAt: T0 },
        { sessionId: "s2", firstRunAt: T0 },
        { sessionId: "gone", firstRunAt: T0 },
      ],
      sessions: (ids) => {
        calls.push([...ids]);
        return Promise.resolve(
          new Map(ids.filter((id) => id !== "gone").map((id) => [id, source()])),
        );
      },
    }).collect(EMPTY_SNAPSHOT);
    expect(calls).toEqual([["s1", "s2", "gone"]]);
    expect(Object.keys(snapshot.sessions)).toEqual(["s1", "s2"]);
  });

  it("leaves out sessions the run record doesn't hold, and the relays it started", async () => {
    const snapshot = await collector({
      ob: fakeOb([]),
      runSessions: () => [
        { sessionId: "s1", firstRunAt: T0 },
        { sessionId: "relay-1", firstRunAt: T0 },
      ],
      relaySessions: () => new Set(["relay-1"]),
      sessions: (ids) => Promise.resolve(new Map(ids.map((id) => [id, source({ title: id })]))),
    }).collect(EMPTY_SNAPSHOT);
    expect(Object.keys(snapshot.sessions)).toEqual(["s1"]);
  });

  it("takes the status the dashboard computes, whose process runs it, and the last message of one that waits", async () => {
    const snapshot = await collector({
      ob: fakeOb([]),
      runSessions: () => [
        { sessionId: "s1", firstRunAt: T0 },
        { sessionId: "s2", firstRunAt: T0 },
      ],
      live: () =>
        live({
          runner: (id) => (id === "s1" ? running(T0) : null),
          waiting: new Set(["s1"]),
          terminal: new Map([["s2", { state: "waiting", startedAt: T0 }]]),
        }),
    }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.sessions["s1"]).toMatchObject({
      status: "needs_approval",
      process: "command_center",
      lastMessage: "the last reply",
    });
    expect(snapshot.sessions["s2"]).toMatchObject({
      status: "waiting_for_input",
      process: "elsewhere",
      processStartedAt: null,
    });
  });

  it("keeps when a process last ran a session that none runs now", async () => {
    const prev = await collector(
      { ob: fakeOb([]), live: () => live({ runner: () => running(T0 - MINUTE) }) },
      T0,
    ).collect(EMPTY_SNAPSHOT);
    const next = await collector({ ob: fakeOb([]) }, T0 + 5 * MINUTE).collect(prev);
    expect(next.sessions["s1"]).toMatchObject({ process: null, processSeenAt: T0, status: "idle" });
  });

  it("links a session to the work in progress that lists it and changed last", async () => {
    const snapshot = await collector({
      ob: fakeOb([
        record({ id: "old", updated_at: new Date(T0 - 50 * MINUTE).toISOString() }),
        record({ id: "new", updated_at: new Date(T0 - 5 * MINUTE).toISOString() }),
        record({ id: "done", stage: "delivered", updated_at: new Date(T0).toISOString() }),
        record({ id: "other", sessions: ["s9"] }),
      ]),
    }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.sessions["s1"]?.workId).toBe("new");
    // A finished record the last snapshot never held is not followed; one in progress is, whoever its sessions are.
    expect(Object.keys(snapshot.work).toSorted()).toEqual(["new", "old", "other"]);
    expect(snapshot.work["new"]).toMatchObject({
      projectDir: "/work/app",
      stage: "building",
      updatedAt: T0 - 5 * MINUTE,
      sessions: ["s1"],
    });
  });

  it("reads each build's requirements, designs, criteria, tasks and blockers", async () => {
    const fields = {
      requirements: "Totals print with two decimals",
      designs: [{ title: "Receipts", url: "https://github.com/o/r/blob/b/docs/r.md" }],
      criteria: [{ text: "12.5 prints as 12.50", status: "passed" as const }],
      tasks: [{ title: "Format totals", state: "verifying" as const }],
      blockers: [
        { needs: "Staging access", opened_at: new Date(T0).toISOString(), cleared_at: null },
      ],
    };
    const snapshot = await collector({ ob: fakeOb([record(fields)]) }).collect(EMPTY_SNAPSHOT);
    expect(snapshot.work["w1"]).toMatchObject(fields);
  });

  it("marks each pull request when it first shows open and not a draft, or merged, and keeps the marks", async () => {
    const URLS = ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"];
    let prs = [pr(1, true)];
    const ob = fakeOb(
      [record({ prs: URLS })],
      () => ticket(),
      () => prs,
    );
    const first = await collector({ ob }).collect(EMPTY_SNAPSHOT);
    expect(first.work["w1"]?.readyPrs).toEqual([]);
    prs = [pr(1, false), { ...pr(2, true), state: "merged" }];
    const second = await collector({ ob }, T0 + 6 * MINUTE).collect(first);
    expect(second.work["w1"]?.readyPrs).toEqual(URLS);
    expect(ob.prCalls.at(-1)).toEqual(["/work/app", ...URLS]);
  });

  it("reads a build's pull requests with no ticket, and reads nothing for a finished build", async () => {
    const URL = "https://github.com/o/r/pull/3";
    const ob = fakeOb(
      [
        record({ ticket: undefined, prs: [URL] }),
        record({ id: "w2", stage: "delivered", prs: [URL] }),
      ],
      () => ticket(),
      () => [pr(3, false)],
    );
    const snapshot = await collector({ ob }).collect(EMPTY_SNAPSHOT);
    expect(ob.showCalls).toEqual([]);
    expect(ob.prCalls).toEqual([["/work/app", URL]]);
    expect(snapshot.work["w1"]).toMatchObject({ ticketView: null, pullRequests: [pr(3, false)] });
  });

  it("keeps every work record in progress, whoever its sessions are, and reads each ticket", async () => {
    const ob = fakeOb([
      record({ id: "terminal-work", sessions: ["s9"], ticket: "GH-1" }),
      record({ id: "older-work", sessions: [], ticket: "GH-2" }),
      record({ id: "relay-work", sessions: ["relay-1"], ticket: "GH-3" }),
    ]);
    const snapshot = await collector({
      ob,
      runSessions: () => [
        { sessionId: "s1", firstRunAt: T0 },
        { sessionId: "relay-1", firstRunAt: T0 },
      ],
      relaySessions: () => new Set(["relay-1"]),
    }).collect(EMPTY_SNAPSHOT);
    expect(Object.keys(snapshot.work).toSorted()).toEqual([
      "older-work",
      "relay-work",
      "terminal-work",
    ]);
    // The index holds no s9, so the snapshot holds the record without it.
    expect(Object.keys(snapshot.sessions)).toEqual(["s1"]);
    expect(ob.showCalls.map((c) => c[1] ?? "").toSorted((x, y) => x.localeCompare(y))).toEqual([
      "GH-1",
      "GH-2",
      "GH-3",
    ]);
  });

  it("keeps a project's builds as they were when ob fails for it once, so nothing is raised or closed again", async () => {
    const first = await collector({ ob: fakeOb([record({ stage: "designing" })]) }, T0).collect(
      EMPTY_SNAPSHOT,
    );
    const failed = await collector({ ob: fakeOb(new Error("ob: busy")) }, T0 + MINUTE).collect(
      first,
    );
    expect(failed.work["w1"]).toEqual(first.work["w1"]);
    expect(failed.sessions["s1"]?.workId).toBe("w1");
    expect(failed.obErrors).toEqual({ "/work/app": "ob: busy" });
  });

  it("keeps the furthest stage a build reached, and whether a read of its pull requests ever worked", async () => {
    const URL = "https://github.com/o/r/pull/1";
    const failing = fakeOb(
      [record({ stage: "building", prs: [URL] })],
      () => ticket(),
      () => new Error("gh: HTTP 502"),
    );
    const first = await collector({ ob: failing }, T0).collect(EMPTY_SNAPSHOT);
    expect(first.work["w1"]).toMatchObject({ reached: "building", prsRead: false });
    const back = fakeOb(
      [record({ stage: "designing", prs: [URL], updated_at: new Date(T0).toISOString() })],
      () => ticket(),
      () => [pr(1, false)],
    );
    const second = await collector({ ob: back }, T0 + 6 * MINUTE).collect(first);
    expect(second.work["w1"]).toMatchObject({
      stage: "designing",
      reached: "building",
      prsRead: true,
    });
  });

  it("reports sessions alone when ob fails", async () => {
    const snapshot = await collector({ ob: fakeOb(new Error("spawn ob ENOENT")) }).collect(
      EMPTY_SNAPSHOT,
    );
    expect(snapshot.work).toEqual({});
    expect(snapshot.obErrors).toEqual({ "/work/app": "spawn ob ENOENT" });
    expect(snapshot.sessions["s1"]?.workId).toBeNull();
  });

  it("reads a ticket at once, then at most every 5 minutes, or at once when its record changed", async () => {
    const ob = fakeOb([record()]);
    const first = await collector({ ob }, T0).collect(EMPTY_SNAPSHOT);
    expect(ob.showCalls).toEqual([["/work/app", "GH-717"]]);
    expect(first.work["w1"]).toMatchObject({ ticketView: ticket(), ticketReadAt: T0 });
    const soon = await collector({ ob }, T0 + 4 * MINUTE).collect(first);
    expect(ob.showCalls).toHaveLength(1);
    expect(soon.work["w1"]?.ticketView).toEqual(ticket());
    const changed = fakeOb([record({ updated_at: new Date(T0 + 3 * MINUTE).toISOString() })]);
    await collector({ ob: changed }, T0 + 4 * MINUTE).collect(soon);
    expect(changed.showCalls).toHaveLength(1);
    await collector({ ob }, T0 + 5 * MINUTE).collect(soon);
    expect(ob.showCalls).toHaveLength(2);
  });

  it("keeps the last ticket view when the tracker can't be read", async () => {
    const first = await collector({ ob: fakeOb([record()]) }, T0).collect(EMPTY_SNAPSHOT);
    const failing = fakeOb([record()], () => new Error("gh: HTTP 502"));
    const next = await collector({ ob: failing }, T0 + 6 * MINUTE).collect(first);
    expect(next.work["w1"]).toMatchObject({ ticketView: ticket(), trackerError: "gh: HTTP 502" });
  });
});

describe("obCommands", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "cc-supervisor-ob-"));

  it("runs `ob work list --json --all`, `ob tracker show <ticket> --json` and `ob tracker prs <refs> --json` in the project's folder", async () => {
    const bin = dir();
    const log = join(bin, "calls.log");
    const fake = join(bin, "ob");
    writeFileSync(
      fake,
      `#!/bin/sh
echo "$PWD $*" >> ${log}
if [ "$1" = work ]; then echo '[{"id":"w1","sessions":["s1"],"stage":"building","requirements":"","designs":[],"criteria":[],"tasks":[],"prs":[],"blockers":[],"updated_at":"2026-11-22T10:00:00.000Z"}]'; exit 0; fi
if [ "$2" = prs ]; then echo '[]'; exit 0; fi
echo '{"id":"GH-1","title":"T","url":"u","state":"open","lastActivityAt":"2026-11-22T10:00:00.000Z","pullRequests":[]}'
`,
    );
    chmodSync(fake, 0o755);
    const project = dir();
    const ob = obCommands(() => fake, {});
    await expect(ob.workList(project)).resolves.toEqual([
      expect.objectContaining({ id: "w1", sessions: ["s1"], stage: "building" }),
    ]);
    await expect(ob.trackerShow(project, "GH-1")).resolves.toMatchObject({
      id: "GH-1",
      state: "open",
    });
    await expect(ob.pullRequests(project, ["#2", "#3"])).resolves.toEqual([]);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      `${project} work list --json --all`,
      `${project} tracker show GH-1 --json`,
      `${project} tracker prs #2,#3 --json`,
    ]);
  });

  it("rejects when ob is missing, fails or prints something else", async () => {
    const project = dir();
    await expect(
      obCommands(() => join(project, "no-such-ob"), {}).workList(project),
    ).rejects.toThrow(/ENOENT/);
    const bad = join(project, "ob");
    writeFileSync(bad, "#!/bin/sh\necho 'not json'\n");
    chmodSync(bad, 0o755);
    await expect(obCommands(() => bad, {}).workList(project)).rejects.toThrow(
      "ob work list printed no JSON",
    );
  });
});

describe("Supervisor", () => {
  const dbs: SupervisorDb[] = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
  });

  it("compares its first snapshot after a restart with the one stored, and stores the new one", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-supervisor-")), "supervisor.db");
    const deps = (runner: LiveSessions["runner"], waiting: string[], now: number) => {
      const db = SupervisorDb.open(file);
      dbs.push(db);
      const logged: string[] = [];
      const supervisor = new Supervisor({
        collector: collector(
          { ob: fakeOb([]), live: () => live({ runner, waiting: new Set(waiting) }) },
          now,
        ),
        db,
        settings: () => ({ ...DEFAULT_SETTINGS, morningSummary: "off" }),
        log: { info: (m) => logged.push(m), warn: (m) => logged.push(m) },
      });
      return { db, supervisor, logged };
    };
    const before = deps(() => running(T0 - MINUTE), [], T0);
    await before.supervisor.tick();
    before.db.close();
    dbs.splice(0);
    // The service was down while the session started waiting for an approval.
    const after = deps(() => running(T0 - MINUTE), ["s1"], T0 + 10 * MINUTE);
    const events = await after.supervisor.tick();
    expect(events).toEqual([
      {
        kind: "blocker",
        key: "session:s1",
        cause: "waiting",
        lastMessage: "the last reply",
      },
    ]);
    expect(after.logged).toContain("[Supervisor] blocker session:s1 cause=waiting");
    expect(after.db.loadSnapshot()?.sessions["s1"]?.status).toBe("needs_approval");
    expect(await after.supervisor.tick()).toEqual([]);
  });

  it("reads enabled at every snapshot, so turning it off or on applies without a restart", async () => {
    const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-supervisor-")), "s.db"));
    dbs.push(db);
    let enabled = false;
    let collected = 0;
    const inner = collector({
      ob: fakeOb([]),
      live: () => live({ runner: () => running(T0 - 20 * MINUTE) }),
    });
    const supervisor = new Supervisor({
      collector: {
        collect: (prev) => {
          collected += 1;
          return inner.collect(prev);
        },
      },
      db,
      settings: () => ({ ...DEFAULT_SETTINGS, morningSummary: "off", enabled }),
      log: { info: () => {}, warn: () => {} },
    });
    expect(await supervisor.tick()).toEqual([]);
    expect(collected).toBe(0);
    enabled = true;
    expect(await supervisor.tick()).toEqual([{ kind: "no_record", sessionId: "s1" }]);
    expect(collected).toBe(1);
    enabled = false;
    expect(await supervisor.tick()).toEqual([]);
    expect(collected).toBe(1);
  });

  it("skips a stored check whose reason it doesn't know", () => {
    const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-supervisor-")), "s.db"));
    dbs.push(db);
    db.addCheck({ sessionId: "s1", workId: null, reason: "no_record", text: "", dueAt: T0 });
    db.addCheck({
      sessionId: "s1",
      workId: null,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a reason only a later release writes
      reason: "from_a_later_release" as "no_record",
      text: "",
      dueAt: T0,
    });
    expect(db.checksOf("s1").map((c) => c.reason)).toEqual(["no_record"]);
  });

  it("records the checks it raises, so a missing work record is asked once", async () => {
    const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-supervisor-")), "s.db"));
    dbs.push(db);
    const supervisor = new Supervisor({
      collector: collector({
        ob: fakeOb([]),
        live: () => live({ runner: () => running(T0 - 20 * MINUTE) }),
      }),
      db,
      settings: () => ({ ...DEFAULT_SETTINGS, morningSummary: "off" }),
      log: { info: () => {}, warn: () => {} },
    });
    expect(await supervisor.tick()).toEqual([{ kind: "no_record", sessionId: "s1" }]);
    expect(db.checksOf("s1")).toMatchObject([{ reason: "no_record", sent_at: null, due_at: T0 }]);
    expect(await supervisor.tick()).toEqual([]);
  });
});

describe("a session whose turn ended with background work open (GH-98)", () => {
  const b1 = { id: "b1", command: "sleep 600", startedAt: T0 - 5 * MINUTE };
  const old = { id: "b0", command: "sleep 600", startedAt: T0 - 90 * MINUTE };
  const blocker = {
    needs: "Pick the database",
    opened_at: new Date(T0 - MINUTE).toISOString(),
    cleared_at: null,
  };
  const collect = async (state: BackgroundFacts["state"], blockers: (typeof blocker)[] = []) => {
    const read: string[] = [];
    const snapshot = await collector({
      ob: fakeOb([record({ blockers })]),
      sessions: (ids) =>
        Promise.resolve(
          new Map(
            ids.map((id) => [
              id,
              source({ backgroundSinceMs: b1.startedAt, backgroundTasks: [old, b1] }),
            ]),
          ),
        ),
      live: () =>
        live({ runner: () => ({ ...running(T0 - 30 * MINUTE), phase: "idle" }) }),
      background: (tasks, _before, now) => {
        read.push(...tasks.map((t) => t.id));
        return Promise.resolve(tasks.map((t) => ({ ...t, state, since: now, used: null })));
      },
    }).collect(EMPTY_SNAPSHOT);
    // The task an earlier process started ended with it.
    expect(read).toEqual(["b1"]);
    expect(snapshot.sessions["s1"]?.turnOver).toBe(true);
    return [snapshot.sessions["s1"]?.status, [...waitingSessions(snapshot)]];
  };

  it("works while its command does, or while nothing tells what the task does", async () => {
    for (const state of ["running", "timed", "quiet", "unknown"] as const)
      expect(await collect(state)).toEqual(["working", []]);
  });

  it("waits when its command can't end or is gone", async () => {
    expect(await collect("stuck")).toEqual(["waiting_for_input", ["s1"]]);
    expect(await collect("gone")).toEqual(["waiting_for_input", ["s1"]]);
  });

  it("waits when its build has a blocker open, whatever its command does", async () => {
    expect(await collect("running", [blocker])).toEqual(["waiting_for_input", ["s1"]]);
  });
});
