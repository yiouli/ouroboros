import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BackgroundFacts } from "./backgroundWork.ts";
import { diff, type SupervisorEvent } from "./events.ts";
import { DEFAULT_SETTINGS, type SupervisorSettings } from "./settings.ts";
import {
  type Blocker,
  blockerPrRefs,
  type PullRequest,
  readyPrsOf,
  type SessionFacts,
  type Snapshot,
  type TicketView,
  type WorkFacts,
} from "./Snapshot.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = new Date(2026, 10, 22, 14, 0).getTime();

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
  updatedAt: T0 - 10 * MINUTE,
  sessions: ["s1"],
  ticketView: null,
  pullRequests: [],
  ticketReadAt: null,
  ticketReadFor: null,
  trackerError: null,
  readyPrs: [],
  prsRead: true,
  ...over,
  reached: over.reached ?? over.stage ?? "building",
});

const snap = (
  at: number,
  sessions: SessionFacts[],
  works: WorkFacts[] = [],
  obErrors: Record<string, string> = {},
): Snapshot => ({
  at,
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  work: Object.fromEntries(works.map((w) => [w.id, w])),
  obErrors,
});

const settings = (over: Partial<SupervisorSettings> = {}): SupervisorSettings => ({
  ...DEFAULT_SETTINGS,
  morningSummary: "off",
  ...over,
});

const dbs: SupervisorDb[] = [];
const openDb = () => {
  const db = SupervisorDb.open(
    join(mkdtempSync(join(tmpdir(), "cc-supervisor-")), "supervisor.db"),
  );
  dbs.push(db);
  return db;
};
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const kinds = (events: SupervisorEvent[]) => events.map((e) => e.kind);
const only = <K extends SupervisorEvent["kind"]>(events: SupervisorEvent[], kind: K) =>
  events.filter((e): e is Extract<SupervisorEvent, { kind: K }> => e.kind === kind);
const ISO = (t: number) => new Date(t).toISOString();
const blocker = (over: Partial<Blocker> = {}): Blocker => ({
  needs: "Read access to the staging database",
  opened_at: ISO(T0 - MINUTE),
  cleared_at: null,
  ...over,
});
/** The blocker the supervisor records when its nudges don't get a session going (GH-38). */
const manualDive = (over: Partial<Blocker> = {}): Blocker =>
  blocker({ needs: "Dive in and send continue", by: "supervisor", ...over });
const PR = "https://github.com/acme/app/pull/731";
const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  url: PR,
  number: 731,
  state: "open",
  draft: false,
  checks: "passing",
  reviewDecision: null,
  updatedAt: ISO(T0 - 20 * MINUTE),
  ...over,
});
const ticket = (pullRequests: TicketView["pullRequests"]): TicketView => ({
  id: "GH-717",
  title: "Supervisor for the command center's sessions",
  url: "https://github.com/acme/app/issues/717",
  state: "open",
  lastActivityAt: ISO(T0 - HOUR),
  pullRequests,
});
/** Every snapshot's record is already in this release's shape. */
const sdlc = (over: Partial<WorkFacts> = {}): Partial<WorkFacts> => over;
/** The next snapshot's record, with the pull requests that went ready marked as the collector marks them. */
const after = (was: WorkFacts, over: Partial<WorkFacts>): WorkFacts => {
  const w = work(over);
  return { ...w, readyPrs: readyPrsOf(was, w) };
};

describe("recorded blockers (supervisor design, Events)", () => {
  it("raises Blocker to clear for a blocker the build opened, once, and closes it when it clears", () => {
    const db = openDb();
    const open = work({ blockers: [blocker()] });
    const events = diff(
      snap(T0 - MINUTE, [session()], [work()]),
      snap(T0, [session()], [open]),
      T0,
      settings(),
      db,
    );
    expect(only(events, "need")).toEqual([{ kind: "need", key: "work:w1", blocker: blocker() }]);
    expect(only(events, "blocker")).toEqual([]);
    expect(
      kinds(
        diff(
          snap(T0, [session()], [open]),
          snap(T0 + MINUTE, [session()], [open]),
          T0 + MINUTE,
          settings(),
          db,
        ),
      ),
    ).not.toContain("need");
    const cleared = work({ blockers: [blocker({ cleared_at: ISO(T0 + MINUTE) })] });
    expect(
      only(
        diff(
          snap(T0, [session()], [open]),
          snap(T0 + 2 * MINUTE, [session()], [cleared]),
          T0 + 2 * MINUTE,
          settings(),
          db,
        ),
        "closed",
      ),
    ).toEqual([
      { kind: "closed", key: "work:w1", cause: `need:${ISO(T0 - MINUTE)}:${blocker().needs}` },
    ]);
  });

  it("gives two blockers opened in one update a message each, and closes only the one that clears", () => {
    const db = openDb();
    const a = blocker();
    const b = blocker({ needs: "A Slack bot token" });
    const both = work({ blockers: [a, b] });
    expect(
      only(
        diff(
          snap(T0 - MINUTE, [session()], [work()]),
          snap(T0, [session()], [both]),
          T0,
          settings(),
          db,
        ),
        "need",
      ),
    ).toHaveLength(2);
    const one = work({ blockers: [a, { ...b, cleared_at: ISO(T0) }] });
    expect(
      only(
        diff(
          snap(T0, [session()], [both]),
          snap(T0 + MINUTE, [session()], [one]),
          T0 + MINUTE,
          settings(),
          db,
        ),
        "closed",
      ),
    ).toEqual([{ kind: "closed", key: "work:w1", cause: `need:${b.opened_at}:${b.needs}` }]);
  });

  it("raises nothing for a blocker whose message already went out, as after a restart", () => {
    const db = openDb();
    db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: "1.1",
      cause: `need:${ISO(T0 - MINUTE)}:${blocker().needs}`,
      sentAt: T0,
    });
    const events = diff(
      snap(T0 - MINUTE, [session()], [work()]),
      snap(T0, [session()], [work({ blockers: [blocker()] })]),
      T0,
      settings(),
      db,
    );
    expect(kinds(events)).not.toContain("need");
  });
});

describe("pull request ready (supervisor design, Events)", () => {
  it("raises Pull request ready for your review once when one of the build's pull requests goes from draft to ready", () => {
    const db = openDb();
    const was = work({ prs: [PR], pullRequests: [pr({ draft: true })] });
    const ready = after(was, { prs: [PR], pullRequests: [pr()] });
    expect(
      only(
        diff(
          snap(T0 - MINUTE, [session()], [was]),
          snap(T0, [session()], [ready]),
          T0,
          settings(),
          db,
        ),
        "review",
      ),
    ).toEqual([{ kind: "review", key: "work:w1", url: PR }]);
    const still = after(ready, { prs: [PR], pullRequests: [pr()] });
    expect(
      kinds(
        diff(
          snap(T0, [session()], [ready]),
          snap(T0 + MINUTE, [session()], [still]),
          T0 + MINUTE,
          settings(),
          db,
        ),
      ),
    ).not.toContain("review");
  });

  it("raises nothing for pull requests found ready by the first read that worked, after one that failed", () => {
    const db = openDb();
    const unread = work({ prs: [PR], pullRequests: [], prsRead: false });
    const read = after(unread, { prs: [PR], pullRequests: [pr()] });
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [session()], [unread]),
          snap(T0, [session()], [read]),
          T0,
          settings(),
          db,
        ),
      ),
    ).not.toContain("review");
  });

  it("matches pull requests as GitHub names them, whatever URL the build wrote", () => {
    const db = openDb();
    const was = work({ prs: [`${PR}/`], pullRequests: [pr()] });
    const now = work({ prs: [`${PR}/`], pullRequests: [pr({ state: "merged" })] });
    expect(
      only(
        diff(
          snap(T0 - MINUTE, [session()], [was]),
          snap(T0, [session()], [now]),
          T0,
          settings(),
          db,
        ),
        "milestone",
      ).map((e) => [e.milestone, e.link]),
    ).toEqual([[7, PR]]);
  });

  it("raises nothing for a draft, nor for pull requests a build already had when the supervisor first saw it", () => {
    const db = openDb();
    const draft = work({ prs: [PR], pullRequests: [pr({ draft: true })] });
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [session()], [work()]),
          snap(
            T0,
            [session()],
            [after(work(), { prs: [PR], pullRequests: [pr({ draft: true })] })],
          ),
          T0,
          settings(),
          db,
        ),
      ),
    ).not.toContain("review");
    const seen = after(draft, { prs: [PR], pullRequests: [pr()] });
    expect(
      kinds(
        diff(snap(T0 - MINUTE, [session()], []), snap(T0, [session()], [seen]), T0, settings(), db),
      ),
    ).not.toContain("review");
  });
});

describe("blockers (supervisor design, Events)", () => {
  it("raises Blocker to clear when a terminal's session waits on a prompt and its build records no open blocker", () => {
    const db = openDb();
    const prev = snap(
      T0 - MINUTE,
      [session({ process: "elsewhere", origin: "work_record" })],
      [work(sdlc())],
    );
    const next = snap(
      T0,
      [session({ process: "elsewhere", origin: "work_record", waitingOn: "May I push?" })],
      [work(sdlc())],
    );
    expect(only(diff(prev, next, T0, settings(), db), "blocker")).toEqual([
      {
        kind: "blocker",
        key: "work:w1",
        cause: "waiting",
        lastMessage: "May I push?",
      },
    ]);
    const withNeed = snap(
      T0,
      [session({ process: "elsewhere", origin: "work_record", waitingOn: "May I push?" })],
      [work({ blockers: [blocker()] })],
    );
    expect(
      only(
        diff(
          snap(T0 - MINUTE, [session()], [work({ blockers: [blocker()] })]),
          withNeed,
          T0,
          settings(),
          db,
        ),
        "blocker",
      ),
    ).toEqual([]);
  });

  it("raises no blocker for a usage limit: nothing in it is the owner's to do (SV-R14)", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [session()], [work(sdlc())]);
    const next = snap(
      T0,
      [session({ status: "usage_limit", usageResetsAt: T0 + HOUR })],
      [work(sdlc())],
    );
    expect(only(diff(prev, next, T0, settings(), db), "blocker")).toEqual([]);
  });

  it.each([
    ["a record that didn't name it", [work(sdlc({ sessions: [] }))]],
    ["no record yet", []],
  ])(
    "raises a waiting blocker when a work record starts naming a session already waiting on the owner (%s before)",
    (_, prevWorks) => {
      const db = openDb();
      const waiting = {
        process: "elsewhere",
        origin: "work_record",
        waitingOn: "Allow git push?",
      } satisfies Partial<SessionFacts>;
      const prev = snap(T0 - MINUTE, [session({ ...waiting, workId: null })], prevWorks);
      const next = snap(T0, [session(waiting)], [work(sdlc())]);
      expect(only(diff(prev, next, T0, settings(), db), "blocker")).toEqual([
        { kind: "blocker", key: "work:w1", cause: "waiting", lastMessage: "Allow git push?" },
      ]);
    },
  );

  it("raises no waiting blocker for a build's session in the command center, whose prompt is copied into the build's thread (GH-1017)", () => {
    const db = openDb();
    const next = snap(T0, [session({ status: "needs_approval" })], [work(sdlc())]);
    expect(
      only(
        diff(snap(T0 - MINUTE, [session()], [work(sdlc())]), next, T0, settings(), db),
        "blocker",
      ),
    ).toEqual([]);
  });

  it("closes a blocker of a piece of work that the next snapshot no longer holds", () => {
    const db = openDb();
    const waiting = {
      process: "elsewhere",
      origin: "work_record",
      waitingOn: "May I push?",
    } satisfies Partial<SessionFacts>;
    const prev = snap(T0 - MINUTE, [session({ ...waiting, workId: null })]);
    const next = snap(T0, [session(waiting)], [work(sdlc())]);
    expect(only(diff(prev, next, T0, settings(), db), "closed")).toEqual([
      { kind: "closed", key: "session:s1", cause: "blocker:waiting" },
    ]);
  });

  it("raises a blocker once per piece of work and cause while it lasts, and closes it when it ends", () => {
    const db = openDb();
    const waiting = snap(
      T0,
      [session({ process: "elsewhere", origin: "work_record", waitingOn: "May I push?" })],
      [work(sdlc())],
    );
    db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: "1.1",
      cause: "blocker:waiting",
      sentAt: T0,
    });
    expect(
      kinds(diff(snap(T0 - MINUTE, [session()], [work(sdlc())]), waiting, T0, settings(), db)),
    ).not.toContain("blocker");
    const over = snap(T0 + MINUTE, [session()], [work(sdlc())]);
    expect(only(diff(waiting, over, T0 + MINUTE, settings(), db), "closed")).toEqual([
      { kind: "closed", key: "work:w1", cause: "blocker:waiting" },
    ]);
  });

  it("raises nothing when a session's turn ends waiting for input", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [session()], [work(sdlc())]);
    const next = snap(
      T0,
      [session({ status: "waiting_for_input", lastMessage: "Done?" })],
      [work(sdlc())],
    );
    expect(diff(prev, next, T0, settings(), db)).toEqual([]);
  });
});

describe("stopped sessions (supervisor design, Events and Movement checks)", () => {
  const ended = (over: Partial<SessionFacts> = {}) =>
    session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - 31 * MINUTE,
      ...over,
    });

  it("raises a stop for the supervisor to nudge, and no update, when unfinished work's session has stopped with nothing blocking it", () => {
    const db = openDb();
    const events = diff(
      snap(T0 - 2 * MINUTE, [ended()], [work(sdlc())]),
      snap(T0, [ended()], [work(sdlc())]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "s1" }]);
  });

  it("raises a stop two minutes after a process last ran the session, when it was still running a minute before (GH-1123)", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [ended({ processSeenAt: T0 - MINUTE })], [work(sdlc())]);
    const next = snap(T0 + MINUTE, [ended({ processSeenAt: T0 - MINUTE })], [work(sdlc())]);
    expect(only(diff(prev, next, T0 + MINUTE, settings(), db), "stopped")).toEqual([
      { kind: "stopped", key: "work:w1", sessionId: "s1" },
    ]);
  });

  it("raises nothing one minute after a process last ran the session: one snapshot may miss a running process (GH-1123)", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [ended({ processSeenAt: T0 - MINUTE })], [work(sdlc())]);
    const next = snap(T0, [ended({ processSeenAt: T0 - MINUTE })], [work(sdlc())]);
    expect(kinds(diff(prev, next, T0, settings(), db))).not.toContain("stopped");
  });

  it("raises a stop when a work record starts naming a session that had already stopped", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [ended({ workId: null })], [work(sdlc({ sessions: [] }))]);
    const next = snap(T0, [ended()], [work(sdlc())]);
    expect(only(diff(prev, next, T0, settings(), db), "stopped")).toEqual([
      { kind: "stopped", key: "work:w1", sessionId: "s1" },
    ]);
  });

  it("raises a stop for a session that had already stopped in the last snapshot and was never nudged since, as one that stopped before an upgrade (GH-1042)", () => {
    const db = openDb();
    expect(
      only(
        diff(
          snap(T0 - MINUTE, [ended()], [work(sdlc())]),
          snap(T0, [ended()], [work(sdlc())]),
          T0,
          settings(),
          db,
        ),
        "stopped",
      ),
    ).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "s1" }]);
  });

  it("raises it once: not again once the session was nudged after it stopped", () => {
    const db = openDb();
    db.addCheck({ sessionId: "s1", workId: "w1", reason: "stopped", text: "", dueAt: T0 });
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [ended()], [work(sdlc())]),
          snap(T0 + MINUTE, [ended()], [work(sdlc())]),
          T0 + MINUTE,
          settings(),
          db,
        ),
      ),
    ).not.toContain("stopped");
  });

  it("raises nothing for a stop that something blocks: an open blocker or a usage limit", () => {
    const db = openDb();
    for (const [s, w] of [
      [ended(), work({ blockers: [blocker()] })],
      [ended({ status: "usage_limit" }), work(sdlc())],
    ] as const)
      expect(
        kinds(diff(snap(T0 - 2 * MINUTE, [ended()], [w]), snap(T0, [s], [w]), T0, settings(), db)),
      ).not.toContain("stopped");
  });

  it("raises only the Delivered events, no stop, for a session that stops because its build is delivered", () => {
    const db = openDb();
    const was = work({ stage: "delivering" });
    const done = work({ stage: "delivered" });
    const events = diff(
      snap(T0 - 2 * MINUTE, [ended()], [was]),
      snap(T0, [ended()], [done]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([
      { kind: "delivered", key: "work:w1" },
      { kind: "milestone", key: "work:w1", milestone: 9, of: null, link: null, detail: null },
    ]);
  });

  it("nudges a second time a session that stops again with nothing new since its first nudge", () => {
    const db = openDb();
    const nudge = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "stopped",
      text: "nudge",
      dueAt: T0 - HOUR,
    });
    db.markSent(nudge, T0 - HOUR);
    db.answer(nudge, "Carrying on", T0 - 55 * MINUTE);
    const w = work(sdlc({ updatedAt: T0 - 2 * HOUR }));
    const running = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - MINUTE,
    });
    expect(
      kinds(diff(snap(T0 - MINUTE, [running], [w]), snap(T0, [ended()], [w]), T0, settings(), db)),
    ).toEqual(["stopped"]);
  });

  it("raises Session can't be got going for a session that stops again with nothing new since its two nudges", () => {
    const db = openDb();
    for (const at of [T0 - 2 * HOUR, T0 - HOUR]) {
      const nudge = db.addCheck({
        sessionId: "s1",
        workId: "w1",
        reason: "stopped",
        text: "nudge",
        dueAt: at,
      });
      db.markSent(nudge, at);
      db.answer(nudge, "Carrying on", at + 5 * MINUTE);
    }
    const w = work(sdlc({ updatedAt: T0 - 3 * HOUR }));
    const running = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - MINUTE,
    });
    const events = diff(
      snap(T0 - MINUTE, [running], [w]),
      snap(T0, [ended()], [w]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([
      { kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" },
    ]);
  });

  it("nudges again a session that stops again after its work moved since the nudge", () => {
    const db = openDb();
    const nudge = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "stopped",
      text: "nudge",
      dueAt: T0 - HOUR,
    });
    db.markSent(nudge, T0 - HOUR);
    const w = work(sdlc({ updatedAt: T0 - 40 * MINUTE }));
    const running = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - MINUTE,
    });
    expect(
      kinds(diff(snap(T0 - MINUTE, [running], [w]), snap(T0, [ended()], [w]), T0, settings(), db)),
    ).toEqual(["stopped"]);
  });
});

describe("nudges nobody answers (supervisor design, Events)", () => {
  it("raises Session can't be got going once when a nudge has had no answer for 30 minutes", () => {
    const db = openDb();
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "",
      dueAt: T0 - 31 * MINUTE,
    });
    db.markSent(id, T0 - 31 * MINUTE);
    const prev = snap(T0 - 2 * MINUTE, [session()], [work(sdlc())]);
    const next = snap(T0, [session()], [work(sdlc())]);
    expect(only(diff(prev, next, T0, settings(), db), "blocker")).toEqual([
      { kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" },
    ]);
    expect(
      kinds(diff(next, { ...next, at: T0 + MINUTE }, T0 + MINUTE, settings(), db)),
    ).not.toContain("blocker");
  });

  it("raises Session can't be got going for a session that stalls again with nothing new since its two answered nudges", () => {
    const db = openDb();
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "",
      dueAt: T0 - 3 * HOUR,
    });
    db.markSent(id, T0 - 3 * HOUR);
    db.answer(id, "Still running the suite", T0 - 2 * HOUR - 5 * MINUTE);
    const stale = work(sdlc({ updatedAt: T0 - 5 * HOUR }));
    const next = snap(T0, [session()], [stale]);
    // One nudge with nothing new since: nudged once more.
    expect(kinds(diff(snap(T0 - MINUTE, [session()], [stale]), next, T0, settings(), db))).toEqual([
      "no_movement",
    ]);
    const second = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "",
      dueAt: T0,
    });
    db.markSent(second, T0);
    db.answer(second, "Still running the suite", T0 + 5 * MINUTE);
    const later = T0 + 3 * HOUR;
    const events = diff(next, snap(later, [session()], [stale]), later, settings(), db);
    expect(kinds(events)).toEqual(["blocker"]);
    expect(only(events, "blocker")[0]?.cause).toBe("cannot_resume");
  });

  it("passes an owner's question nobody answered to the owner's threads, and raises no blocker for it", () => {
    const db = openDb();
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "owner_question",
      text: "",
      dueAt: T0 - 31 * MINUTE,
      thread: "9.9",
    });
    db.markSent(id, T0 - 31 * MINUTE);
    const events = diff(
      snap(T0 - 2 * MINUTE, [session()], [work(sdlc())]),
      snap(T0, [session()], [work(sdlc())]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([{ kind: "no_answer", key: "work:w1", checkId: id }]);
  });
});

describe("the manual-dive blocker (GH-38)", () => {
  const sent = (db: SupervisorDb, at: number) =>
    db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: "1.1",
      cause: "blocker:cannot_resume",
      sentAt: at,
    });
  const idle = session({ status: "idle", process: null, processStartedAt: null });
  const cannotResume = (events: SupervisorEvent[]) =>
    events.filter(
      (e) =>
        (e.kind === "blocker" && e.cause === "cannot_resume") ||
        (e.kind === "closed" && e.cause === "blocker:cannot_resume"),
    );

  it("keeps Session can't be got going open while the record changes and nothing works, so it never flaps", () => {
    const db = openDb();
    sent(db, T0 - 10 * MINUTE);
    // Writing the blocker moved the record after the message went out.
    const stuck = work({ updatedAt: T0 - 9 * MINUTE, blockers: [manualDive()] });
    let prev = snap(T0 - 2 * MINUTE, [idle], [stuck]);
    for (let i = 0; i < 10; i++) {
      const at = T0 + i * 2 * MINUTE;
      const next = snap(at, [idle], [{ ...stuck, updatedAt: at - MINUTE }]);
      expect(cannotResume(diff(prev, next, at, settings(), db))).toEqual([]);
      prev = next;
    }
  });

  it("keeps it open while a session counts as working and writes nothing since (GH-98)", () => {
    const db = openDb();
    sent(db, T0 - 10 * MINUTE);
    const stuck = work({ blockers: [manualDive({ opened_at: ISO(T0 - 10 * MINUTE) })] });
    const silent = session({ lastEntryAt: T0 - 40 * MINUTE });
    const next = snap(T0, [silent], [stuck]);
    expect(cannotResume(diff(next, next, T0, settings(), db))).toEqual([]);
  });

  it("closes it once a session of the build works with a process", () => {
    const db = openDb();
    sent(db, T0 - 10 * MINUTE);
    const stuck = work({ blockers: [manualDive()] });
    const events = diff(
      snap(T0 - MINUTE, [idle], [stuck]),
      snap(T0, [session()], [stuck]),
      T0,
      settings(),
      db,
    );
    expect(cannotResume(events)).toEqual([
      { kind: "closed", key: "work:w1", cause: "blocker:cannot_resume" },
    ]);
  });
});

describe("a build's root (supervisor design, Updates and Events)", () => {
  const roots = (prevW: WorkFacts[], nextW: WorkFacts[], prevAt = T0 - MINUTE) =>
    only(
      diff(
        snap(prevAt, [session()], prevW),
        snap(T0, [session()], nextW),
        T0,
        settings(),
        openDb(),
      ),
      "root",
    );

  it("is raised once for a build first seen, at any stage, and none on the first snapshot", () => {
    const w = work({ stage: "understanding" });
    expect(roots([], [w])).toEqual([{ kind: "root", key: "work:w1" }]);
    expect(roots([], [work({ stage: "building" })])).toEqual([{ kind: "root", key: "work:w1" }]);
    expect(roots([w], [w])).toEqual([]);
    expect(roots([], [w], 0)).toEqual([]);
  });

  it("is not raised for a build already done or abandoned when first seen", () => {
    expect(roots([], [work({ stage: "delivered" })])).toEqual([]);
    expect(roots([], [work({ stage: "abandoned", reached: "building" })])).toEqual([]);
  });

  it("after ob failed to read the project, is raised only for a build still in understanding", () => {
    const afterFailure = (w: WorkFacts) =>
      only(
        diff(
          snap(T0 - MINUTE, [session()], [], { "/work/app": "ob: busy" }),
          snap(T0, [session()], [w]),
          T0,
          settings(),
          openDb(),
        ),
        "root",
      );
    expect(afterFailure(work({ stage: "understanding" }))).toEqual([
      { kind: "root", key: "work:w1" },
    ]);
    expect(afterFailure(work({ stage: "building" }))).toEqual([]);
  });
});

describe("milestones (supervisor design, Updates)", () => {
  const LINK = "https://github.com/acme/app/issues/717";
  const ms = (prevW: WorkFacts[], nextW: WorkFacts[], prevAt = T0 - MINUTE) => {
    const db = openDb();
    return only(
      diff(snap(prevAt, [session()], prevW), snap(T0, [session()], nextW), T0, settings(), db),
      "milestone",
    );
  };
  const m = (milestone: number, over: Record<string, unknown> = {}) => ({
    kind: "milestone",
    key: "work:w1",
    milestone,
    of: null,
    link: LINK,
    detail: null,
    ...over,
  });
  const at = (over: Partial<WorkFacts>) => work({ ticketView: ticket([]), ...over });
  const C1 = { text: "A 12.5 total prints as 12.50", status: "pending" as const };
  const C2 = { text: "The receipt fits one page", status: "pending" as const };

  it("1. build started when a new work record appears, and none on the first snapshot", () => {
    const w = at({ stage: "understanding" });
    expect(ms([], [w])).toEqual([m(1)]);
    expect(ms([], [w], 0)).toEqual([]);
  });

  it("2, 3 and 5 when the build leaves understanding, setting criteria and planning tasks, each with what it produced", () => {
    expect(
      ms(
        [at({ stage: "understanding" })],
        [at({ stage: "setting_criteria", requirements: "Totals print with two decimals" })],
      ),
    ).toEqual([m(2, { detail: "Totals print with two decimals" })]);
    expect(
      ms([at({ stage: "setting_criteria" })], [at({ stage: "designing", criteria: [C1, C2] })]),
    ).toEqual([
      m(3, {
        detail:
          "A 12.5 total prints as 12.50 (not verified yet)\nThe receipt fits one page (not verified yet)",
      }),
    ]);
    const tasks = [
      { title: "Format totals", state: "pending" as const },
      { title: "Fit the page", state: "pending" as const },
    ];
    expect(ms([at({ stage: "planning_tasks" })], [at({ stage: "building", tasks })])).toEqual([
      m(5, { of: 2, detail: "Format totals\nFit the page" }),
    ]);
    expect(
      ms(
        [at({ stage: "understanding", requirements: "R" })],
        [at({ stage: "building", requirements: "R" })],
      ).map((e) => e.milestone),
    ).toEqual([2, 3, 5]);
  });

  it("raises nothing for a build that stays in its stage, goes back a stage, or is abandoned", () => {
    expect(ms([at({ stage: "building" })], [at({ stage: "building", updatedAt: T0 })])).toEqual([]);
    expect(ms([at({ stage: "building" })], [at({ stage: "designing" })])).toEqual([]);
    expect(
      ms([at({ stage: "understanding" })], [at({ stage: "abandoned", reached: "understanding" })]),
    ).toEqual([]);
  });

  it("raises nothing twice for a build that goes back a stage and forward again", () => {
    expect(
      ms(
        [at({ stage: "designing", reached: "building" })],
        [at({ stage: "building", reached: "building" })],
      ),
    ).toEqual([]);
  });

  it("raises Build started only for a build first seen while it is understanding, not one seen later, as after an upgrade", () => {
    expect(ms([], [at({ stage: "building" })])).toEqual([]);
  });

  it("4. design ready for each design added, linked to its file, at any stage", () => {
    const D1 = {
      title: "Receipt formatting",
      url: "https://github.com/acme/app/blob/b/docs/receipt.md",
    };
    const D2 = { title: "Page layout", url: "https://github.com/acme/app/blob/b/docs/page.md" };
    expect(ms([at({ stage: "designing" })], [at({ stage: "designing", designs: [D1] })])).toEqual([
      m(4, { link: D1.url, detail: D1.title }),
    ]);
    expect(ms([at({ designs: [D1] })], [at({ designs: [D1, D2] })])).toEqual([
      m(4, { link: D2.url, detail: D2.title }),
    ]);
  });

  it("6 and 7 when one of the build's pull requests is approved and merged", () => {
    const was = at({ prs: [PR], pullRequests: [pr()] });
    expect(
      ms([was], [at({ prs: [PR], pullRequests: [pr({ reviewDecision: "approved" })] })]),
    ).toEqual([m(6, { link: PR })]);
    expect(
      ms(
        [at({ prs: [PR], pullRequests: [pr({ reviewDecision: "approved" })] })],
        [at({ prs: [PR], pullRequests: [pr({ reviewDecision: "approved", state: "merged" })] })],
      ),
    ).toEqual([m(7, { link: PR })]);
  });

  it("8. verification progress when a criterion's status changes while the build builds, with every criterion's status", () => {
    const passed = { ...C1, status: "passed" as const };
    expect(ms([at({ criteria: [C1, C2] })], [at({ criteria: [passed, C2] })])).toEqual([
      m(8, {
        detail:
          "A 12.5 total prints as 12.50 (passed)\nThe receipt fits one page (not verified yet)",
      }),
    ]);
    expect(
      ms(
        [at({ stage: "setting_criteria", criteria: [] })],
        [at({ stage: "setting_criteria", criteria: [C1] })],
      ),
    ).toEqual([]);
  });

  it("9. delivered once, with every criterion's status", () => {
    const skipped = { ...C2, status: "skipped_by_owner" as const };
    const passed = { ...C1, status: "passed" as const };
    expect(
      ms(
        [at({ stage: "delivering", criteria: [passed, skipped] })],
        [at({ stage: "delivered", criteria: [passed, skipped] })],
      ),
    ).toEqual([
      m(9, {
        detail: "A 12.5 total prints as 12.50 (passed)\nThe receipt fits one page (skipped by you)",
      }),
    ]);
    expect(ms([at({ stage: "delivered" })], [at({ stage: "delivered" })])).toEqual([]);
  });
});

describe("no movement", () => {
  const stale = () => work({ updatedAt: T0 - 2 * HOUR - MINUTE });

  it("is raised after 2 hours with nothing new while the runner's process works", () => {
    const db = openDb();
    const next = snap(T0, [session()], [stale()]);
    expect(
      only(
        diff(snap(T0 - MINUTE, [session()], [stale()]), next, T0, settings(), db),
        "no_movement",
      ),
    ).toEqual([
      { kind: "no_movement", key: "work:w1", sessionId: "s1", since: T0 - 2 * HOUR - MINUTE },
    ]);
  });

  it("is not raised for a session another process runs, or one not working", () => {
    const db = openDb();
    for (const s of [session({ process: "elsewhere" }), session({ status: "waiting_for_input" })]) {
      const next = snap(T0, [s], [stale()]);
      expect(kinds(diff(next, next, T0, settings(), db))).not.toContain("no_movement");
    }
  });

  it("counts an answered check as movement, so the clock restarts from the answer", () => {
    const db = openDb();
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "",
      dueAt: T0 - 90 * MINUTE,
    });
    db.markSent(id, T0 - 90 * MINUTE);
    db.answer(id, "Still running the suite", T0 - 80 * MINUTE);
    const next = snap(T0, [session()], [stale()]);
    expect(kinds(diff(next, next, T0, settings(), db))).not.toContain("no_movement");
    // Two hours after the answer, with the work moved since the check, the session is checked again.
    const later = T0 - 80 * MINUTE + 2 * HOUR;
    const moved = snap(later, [session()], [work({ updatedAt: T0 - 85 * MINUTE })]);
    expect(only(diff(next, moved, later, settings(), db), "no_movement")).toEqual([
      { kind: "no_movement", key: "work:w1", sessionId: "s1", since: T0 - 80 * MINUTE },
    ]);
  });

  it("is not raised again for a stall a check was already raised for", () => {
    const db = openDb();
    db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "no_movement",
      text: "",
      dueAt: T0 - MINUTE,
    });
    const next = snap(T0, [session()], [stale()]);
    expect(kinds(diff(next, next, T0, settings(), db))).not.toContain("no_movement");
  });

  it("follows stall_hours", () => {
    const db = openDb();
    const next = snap(T0, [session()], [work({ updatedAt: T0 - 31 * MINUTE })]);
    expect(kinds(diff(next, next, T0, settings({ stallHours: 0.5 }), db))).toContain("no_movement");
  });
});
describe("no work record", () => {
  const bare = (over: Partial<SessionFacts> = {}) =>
    session({
      workId: null,
      firstRunAt: T0 - 11 * MINUTE,
      processStartedAt: T0 - 11 * MINUTE,
      ...over,
    });

  it("is raised for a session the runner has run for 10 minutes that no record lists", () => {
    const db = openDb();
    const next = snap(T0, [bare()]);
    expect(only(diff(next, next, T0, settings(), db), "no_record")).toEqual([
      { kind: "no_record", sessionId: "s1" },
    ]);
  });

  it("is asked once", () => {
    const db = openDb();
    db.addCheck({ sessionId: "s1", workId: null, reason: "no_record", text: "", dueAt: T0 - HOUR });
    const next = snap(T0, [bare()]);
    expect(kinds(diff(next, next, T0, settings(), db))).not.toContain("no_record");
  });

  it("is not raised before 10 minutes, or when ob couldn't read the project's records", () => {
    const db = openDb();
    const young = snap(T0, [bare({ firstRunAt: T0 - 9 * MINUTE })]);
    expect(kinds(diff(young, young, T0, settings(), db))).not.toContain("no_record");
    const failing = snap(T0, [bare()], [], { "/work/app": "ob: command not found" });
    expect(kinds(diff(failing, failing, T0, settings(), db))).not.toContain("no_record");
  });
});

describe("morning", () => {
  it("is raised when the morning summary time arrives, once", () => {
    const db = openDb();
    const at = (h: number, m: number) => new Date(2026, 10, 23, h, m).getTime();
    const s = settings({ morningSummary: "08:30" });
    expect(kinds(diff(snap(at(8, 29), []), snap(at(8, 31), []), at(8, 31), s, db))).toEqual([
      "morning",
    ]);
    expect(kinds(diff(snap(at(8, 31), []), snap(at(8, 32), []), at(8, 32), s, db))).toEqual([]);
    expect(
      kinds(diff(snap(at(8, 29), []), snap(at(8, 31), []), at(8, 31), settings(), db)),
    ).toEqual([]);
  });
});

describe("turn ends (GH-1017: the supervisor checks a stopped turn within minutes)", () => {
  /** A session whose turn ended: its process still runs it, idle, waiting for its next message. */
  const idle = (over: Partial<SessionFacts> = {}) =>
    session({ status: "waiting_for_input", lastEntryAt: T0 - 3 * MINUTE, ...over });

  it("raises a stop for the supervisor to check when a build's turn ended 3 minutes ago with nothing blocking it (SV-R27)", () => {
    const db = openDb();
    const events = diff(
      snap(T0 - MINUTE, [idle()], [work(sdlc())]),
      snap(T0, [idle()], [work(sdlc())]),
      T0,
      settings(),
      db,
    );
    expect(events).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "s1" }]);
  });

  it("waits 3 minutes after the turn ended", () => {
    const db = openDb();
    const s = idle({ lastEntryAt: T0 - 2 * MINUTE });
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [s], [work(sdlc())]),
          snap(T0, [s], [work(sdlc())]),
          T0,
          settings(),
          db,
        ),
      ),
    ).not.toContain("stopped");
  });

  it("raises nothing while the build has an open blocker, waits on the owner's answer, or is delivered", () => {
    const db = openDb();
    for (const [s, w] of [
      [idle(), work(sdlc({ blockers: [blocker()] }))],
      [idle({ status: "needs_approval" }), work(sdlc())],
      [idle(), work({ stage: "delivered" })],
    ] as const)
      expect(
        kinds(diff(snap(T0 - MINUTE, [s], [w]), snap(T0, [s], [w]), T0, settings(), db)),
      ).not.toContain("stopped");
  });

  it("raises it once per turn end: a nudge sent since the turn ended holds it back", () => {
    const db = openDb();
    const nudge = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "stopped",
      text: "nudge",
      dueAt: T0 - MINUTE,
    });
    db.markSent(nudge, T0 - MINUTE);
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [idle()], [work(sdlc())]),
          snap(T0, [idle()], [work(sdlc())]),
          T0,
          settings(),
          db,
        ),
      ),
    ).not.toContain("stopped");
  });

  it("raises Session can't be got going, with nothing nudged, after two nudges with nothing new on the build (teeth)", () => {
    const db = openDb();
    for (const at of [T0 - 30 * MINUTE, T0 - 15 * MINUTE]) {
      const nudge = db.addCheck({
        sessionId: "s1",
        workId: "w1",
        reason: "stopped",
        text: "nudge",
        dueAt: at,
      });
      db.markSent(nudge, at);
    }
    const w = work(sdlc({ updatedAt: T0 - HOUR }));
    const s = idle({ lastEntryAt: T0 - 10 * MINUTE });
    expect(diff(snap(T0 - MINUTE, [s], [w]), snap(T0, [s], [w]), T0, settings(), db)).toEqual([
      { kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" },
    ]);
  });

  it("raises a stop for a waiting build a terminal runs too, which the supervisor takes over to nudge (SV-R26, teeth)", () => {
    const db = openDb();
    const s = idle({ process: "elsewhere", origin: "work_record" });
    expect(
      diff(
        snap(T0 - MINUTE, [s], [work(sdlc())]),
        snap(T0, [s], [work(sdlc())]),
        T0,
        settings(),
        db,
      ),
    ).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "s1" }]);
  });

  it("takes nothing over from a terminal whose session waits on a prompt only the owner answers", () => {
    const db = openDb();
    const s = idle({ process: "elsewhere", origin: "work_record", waitingOn: "Allow git push?" });
    expect(
      kinds(
        diff(
          snap(T0 - MINUTE, [s], [work(sdlc())]),
          snap(T0, [s], [work(sdlc())]),
          T0,
          settings(),
          db,
        ),
      ),
    ).not.toContain("stopped");
  });

  it("raises a stop for a session whose usage limit reset, so it is set going again (SV-R14, teeth)", () => {
    const db = openDb();
    const limited = session({
      status: "usage_limit",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - 5 * MINUTE,
      usageResetsAt: T0 - MINUTE,
    });
    const reset = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - 5 * MINUTE,
      usageResetsAt: T0 - MINUTE,
    });
    expect(
      diff(
        snap(T0 - MINUTE, [limited], [work(sdlc())]),
        snap(T0, [reset], [work(sdlc())]),
        T0,
        settings(),
        db,
      ),
    ).toEqual([{ kind: "stopped", key: "work:w1", sessionId: "s1" }]);
  });
});

describe("stale work records (GH-1040: the supervisor asks the build to correct its record)", () => {
  const MERGED = pr({ url: "https://github.com/acme/app/pull/969", number: 969, state: "merged" });
  const closedBy = (
    completed: boolean,
    prs: { state: "open" | "merged" | "closed" }[],
  ): TicketView => ({
    ...ticket([]),
    state: "closed",
    closing: {
      completed,
      prs: prs.map((p, i) => ({
        url: `https://github.com/acme/app/pull/${969 + i}`,
        state: p.state,
        mergedAt: p.state === "merged" ? "2026-12-03T01:51:13Z" : null,
      })),
    },
  });
  const stale = (w: WorkFacts, db = openDb(), s = session({ status: "idle" })) =>
    only(diff(snap(T0 - MINUTE, [s], [w]), snap(T0, [s], [w]), T0, settings(), db), "stale_record");

  it("raises one finding for a build whose ticket was closed as completed by pull requests that all merged", () => {
    expect(stale(work({ ticketView: closedBy(true, [{ state: "merged" }]) }))).toEqual([
      {
        kind: "stale_record",
        key: "work:w1",
        sessionId: "s1",
        finding:
          "GitHub shows GH-717 closed as completed by pull request #969, merged on 2026-12-03, but your work record still says building",
      },
    ]);
  });

  it("raises one finding for an open blocker about a pull request that has merged", () => {
    const w = work({
      blockers: [blocker({ needs: "Review and merge pull request #969" })],
      blockerPrs: [MERGED],
    });
    expect(stale(w).map((e) => e.finding)).toEqual([
      'your work record\'s open blocker "Review and merge pull request #969" is about pull request #969, which has merged',
    ]);
  });

  it("raises nothing unless the facts clearly show the record out of date (teeth)", () => {
    const open = pr({ url: "https://github.com/acme/app/pull/969", number: 969, state: "open" });
    for (const w of [
      work({
        ticketView: { ...ticket([]), state: "open", closing: { completed: false, prs: [] } },
      }),
      work({ ticketView: closedBy(false, [{ state: "merged" }]) }),
      work({ ticketView: closedBy(true, [{ state: "merged" }, { state: "open" }]) }),
      work({ ticketView: closedBy(true, []) }),
      work({ ticketView: closedBy(true, [{ state: "merged" }]), stage: "delivered" }),
      work({ blockers: [blocker({ needs: "Review pull request #969" })], blockerPrs: [open] }),
      work({ blockers: [blocker({ needs: "Review pull request #9690" })], blockerPrs: [MERGED] }),
      work({
        blockers: [blocker({ needs: "Merge #969", cleared_at: ISO(T0) })],
        blockerPrs: [MERGED],
      }),
    ])
      expect(stale(w)).toEqual([]);
  });

  it("reads the pull requests an open blocker names that the record doesn't list, by URL or number", () => {
    const w = work({
      prs: ["https://github.com/acme/app/pull/12"],
      blockers: [
        blocker({
          needs: "Review https://github.com/acme/app/pull/969",
          why: "Merge #970 first, then #12",
        }),
        blocker({ needs: "Approve #971", cleared_at: ISO(T0) }),
      ],
    });
    expect(blockerPrRefs(w)).toEqual(["https://github.com/acme/app/pull/969", "#970"]);
  });

  it("asks once: a finding already asked is not raised again", () => {
    const db = openDb();
    const w = work({ ticketView: closedBy(true, [{ state: "merged" }]) });
    const [e] = stale(w, db);
    db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "stale_record",
      text: `asked: ${e?.finding}.`,
      dueAt: T0,
    });
    expect(stale(w, db)).toEqual([]);
  });

  it("asks instead of nudging a stopped session to carry on with a build that is done", () => {
    const db = openDb();
    const ended = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - 31 * MINUTE,
    });
    const w = work({ ticketView: closedBy(true, [{ state: "merged" }]) });
    expect(
      kinds(diff(snap(T0 - MINUTE, [ended], [w]), snap(T0, [ended], [w]), T0, settings(), db)),
    ).toEqual(["stale_record"]);
  });

  it("nudges a stopped session again once its stale record was asked about", () => {
    const db = openDb();
    const ended = session({
      status: "idle",
      process: null,
      processStartedAt: null,
      processSeenAt: T0 - 31 * MINUTE,
    });
    const w = work({ ticketView: closedBy(true, [{ state: "merged" }]) });
    const [e] = stale(w, db);
    db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason: "stale_record",
      text: `asked: ${e?.finding}.`,
      dueAt: T0 - 2 * MINUTE,
    });
    expect(
      kinds(diff(snap(T0 - MINUTE, [ended], [w]), snap(T0, [ended], [w]), T0, settings(), db)),
    ).toEqual(["stopped"]);
  });
});

describe("stopped on blockers (quiet-slack design)", () => {
  const halted = (db: SupervisorDb, prev: Snapshot, next: Snapshot) =>
    diff(prev, next, next.at, settings(), db).filter(
      (e) => e.kind === "halted" || (e.kind === "closed" && e.cause.startsWith("halted:")),
    );
  const halt = (db: SupervisorDb, at: number) =>
    db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: "1.1",
      cause: `halted:${at}`,
      sentAt: at,
    });

  it("raises halted once when no session works and the record holds a blocker, and not while one works", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [session()], [work()]);
    const working = snap(T0, [session()], [work({ blockers: [blocker()] })]);
    expect(halted(db, prev, working)).toEqual([]);
    const idle = snap(T0, [session({ status: "idle" })], [work({ blockers: [blocker()] })]);
    expect(halted(db, prev, idle)).toEqual([{ kind: "halted", key: "work:w1", at: T0 }]);
    halt(db, T0);
    expect(halted(db, idle, idle)).toEqual([]);
  });

  it("raises halted for a session waiting on a request, and for one the supervisor couldn't get going", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [session()], [work()]);
    expect(
      kinds(halted(db, prev, snap(T0, [session({ status: "needs_approval" })], [work()]))),
    ).toEqual(["halted"]);
    const idle = snap(T0, [session({ status: "idle" })], [work()]);
    expect(halted(db, prev, idle)).toEqual([]);
    const stuck = snap(T0, [session({ status: "idle" })], [work({ blockers: [manualDive()] })]);
    expect(kinds(halted(db, prev, stuck))).toEqual(["halted"]);
    expect(
      kinds(halted(db, prev, snap(T0, [session({ status: "usage_limit" })], [work()]))),
    ).toEqual(["halted"]);
  });

  it("does not raise halted while a session of another record of the same ticket works (GH-38)", () => {
    const db = openDb();
    const prev = snap(T0 - MINUTE, [session()], [work()]);
    const two = (status: SessionFacts["status"]) =>
      snap(
        T0,
        [session({ status }), session({ id: "s2", workId: "w2", status: "idle" })],
        [work(), work({ id: "w2", sessions: ["s2"], blockers: [blocker()] })],
      );
    expect(halted(db, prev, two("working"))).toEqual([]);
    expect(halted(db, prev, two("idle"))).toEqual([{ kind: "halted", key: "work:w2", at: T0 }]);
  });

  it("closes the stop when the session works again or the build ends, and a later stop raises a new one", () => {
    const db = openDb();
    const stopped = snap(T0, [session({ status: "idle" })], [work({ blockers: [blocker()] })]);
    halt(db, T0);
    const again = snap(T0 + MINUTE, [session()], [work({ blockers: [blocker()] })]);
    expect(halted(db, stopped, again)).toEqual([
      { kind: "closed", key: "work:w1", cause: `halted:${T0}` },
    ]);
    const delivered = snap(
      T0 + MINUTE,
      [session({ status: "idle" })],
      [work({ stage: "delivered" })],
    );
    expect(kinds(halted(db, stopped, delivered))).toEqual(["closed"]);
    db.closeCause("work:w1", `halted:${T0}`);
    const later = snap(T0 + HOUR, [session({ status: "idle" })], [work({ blockers: [blocker()] })]);
    expect(halted(db, again, later)).toEqual([{ kind: "halted", key: "work:w1", at: T0 + HOUR }]);
  });
});

describe("background commands of a session whose turn ended (GH-98)", () => {
  const task = (over: Partial<BackgroundFacts> = {}): BackgroundFacts => ({
    id: "b1",
    command: "until curl -sf localhost:3000; do sleep 60; done",
    startedAt: T0,
    state: "quiet",
    since: T0,
    used: 0,
    ...over,
  });
  const over = (b: BackgroundFacts, more: Partial<SessionFacts> = {}) =>
    session({ turnOver: true, lastEntryAt: T0, background: [b], ...more });
  const at = (
    db: SupervisorDb,
    now: number,
    s: SessionFacts,
    w: WorkFacts = work({ updatedAt: T0 }),
  ) => {
    const next = snap(now, [s], [w]);
    return diff({ ...next, at: now - MINUTE }, next, now, settings(), db).filter(
      (e) => e.kind !== "halted",
    );
  };
  const asked = (
    db: SupervisorDb,
    sentAt: number,
    reason: "background_stuck" | "background_open",
    answered = true,
  ) => {
    const id = db.addCheck({
      sessionId: "s1",
      workId: "w1",
      reason,
      text: "your background command b1",
      dueAt: sentAt,
    });
    db.markSent(id, sentAt);
    if (answered) db.answer(id, "Still worth it", sentAt + MINUTE);
  };
  const raised = (reason: "background_stuck" | "background_open", b: BackgroundFacts) => [
    { kind: "background", key: "work:w1", sessionId: "s1", reason, task: b },
  ];

  it("raises one that only waits after 15 minutes, once", () => {
    const db = openDb();
    expect(at(db, T0 + 14 * MINUTE, over(task()))).toEqual([]);
    expect(at(db, T0 + 15 * MINUTE, over(task()))).toEqual(raised("background_open", task()));
    asked(db, T0 + 15 * MINUTE, "background_open");
    expect(at(db, T0 + 10 * HOUR, over(task()))).toEqual([]);
  });

  it("leaves one that works alone for 2 hours, asks once, and never asks about a plain sleep", () => {
    const db = openDb();
    const running = task({ state: "running" });
    expect(at(db, T0 + 119 * MINUTE, over(running))).toEqual([]);
    expect(at(db, T0 + 2 * HOUR, over(running))).toEqual(raised("background_open", running));
    asked(db, T0 + 2 * HOUR, "background_open");
    expect(at(db, T0 + 10 * HOUR, over(running))).toEqual([]);
    expect(at(openDb(), T0 + 10 * HOUR, over(task({ state: "timed" })))).toEqual([]);
  });

  it("raises one that can't end at once, once, also after it was asked about and with a blocker open", () => {
    const db = openDb();
    asked(db, T0 - HOUR, "background_open");
    const stuck = task({ state: "stuck" });
    const s = over(stuck, { status: "waiting_for_input", lastEntryAt: T0 - 5 * MINUTE });
    expect(at(db, T0, s)).toEqual(raised("background_stuck", stuck));
    const blocked = work({ blockers: [blocker()] });
    expect(only(at(db, T0, s, blocked), "background")).toHaveLength(1);
    asked(db, T0, "background_stuck");
    expect(only(at(db, T0 + MINUTE, s), "background")).toEqual([]);
  });

  it("asks nothing else while the build waits on the owner, or while a turn runs", () => {
    const db = openDb();
    const now = T0 + 3 * HOUR;
    const blocked = work({ blockers: [blocker()], updatedAt: now });
    expect(only(at(db, now, over(task()), blocked), "background")).toEqual([]);
    expect(only(at(db, now, over(task(), { turnOver: false })), "background")).toEqual([]);
  });

  it("keeps the 2-hour check for a session with a task nothing tells about", () => {
    const db = openDb();
    const now = T0 + 2 * HOUR + MINUTE;
    expect(kinds(at(db, now, over(task({ state: "unknown" }))))).toEqual(["no_movement"]);
  });

  it("tells the owner when the session doesn't answer in 30 minutes, though it counts as working", () => {
    const db = openDb();
    asked(db, T0, "background_open", false);
    expect(at(db, T0 + 29 * MINUTE, over(task({ state: "running" })))).toEqual([]);
    expect(at(db, T0 + 30 * MINUTE, over(task({ state: "running" })))).toEqual([
      { kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" },
    ]);
    expect(at(db, T0 + 31 * MINUTE, over(task({ state: "running" })))).toEqual([]);
  });
});
