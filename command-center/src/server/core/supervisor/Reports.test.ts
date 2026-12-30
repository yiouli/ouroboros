import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessengerError, type WorkCard } from "@pixie/command-center-relay";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { WriterInput, WriterOutput } from "./ai.ts";
import type { SupervisorEvent } from "./events.ts";
import { OwnerThreads } from "./OwnerThreads.ts";
import { BATCH_MS, BLOCKER_ASKS, checkFailedText, progressOf, Reports } from "./Reports.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";
import type { Blocker, SessionFacts, Snapshot, WorkFacts } from "./Snapshot.ts";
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
  ticketView: {
    id: "GH-717",
    title: "Supervisor for the command center's sessions",
    url: "https://github.com/acme/app/issues/717",
    state: "open",
    lastActivityAt: new Date(T0 - HOUR).toISOString(),
    pullRequests: [],
  },
  pullRequests: [],
  ticketReadAt: T0,
  ticketReadFor: T0 - 10 * MINUTE,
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

/** A writer that answers with `reply(input)`, or fails (null) while `failing` is set. */
const setup = (
  reply: (input: WriterInput) => WriterOutput | null = () => ({ text: "WRITTEN" }),
  owner?: string,
) => {
  const messenger = new FakeMessenger();
  const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-reports-")), "supervisor.db"));
  dbs.push(db);
  const clock = { t: T0 };
  const inputs: WriterInput[] = [];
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
    now: () => clock.t,
    ...(owner === undefined ? {} : { owner: () => owner }),
  });
  const texts = () =>
    messenger.posts.map((p) => (p.message.kind === "markdown" ? p.message.text : p.message.kind));
  return { messenger, db, clock, inputs, reports, texts };
};

const ISO = (t: number) => new Date(t).toISOString();
const PR = "https://github.com/acme/app/pull/731";
const pr = (over: Record<string, unknown> = {}) => ({
  url: PR,
  number: 731,
  state: "open" as const,
  draft: false,
  checks: "passing" as const,
  reviewDecision: null,
  updatedAt: ISO(T0 - 20 * MINUTE),
  ...over,
});
const access: Blocker = {
  needs: "Read access to the staging database",
  opened_at: ISO(T0 - MINUTE),
  cleared_at: null,
};
const manualDive: Blocker = {
  needs: "Dive in and send continue",
  by: "supervisor",
  opened_at: ISO(T0 - MINUTE / 2),
  cleared_at: null,
};
const ISSUE = "https://github.com/acme/app/issues/717";
/** A build of this release that waits on the owner for access. */
const sdlcWork = (over: Partial<WorkFacts> = {}): WorkFacts =>
  work({ blockers: [access], ...over });
const accessEvent: SupervisorEvent = { kind: "need", key: "work:w1", blocker: access };

/** Makes Slack refuse every post while `down.on` is set. */
const refusing = (w: ReturnType<typeof setup>) => {
  const down = { on: true };
  const post = w.messenger.post.bind(w.messenger);
  w.messenger.post = async (thread, message) => {
    if (down.on) throw new Error("slack down");
    return post(thread, message);
  };
  return down;
};

const cardOf = (w: ReturnType<typeof setup>, at = 0) => {
  const m = w.messenger.posts[at]?.message;
  return m?.kind === "workCard" ? m.card : null;
};
const updates = (w: ReturnType<typeof setup>) =>
  w.messenger.calls.filter((c) => c.method === "update").length;
/** A build stopped on blockers: its session idle, its record holding the access blocker. */
const stopped = (over: Partial<WorkFacts> = {}) =>
  snap(T0, [session({ status: "idle", lastMessage: "Waiting on access." })], [sdlcWork(over)]);

describe("what the build does goes to its Details, not to Slack (quiet-slack design)", () => {
  it("starts its Details with the completion criteria and the tasks, each with its status", () => {
    const w = setup();
    const criteria = [
      { text: "Login lands on /home", status: "passed" as const },
      { text: "Logout lands on /", status: "pending" as const },
    ];
    const tasks = [
      { title: "Add the test", state: "done" as const },
      { title: "Fix it", state: "verifying" as const },
    ];
    w.db.saveSnapshot(snap(T0, [session()], [work({ criteria, tasks })]), () => T0);
    expect(w.reports.activity("work:w1")).toMatchObject({ criteria, tasks, items: [] });
  });

  const design = "https://github.com/acme/app/pull/730";
  const ready = sdlcWork({
    prs: [PR],
    pullRequests: [pr()],
    readyPrs: [PR],
    designs: [{ title: "Receipt layout", url: design }],
  });
  const events: SupervisorEvent[] = [
    { kind: "recorded", key: "work:w1", what: "understanding", link: null },
    { kind: "recorded", key: "work:w1", what: "criteria", link: null },
    { kind: "recorded", key: "work:w1", what: "design", link: design },
    { kind: "changed", key: "work:w1", field: "tasks", before: "a", after: "b" },
    { kind: "review", key: "work:w1", url: PR },
    accessEvent,
    { kind: "delivered", key: "work:w1" },
  ];

  it("posts nothing for a pull request ready, what the build recorded, a change or its delivery", async () => {
    const w = setup();
    await w.reports.handle(events, snap(T0, [session()], [{ ...ready, blockers: [] }]));
    expect(w.messenger.posts).toEqual([]);
    expect(w.inputs).toEqual([]);
    expect(w.db.sentRows()).toEqual([]);
  });

  it("lists them in the build's Activity, newest first, each with its link", async () => {
    const w = setup();
    for (const [i, e] of events.entries()) {
      w.clock.t = T0 + i * MINUTE;
      await w.reports.handle([e], snap(w.clock.t, [session()], [ready]));
    }
    w.db.saveSnapshot(snap(w.clock.t, [session()], [ready]), () => T0);
    expect(w.reports.activity("work:w1")).toEqual({
      name: "GH-717 · Supervisor for the command center's sessions",
      criteria: [],
      tasks: [],
      items: [
        { at: T0 + 6 * MINUTE, text: "Delivered", link: ISSUE },
        { at: T0 + 5 * MINUTE, text: `Recorded a blocker: ${access.needs}`, link: ISSUE },
        { at: T0 + 4 * MINUTE, text: "Pull request #731 is ready for your review", link: PR },
        { at: T0 + 3 * MINUTE, text: "Changed its task list", link: ISSUE },
        { at: T0 + 2 * MINUTE, text: "Design ready: Receipt layout", link: design },
        { at: T0 + MINUTE, text: "Set its completion criteria", link: ISSUE },
        { at: T0, text: "Recorded its understanding of the request", link: ISSUE },
      ],
    });
  });

  it("lists them for a build the snapshot no longer holds, named as on its status message", () => {
    const w = setup();
    w.db.addSent({
      workKey: "work:w1",
      kind: "root",
      channel: "D1",
      ts: "1.0",
      threadTs: "1.0",
      sentAt: T0,
      text: JSON.stringify({ workKey: "work:w1", name: "GH-717", title: "Supervisor" }),
    });
    w.db.addActivity({
      work_key: "work:w1",
      at: T0,
      kind: "delivered",
      text: "Delivered",
      link: null,
    });
    w.db.saveSnapshot(snap(T0, [], []), () => T0);
    expect(w.reports.activity("work:w1")).toEqual({
      name: "GH-717 · Supervisor",
      criteria: [],
      tasks: [],
      items: [{ at: T0, text: "Delivered", link: null }],
    });
    expect(w.reports.activity("work:w2")).toBeNull();
  });

  it("leaves them out of the morning summary, which still lists a blocker the working build recorded", async () => {
    const w = setup();
    await w.reports.handle(events.slice(0, -1), snap(T0, [session()], [ready]));
    await w.reports.handle([{ kind: "morning" }], snap(T0, [session()], [ready]));
    const input = w.inputs.find((i) => i.kind === "summary");
    expect(input?.kind === "summary" ? [input.asks, input.blockers] : null).toEqual([
      [
        expect.objectContaining({
          needs: [expect.objectContaining({ action: "Blocker to clear", ask: access.needs })],
        }),
      ],
      [],
    ]);
  });

  it("keeps a blocker code sees with no message of its own, for the summary and the rules", async () => {
    const w = setup();
    await w.reports.handle(
      [{ kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" }],
      snap(T0, [session({ process: null, status: "idle" })], [work()]),
    );
    expect(w.messenger.posts).toEqual([]);
    expect(w.db.sentRows()).toEqual([
      expect.objectContaining({ kind: "action", cause: "blocker:cannot_resume", ts: "", open: 1 }),
    ]);
    expect(w.db.hasOpenCause("work:w1", "blocker:cannot_resume")).toBe(true);
  });

  it("sends nothing for a stopped session, a nudge or a session that waits for input", async () => {
    const w = setup();
    await w.reports.handle(
      [
        { kind: "stopped", key: "work:w1", sessionId: "s1" },
        { kind: "no_movement", key: "work:w1", sessionId: "s1", since: T0 - 3 * HOUR },
        { kind: "no_record", sessionId: "s1" },
      ],
      snap(T0, [session({ status: "waiting_for_input" })], [work()]),
    );
    w.clock.t = T0 + BATCH_MS + MINUTE;
    await w.reports.handle([], snap(w.clock.t, [session()], [work()]));
    expect(w.messenger.posts).toHaveLength(0);
    expect(w.inputs).toEqual([]);
  });
});

describe("a build's status message (quiet-slack design)", () => {
  it("posts it once at the top level, with the build's state, stage, progress, pull requests, latest milestone and Dive in", async () => {
    const w = setup();
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
    });
    w.db.addMilestone("work:w1", "m5", T0 - 20 * MINUTE);
    const building = work({
      tasks: [
        { title: "a", state: "done" },
        { title: "b", state: "building" },
      ],
      criteria: [{ text: "c", status: "passed" }],
      pullRequests: [pr(), pr({ url: `${PR}2`, number: 732, draft: true })],
    });
    await reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [building]));
    await reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [building]));
    expect(w.messenger.posts).toHaveLength(1);
    expect(w.messenger.posts[0]?.thread.root).toBeUndefined();
    expect(cardOf(w)).toEqual({
      workKey: "work:w1",
      state: "in_progress",
      name: "GH-717",
      title: "Supervisor for the command center's sessions",
      link: ISSUE,
      stage: "Building",
      progress: { done: 5, total: 7 },
      actions: [],
      pullRequests: [
        { label: "PR #731", url: PR, state: "open, checks passing" },
        { label: "PR #732", url: `${PR}2`, state: "draft" },
      ],
      latest: { text: "Tasks planned", at: T0 - 20 * MINUTE },
      dive: { sessionId: "s1" },
    });
    expect(w.db.sentRows()).toEqual([
      expect.objectContaining({ kind: "root", ts: w.messenger.posts[0]?.at.id, open: 0 }),
    ]);
  });

  it("edits it in place only when the card changed: still In Progress after 30 minutes with nothing new, Delivered at the end", async () => {
    const w = setup();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [work()]));
    const ts = w.messenger.posts[0]?.at.id;
    await w.reports.handle([], snap(T0, [session()], [work()]));
    expect(updates(w)).toBe(0);
    w.clock.t = T0 + 31 * MINUTE;
    await w.reports.handle([], snap(w.clock.t, [session()], [work()]));
    expect(updates(w)).toBe(0);
    expect(cardOf(w)?.state).toBe("in_progress");
    await w.reports.handle([], snap(w.clock.t, [session()], [work({ stage: "delivered" })]));
    expect(cardOf(w)).toMatchObject({ state: "delivered", progress: { done: 6, total: 6 } });
    expect(updates(w)).toBe(1);
    expect(w.messenger.posts.map((p) => p.at.id)).toEqual([ts]);
  });

  it("posts a new one when Slack says it is gone", async () => {
    const w = setup();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [work()]));
    const first = w.messenger.posts[0]?.at.id;
    w.messenger.update = () => Promise.reject(new MessengerError("gone", "message_not_found"));
    await w.reports.handle(
      [],
      snap(T0, [session()], [work({ tasks: [{ title: "a", state: "done" }] })]),
    );
    const roots = w.db.sentRows().filter((r) => r.kind === "root");
    expect(roots).toHaveLength(1);
    expect(roots[0]?.ts).not.toBe(first);
    expect(w.messenger.posts.at(-1)?.message.kind).toBe("workCard");
  });

  it("shows a second build of the same ticket in the first build's message, and gives another project's its own", async () => {
    const w = setup();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [work()]));
    const second = work({ id: "w2", sessions: ["s2"], stage: "designing", updatedAt: T0 });
    const other = work({ id: "w3", projectDir: "/work/other", sessions: [] });
    const sessions = [session(), session({ id: "s2", workId: "w2" })];
    await w.reports.handle(
      [
        { kind: "root", key: "work:w2" },
        { kind: "root", key: "work:w3" },
      ],
      snap(T0, sessions, [work({ stage: "abandoned" }), second, other]),
    );
    expect(w.messenger.posts).toHaveLength(2);
    expect(cardOf(w)?.stage).toBe("Designing");
    expect(w.messenger.posts[1]?.thread.root).toBeUndefined();
  });

  it("keeps the ticket's thread with its second build, also once the first left the snapshot", async () => {
    const w = setup();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [work()]));
    const root = w.db.roots()[0]?.ts;
    const second = work({ id: "w2", updatedAt: T0 });
    const moved = session({ workId: "w2" });
    await w.reports.handle(
      [{ kind: "root", key: "work:w2" }],
      snap(T0, [moved], [work({ stage: "delivered" }), second]),
    );
    expect(w.db.roots().map((r) => [r.ts, r.work_key])).toEqual([[root, "work:w2"]]);
    const later = snap(T0, [moved], [{ ...second, blockers: [access] }]);
    w.db.saveSnapshot(later, () => T0);
    await w.reports.handle([], later);
    expect(w.db.openSent("blocker").map((r) => r.thread_ts)).toEqual([root]);
    expect(w.reports.overview()?.groups[0]?.builds[0]?.row.thread?.id).toBe(root);
  });

  it("keeps a build in the thread it had before it got the ticket of an earlier build", async () => {
    const w = setup();
    const first = work({ stage: "delivered" });
    const second = work({ id: "w2", ticket: null, updatedAt: T0 });
    const sessions = [session({ workId: "w2" })];
    await w.reports.handle(
      [
        { kind: "root", key: "work:w1" },
        { kind: "root", key: "work:w2" },
      ],
      snap(T0, sessions, [first, second]),
    );
    const own = w.db.roots()[1]?.ts;
    await w.reports.handle([], snap(T0, sessions, [first, { ...second, ticket: "GH-717" }]));
    await w.reports.handle(
      [],
      snap(T0, sessions, [first, { ...second, ticket: "GH-717", blockers: [access] }]),
    );
    expect(w.db.openSent("blocker").map((r) => r.thread_ts)).toEqual([own]);
  });

  it("links two builds of one ticket in progress to the thread they share", async () => {
    const w = setup();
    const both = snap(T0, [session()], [work(), work({ id: "w2", sessions: [], updatedAt: T0 })]);
    w.db.saveSnapshot(both, () => T0);
    await w.reports.handle([{ kind: "root", key: "work:w1" }], both);
    const root = w.db.roots()[0]?.ts;
    const builds = w.reports.overview()?.groups.flatMap((g) => g.builds) ?? [];
    expect(builds.map((b) => b.row.thread?.id)).toEqual([root, root]);
  });
});

describe("a build's status message: four states, actions and progress (status-card design)", () => {
  const withMachine = () => {
    const w = setup();
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
      machine: "mac-mini",
    });
    return { ...w, reports };
  };
  /** `stuck`: the record holds the supervisor's manual-dive blocker beside its own (GH-38). */
  const stateOf = async (sessions: SessionFacts[], record: WorkFacts, stuck = false) => {
    const w = withMachine();
    const blockers = stuck ? [...record.blockers, manualDive] : record.blockers;
    await w.reports.handle(
      [{ kind: "root", key: "work:w1" }],
      snap(T0, sessions, [{ ...record, blockers }]),
    );
    return cardOf(w);
  };

  it("says In Progress while a session works, even with a blocker open, and Delivered once delivered", async () => {
    expect((await stateOf([session()], work()))?.state).toBe("in_progress");
    expect((await stateOf([session()], sdlcWork()))?.state).toBe("in_progress");
    expect((await stateOf([session({ status: "idle" })], work()))?.state).toBe("in_progress");
    expect((await stateOf([session()], work({ stage: "delivered" })))?.state).toBe("delivered");
  });

  it("says Waiting on You when the stopped build waits on a blocker or on a session's prompt", async () => {
    expect((await stateOf([session({ status: "idle" })], sdlcWork()))?.state).toBe(
      "waiting_on_you",
    );
    const prompt = await stateOf([session({ status: "needs_approval" })], work());
    expect(prompt?.state).toBe("waiting_on_you");
    expect(prompt?.actions.map((a) => [a.kind, a.title])).toEqual([
      ["request", "Answer the permission prompt or question of Supervisor build"],
    ]);
  });

  it("says Waiting on You for a session at its usage limit or waiting on a question, with no blocker recorded (GH-38)", async () => {
    expect((await stateOf([session({ status: "usage_limit" })], work()))?.state).toBe(
      "waiting_on_you",
    );
    const asked = session({ status: "waiting_for_input", waitingOn: "Staging or production?" });
    expect((await stateOf([asked], work()))?.state).toBe("waiting_on_you");
    expect(
      (await stateOf([session({ status: "waiting_for_input", waitingOn: null })], work()))?.state,
    ).toBe("in_progress");
  });

  it("says In Progress when a session of another record of the same ticket works, while the newer record holds a blocker (GH-38)", async () => {
    const w = withMachine();
    const older = work({ id: "w1", sessions: ["s1"], updatedAt: T0 - HOUR });
    const newer = work({ id: "w2", sessions: ["s2"], blockers: [access], updatedAt: T0 - MINUTE });
    const both = (s1: SessionFacts["status"]) =>
      snap(
        T0,
        [
          session({ id: "s1", workId: "w1", status: s1 }),
          session({ id: "s2", workId: "w2", status: "idle" }),
        ],
        [older, newer],
      );
    const shown = () => {
      const m =
        w.messenger.calls.findLast((c) => c.method === "update")?.args[1] ??
        w.messenger.posts[0]?.message;
      return typeof m === "object" && m !== null && "card" in m ? m.card : undefined;
    };
    await w.reports.handle([{ kind: "root", key: "work:w1" }], both("working"));
    expect(shown()).toMatchObject({ workKey: "work:w2", state: "in_progress" });
    await w.reports.handle([], both("idle"));
    expect(shown()).toMatchObject({ workKey: "work:w2", state: "waiting_on_you" });
  });

  it("records the manual-dive blocker through ob when the nudges fail, until the record holds it, and clears it once a session works (GH-38)", async () => {
    const w = setup();
    const calls: string[] = [];
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
      records: {
        block: (r) => Promise.resolve(void calls.push(`block ${r.id}`)),
        unblock: (r) => Promise.resolve(void calls.push(`unblock ${r.id}`)),
      },
    });
    const idle = session({ status: "idle", process: null });
    const without = snap(T0, [idle], [work()]);
    const held = snap(T0, [idle], [work({ blockers: [manualDive] })]);
    await reports.handle(
      [{ kind: "blocker", key: "work:w1", cause: "cannot_resume", lastMessage: "" }],
      without,
    );
    expect(calls).toEqual(["block w1"]);
    // Its write failed, or it was never written, as before an upgrade: written again.
    await reports.handle([], without);
    expect(calls).toEqual(["block w1", "block w1"]);
    await reports.handle([], held);
    expect(calls).toEqual(["block w1", "block w1"]);
    await reports.handle(
      [{ kind: "closed", key: "work:w1", cause: "blocker:cannot_resume" }],
      snap(T0, [session()], [work({ blockers: [manualDive] })]),
    );
    expect(calls).toEqual(["block w1", "block w1", "unblock w1"]);
  });

  it("turns a failed-nudge flag left open by the previous version into the manual-dive blocker (GH-38)", async () => {
    const w = setup();
    const calls: string[] = [];
    w.db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: "1.1",
      cause: "blocker:cannot_resume",
      sentAt: T0 - HOUR,
    });
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
      records: {
        block: (r) => Promise.resolve(void calls.push(`block ${r.id}`)),
        unblock: (r) => Promise.resolve(void calls.push(`unblock ${r.id}`)),
      },
    });
    await reports.handle([], snap(T0, [session({ status: "idle", process: null })], [work()]));
    expect(calls).toEqual(["block w1"]);
  });

  it("says Error when only a session the supervisor couldn't get going stops it, with the claude --resume action", async () => {
    const card = await stateOf([session({ status: "idle" })], work(), true);
    expect(card?.state).toBe("error");
    expect(card?.actions).toHaveLength(1);
    expect(card?.actions[0]).toMatchObject({
      kind: "cannot_resume",
      title: "Run `claude --resume s1` on mac-mini",
      item: {
        actions: `${BLOCKER_ASKS.cannot_resume}. To resume it yourself, run \`claude --resume s1\` in \`/work/app\` on mac-mini.`,
      },
    });
    expect((await stateOf([session({ status: "idle" })], sdlcWork(), true))?.state).toBe(
      "waiting_on_you",
    );
  });

  it("counts progress as stages and tasks done of those done and still expected", () => {
    const tasks = (done: number, all: number) =>
      Array.from({ length: all }, (_, i) => ({
        title: `t${i}`,
        state: i < done ? ("done" as const) : ("pending" as const),
      }));
    expect(progressOf(work({ stage: "understanding" }))).toEqual({ done: 0, total: 6 });
    expect(progressOf(work({ stage: "designing" }))).toEqual({ done: 2, total: 6 });
    expect(progressOf(work({ stage: "building", tasks: tasks(2, 4) }))).toEqual({
      done: 6,
      total: 9,
    });
    expect(progressOf(work({ stage: "delivering", tasks: tasks(4, 4) }))).toEqual({
      done: 8,
      total: 9,
    });
    expect(progressOf(work({ stage: "delivered", tasks: tasks(4, 4) }))).toEqual({
      done: 9,
      total: 9,
    });
    expect(progressOf(work({ stage: "abandoned", reached: "designing" }))).toEqual({
      done: 2,
      total: 6,
    });
  });

  it("gives an action's dialog from the card its status message shows, and none for a message or action it doesn't have", async () => {
    const w = withMachine();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], stopped());
    const at = w.messenger.posts[0]?.at ?? { channel: "", id: "" };
    expect(w.reports.actionView(at, 0)).toEqual({
      at,
      workKey: "work:w1",
      name: "GH-717 · Supervisor for the command center's sessions",
      action: {
        kind: "need",
        title: access.needs,
        item: { actions: access.needs, why: null, question: null },
        openedAt: access.opened_at,
      },
      dive: { sessionId: "s1" },
    });
    expect(w.reports.actionView(at, 1)).toBeNull();
    expect(w.reports.actionView({ ...at, id: "nope" }, 0)).toBeNull();
  });
});

describe("one reply for each blocker (quiet-slack design, GH-98)", () => {
  const asked: Blocker = {
    needs: "Pick the database",
    why: "The totals can't be checked without it.",
    question: { text: "Which database?", options: ["Staging", "A copy of production"] },
    opened_at: ISO(T0 - 2 * MINUTE),
    cleared_at: null,
  };
  const halted: SupervisorEvent = { kind: "halted", key: "work:w1", at: T0 };

  it("posts one reply for each blocker under the status message, mentioning the owner, with its buttons", async () => {
    const w = setup(undefined, "U0OWNER");
    const c = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
      owner: () => "U0OWNER",
      lastReply: () => "I **stopped** at the deploy.",
    });
    await c.handle([halted], stopped({ blockers: [access, asked, manualDive] }));
    const [root, ...replies] = w.messenger.posts;
    expect(replies.map((r) => r.thread.root)).toEqual([root?.at.id, root?.at.id, root?.at.id]);
    expect(cardOf(w)?.state).toBe("waiting_on_you");
    expect(cardOf(w)?.actions.map((a) => [a.kind, a.title])).toEqual([
      ["need", "Read access to the staging database"],
      ["need", "Which database?"],
      ["cannot_resume", "Run `claude --resume s1` on this machine"],
    ]);
    const head = {
      kind: "blockers",
      mention: "U0OWNER",
      name: "GH-717 · Supervisor for the command center's sessions",
    };
    expect(replies.map((r) => r.message)).toEqual(
      [
        { actions: access.needs, why: null, question: null },
        {
          actions: asked.needs,
          why: asked.why,
          question: {
            text: "Which database?",
            options: [
              {
                action: "answer_0",
                label: "Staging",
                value: `work:w1 ${asked.opened_at}`,
                style: "primary",
              },
              {
                action: "answer_1",
                label: "A copy of production",
                value: `work:w1 ${asked.opened_at}`,
              },
            ],
          },
        },
        {
          actions: `${BLOCKER_ASKS.cannot_resume}. To resume it yourself, run \`claude --resume s1\` in \`/work/app\` on this machine.`,
          why: "Its last message: I **stopped** at the deploy.",
          question: {
            text: "Resume it, or abandon the build?",
            options: [
              { action: "resume", label: "Resume", value: "work:w1", style: "primary" },
              { action: "abandon", label: "Abandon", value: "work:w1", style: "danger" },
            ],
          },
        },
      ].map((item) => ({ ...head, blockers: [item] })),
    );
  });

  it("lists a session waiting on a request, and gives the build's thread for its card only while stopped", async () => {
    const w = setup();
    const waiting = snap(T0, [session({ status: "needs_approval" })], [work()]);
    w.db.saveSnapshot(waiting, () => T0);
    expect(w.reports.buildThreadOf("s1")).toBeNull();
    await w.reports.handle([halted], waiting);
    const reply = w.messenger.posts[1];
    expect(
      reply?.message.kind === "blockers" ? reply.message.blockers.map((b) => b.actions) : [],
    ).toEqual([
      "Answer the permission prompt or question of the session Supervisor build, posted below.",
    ]);
    expect(w.reports.buildThreadOf("s1")).toEqual({
      channel: w.messenger.posts[0]?.at.channel,
      root: w.messenger.posts[0]?.at.id,
    });
  });

  const replies = (w: ReturnType<typeof setup>) =>
    w.messenger.posts.flatMap((p) => (p.message.kind === "blockers" ? [p.message] : []));
  const asks = (w: ReturnType<typeof setup>) =>
    replies(w).flatMap((r) => r.blockers.map((b) => b.actions));

  it("sends a blocker as soon as it is recorded while the session works, and never again when the build stops, works again, stops again or the command center restarts (GH-98)", async () => {
    const w = setup();
    const working = snap(T0, [session()], [sdlcWork()]);
    await w.reports.handle([accessEvent], working);
    expect(asks(w)).toEqual([access.needs]);
    await w.reports.handle([halted], stopped());
    await w.reports.handle([{ kind: "closed", key: "work:w1", cause: `halted:${T0}` }], working);
    await w.reports.handle([{ kind: "halted", key: "work:w1", at: T0 + HOUR }], stopped());
    const restarted = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve(null) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
    });
    await restarted.handle([], stopped());
    expect(asks(w)).toEqual([access.needs]);
    await restarted.handle([], stopped({ blockers: [access, asked] }));
    expect(asks(w)).toEqual([access.needs, asked.needs]);
  });

  it("closes a blocker's reply once it clears, and leaves the others open (GH-98)", async () => {
    const w = setup();
    await w.reports.handle([], snap(T0, [session()], [sdlcWork({ blockers: [access, asked] })]));
    const cleared = { ...access, cleared_at: ISO(T0) };
    await w.reports.handle([], snap(T0, [session()], [sdlcWork({ blockers: [cleared, asked] })]));
    await w.reports.handle([], snap(T0, [session()], [sdlcWork({ blockers: [cleared, asked] })]));
    expect(replies(w).map((r) => r.closed)).toEqual([
      "Resolved: this no longer waits on you.",
      undefined,
    ]);
  });

  it("tries a blocker's reply again at the next snapshot when the chat refused it (GH-98)", async () => {
    const w = setup();
    const down = refusing(w);
    await w.reports.handle([], stopped());
    down.on = false;
    await w.reports.handle([], stopped());
    await w.reports.handle([], stopped());
    expect(asks(w)).toEqual([access.needs]);
  });

  it("sends a blocker an earlier release listed in a stop's reply only once that reply is settled", async () => {
    const w = setup();
    const { id } = await w.messenger.post(
      { channel: "D1" },
      { kind: "markdown", text: "old stop" },
    );
    w.db.addSent({
      workKey: "work:w1",
      kind: "action",
      channel: "D1",
      ts: id,
      cause: `halted:${T0}`,
      sentAt: T0,
      text: JSON.stringify({
        kind: "blockers",
        mention: "",
        name: "GH-717",
        blockers: [{ actions: access.needs, why: null, question: null }],
      }),
    });
    await w.reports.handle([], stopped());
    expect(asks(w)).toEqual([]);
    const working = snap(T0, [session()], [sdlcWork()]);
    await w.reports.handle([{ kind: "closed", key: "work:w1", cause: `halted:${T0}` }], working);
    await w.reports.handle([], working);
    expect(replies(w).map((r) => [r.blockers[0]?.actions, r.closed])).toEqual([
      [access.needs, "Resolved: this no longer waits on you."],
      [access.needs, undefined],
    ]);
  });

  it("keeps a blocker's one message and its answer while its build is missing from a snapshot", async () => {
    const w = setup();
    await w.reports.handle([], stopped());
    w.db.setAnswer("work:w1", access.opened_at, "Granted", "delivered", T0);
    await w.reports.handle([], snap(T0, []));
    await w.reports.handle([], stopped());
    expect(replies(w).map((r) => [r.blockers[0]?.answered?.words, r.closed])).toEqual([
      ["Granted", undefined],
    ]);
  });

  it("resolves the message of a blocker left open by a build that ended, and sends a new one when the build goes on", async () => {
    const w = setup();
    await w.reports.handle([], stopped());
    await w.reports.handle([], stopped({ stage: "delivered" }));
    expect(replies(w).map((r) => r.closed)).toEqual(["Resolved: this no longer waits on you."]);
    await w.reports.handle([], stopped());
    await w.reports.handle([], stopped());
    expect(replies(w).map((r) => r.closed)).toEqual([
      "Resolved: this no longer waits on you.",
      undefined,
    ]);
  });

  it("posts a session's request that joins a build already stopped on a blocker (GH-98)", async () => {
    const w = setup();
    await w.reports.handle([halted], stopped());
    const waiting = snap(T0, [session({ status: "needs_approval" })], [sdlcWork()]);
    w.db.saveSnapshot(waiting, () => T0);
    expect(w.reports.buildThreadOf("s1")).toBeNull();
    await w.reports.handle([], waiting);
    await w.reports.handle([], waiting);
    expect(asks(w)).toEqual([
      access.needs,
      "Answer the permission prompt or question of the session Supervisor build, posted below.",
    ]);
    expect(w.reports.buildThreadOf("s1")).not.toBeNull();
  });

  it("closes the reply about a request in place when the build works again, and a later stop gets a new reply", async () => {
    const w = setup();
    const waiting = snap(T0, [session({ status: "needs_approval" })], [work()]);
    await w.reports.handle([halted], waiting);
    const reply = w.messenger.posts[1];
    await w.reports.handle(
      [{ kind: "closed", key: "work:w1", cause: `halted:${T0}` }],
      snap(T0, [session()], [work()]),
    );
    const closed = w.messenger.posts[1]?.message;
    expect(closed?.kind === "blockers" ? closed.closed : null).toBe(
      "Resolved: this no longer waits on you.",
    );
    expect(w.db.hasOpenCause("work:w1", `halted:${T0}`)).toBe(false);
    w.clock.t = T0 + HOUR;
    await w.reports.handle([{ kind: "halted", key: "work:w1", at: w.clock.t }], waiting);
    expect(w.messenger.posts).toHaveLength(3);
    expect(w.messenger.posts[2]?.at.id).not.toBe(reply?.at.id);
    expect(w.messenger.posts[2]?.message.kind).toBe("blockers");
  });

  it("records no stop while Slack refuses the reply, so the next snapshot raises it again", async () => {
    const w = setup();
    const down = refusing(w);
    await w.reports.handle([halted], snap(T0, [session({ status: "needs_approval" })], [work()]));
    down.on = false;
    expect(w.db.sentRows().some((r) => r.cause === `halted:${T0}`)).toBe(false);
  });

  it("shows an answered blocker as answered on the status message, the blockers reply and the dialog at once, and as asked again once its answer is gone", async () => {
    const w = setup();
    const record = stopped({ blockers: [asked] });
    w.db.saveSnapshot(record, () => T0);
    await w.reports.handle([halted], record);
    const at = w.messenger.posts[0]?.at ?? { channel: "", id: "" };
    const shown = () => {
      const reply = w.messenger.posts[1]?.message;
      return {
        state: cardOf(w)?.state,
        card: cardOf(w)?.actions[0]?.item.answered,
        reply: reply?.kind === "blockers" ? reply.blockers[0]?.answered : null,
        dialog: w.reports.actionView(at, 0)?.action.item.answered,
      };
    };
    w.db.setAnswer("work:w1", asked.opened_at, "Staging", "sent", T0);
    await w.reports.answerChanged("work:w1");
    const sent = { words: "Staging", delivered: false };
    // The headline follows the open blocker and the idle session, not the answer (SV-R75).
    expect(shown()).toEqual({ state: "waiting_on_you", card: sent, reply: sent, dialog: sent });
    w.db.setAnswer("work:w1", asked.opened_at, "Staging", "delivered", T0);
    await w.reports.answerChanged("work:w1");
    expect(shown().reply).toEqual({ words: "Staging", delivered: true });
    expect(shown().state).toBe("waiting_on_you");
    w.db.removeAnswer("work:w1", asked.opened_at);
    await w.reports.answerChanged("work:w1");
    expect(shown()).toEqual({
      state: "waiting_on_you",
      card: undefined,
      reply: undefined,
      dialog: undefined,
    });
    const reply = w.messenger.posts[1]?.message;
    expect(reply?.kind === "blockers" ? reply.blockers[0]?.question?.options : []).toHaveLength(2);
  });

  it("forgets an answer once the session clears its blocker", async () => {
    const w = setup();
    w.db.setAnswer("work:w1", asked.opened_at, "Staging", "delivered", T0);
    await w.reports.handle([halted], stopped({ blockers: [asked] }));
    expect(w.db.answerOf("work:w1", asked.opened_at)).not.toBeNull();
    const cleared = { ...asked, cleared_at: ISO(T0) };
    await w.reports.handle([], snap(T0, [session()], [sdlcWork({ blockers: [cleared] })]));
    expect(w.db.answerOf("work:w1", asked.opened_at)).toBeNull();
  });
});

describe("a check the runner couldn't deliver", () => {
  it("says in Markdown that the work looks stuck and to send continue from a dive, never why the nudge failed (SV-R54)", () => {
    const text = checkFailedText({
      ticket: "GH-717",
      title: "Carts & totals",
      stage: "building",
      tasks: [],
      criteria: [],
      session: "Supervisor build",
      sessionStatus: "idle",
      pullRequests: [],
    });
    expect(text).toBe(
      `**GH-717 · Carts & totals** looks stuck, and the supervisor's nudge didn't reach it. Dive in from its status message and send "continue" to get it going.`,
    );
  });
});

describe("milestones, kept for the summary (supervisor design, Updates)", () => {
  const m6: SupervisorEvent = {
    kind: "milestone",
    key: "work:w1",
    milestone: 6,
    of: null,
    link: PR,
    detail: null,
  };

  it("posts nothing for a milestone, keeps it in the milestones table, and the next summary lists it", async () => {
    const w = setup();
    await w.reports.handle([m6], snap(T0, [session()], [work()]));
    w.clock.t = T0 + HOUR;
    await w.reports.handle([], snap(w.clock.t, [session()], [work()]));
    expect(w.messenger.posts).toHaveLength(0);
    expect(w.db.sentRows()).toEqual([]);
    expect(w.db.milestonesSince(0)).toEqual([
      expect.objectContaining({ work_key: "work:w1", cause: `m6:${PR}`, at: T0 }),
    ]);
    await w.reports.handle([{ kind: "morning" }], snap(w.clock.t, [session()], [work()]));
    const input = w.inputs.find((i) => i.kind === "summary");
    expect(input?.kind === "summary" ? input.inProgress.map((x) => x.milestones) : null).toEqual([
      [{ name: "Pull request approved", link: PR }],
    ]);
  });
});

describe("the morning summary (supervisor design, Owner's direct messages)", () => {
  it("sends one message of four lists: blockers, asks, done since yesterday, and every build in progress", async () => {
    const w = setup();
    // A project whose profile names two units.
    const dir = mkdtempSync(join(tmpdir(), "cc-reports-project-"));
    mkdirSync(join(dir, ".ouroboros"));
    writeFileSync(
      join(dir, ".ouroboros", "profile.yaml"),
      "project:\n  repo: acme/app\nunits:\n  web:\n    paths:\n      - web/**\n  api:\n    paths:\n      - api/**\nsource_control:\n  trunk: main\n",
    );
    const sessions = [
      session(),
      session({ id: "s2", workId: "w2", status: "idle" }),
      session({
        id: "s3",
        workId: "w3",
        status: "usage_limit",
        usageResetsAt: new Date(2026, 10, 22, 17, 0).getTime(),
      }),
    ];
    const works = [
      // Its session works on: what it recorded is an ask.
      sdlcWork({ projectDir: dir, requirements: "Problem: nobody reads every session." }),
      // Its session has stopped: what it recorded is a blocker.
      sdlcWork({
        id: "w2",
        ticket: "GH-702",
        ticketView: null,
        sessions: ["s2"],
        stage: "designing",
      }),
      sdlcWork({
        id: "w3",
        ticket: "GH-690",
        ticketView: null,
        sessions: ["s3"],
        blockers: [],
      }),
      sdlcWork({
        id: "w4",
        ticket: "GH-650",
        ticketView: null,
        stage: "delivered",
        sessions: [],
        blockers: [],
      }),
    ];
    w.db.addMilestone("work:w2", "m4", T0 - 2 * HOUR);
    w.db.addMilestone("work:w2", "m1", T0 - 30 * HOUR);
    w.db.addMilestone("work:w4", "m9", T0 - 3 * HOUR);
    await w.reports.handle([{ kind: "morning" }], snap(T0, sessions, works));
    // Each open blocker's reply goes out first, under its build's status message.
    expect(w.texts().slice(-2)).toEqual(["WRITTEN", "dashboard"]);
    const input = w.inputs[0];
    expect(input?.kind).toBe("summary");
    if (input?.kind !== "summary") return;
    expect(input.blockers.map((i) => [i.work.ticket, i.needs.map((n) => n.action)])).toEqual([
      ["GH-702", ["Blocker to clear"]],
    ]);
    expect(input.asks.map((i) => [i.work.ticket, i.needs.map((n) => n.ask)])).toEqual([
      ["GH-717", [access.needs]],
    ]);
    expect(input.done.map((i) => [i.work.ticket, i.milestones.map((m) => m.name)])).toEqual([
      ["GH-650", ["Delivered"]],
    ]);
    // A build with a blocker or an ask is still in progress, with what it reached since yesterday.
    expect(
      input.inProgress.map((i) => [i.work.ticket, i.work.stage, i.milestones.map((m) => m.name)]),
    ).toEqual([
      ["GH-717", "building", []],
      ["GH-702", "designing", ["Design ready"]],
      ["GH-690", "building", []],
    ]);
    expect(input.inProgress[0]).toEqual(
      expect.objectContaining({
        ticketLink: "https://github.com/acme/app/issues/717",
        about: "Problem: nobody reads every session.",
        units: ["web", "api"],
        lastChanged: "2026-11-22",
      }),
    );
    // A project with no profile names no unit.
    expect(input.inProgress[1]?.units).toEqual([]);
    // A usage limit is not the owner's to clear: the summary says until when the build is paused (SV-R14).
    expect(input.inProgress.map((i) => i.work.pausedUntil)).toEqual([
      undefined,
      undefined,
      "2026-11-22 17:00",
    ]);
    expect(w.db.sentRows().at(-1)).toEqual(
      expect.objectContaining({ kind: "summary", ts: w.messenger.posts.at(-2)?.at.id }),
    );
  });

  it("joins a build's pull requests still waiting on the owner's review into one ask, also when its session has stopped", async () => {
    const w = setup();
    const second = "https://github.com/acme/app/pull/732";
    const ready = work({
      prs: [PR, second],
      pullRequests: [pr(), pr({ url: second, number: 732 })],
      readyPrs: [PR, second],
    });
    for (const [i, url] of [PR, second].entries())
      w.db.addSent({
        workKey: "work:w1",
        kind: "action",
        channel: "D1",
        ts: `1.${i + 1}`,
        cause: `pr:${url}`,
        sentAt: T0 - HOUR + i,
      });
    await w.reports.handle([{ kind: "morning" }], snap(T0, [session({ status: "idle" })], [ready]));
    const input = w.inputs[0];
    expect(input?.kind).toBe("summary");
    if (input?.kind !== "summary") return;
    expect(input.blockers).toEqual([]);
    expect(input.asks.map((i) => i.needs)).toEqual([
      [
        {
          action: "Pull request ready for your review",
          ask: "Review pull requests #731, #732",
          link: PR,
          inChannel: false,
        },
      ],
    ]);
  });
});

describe("rows an earlier release wrote (supervisor design, What the supervisor keeps)", () => {
  it("closes needs-you and moved messages and deletes the earlier outbox kinds at start, leaving the new ones", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-reports-")), "supervisor.db");
    SupervisorDb.open(file).close();
    // The rows as an earlier release wrote them, with kinds this one no longer has.
    const raw = new DatabaseSync(file);
    for (const [i, kind] of ["needs_you", "moved", "answer"].entries())
      raw
        .prepare("INSERT INTO sent (work_key, kind, channel, ts, sent_at) VALUES (?, ?, ?, ?, ?)")
        .run("work:w1", kind, "D1", `1.${i}`, T0);
    for (const kind of [
      "needs_you",
      "line",
      "check_answer",
      "written",
      "summary",
      "check_failed",
      "action",
    ])
      raw.prepare("INSERT INTO outbox (kind, json, due_at) VALUES (?, ?, ?)").run(kind, "{}", T0);
    raw.close();
    const db = SupervisorDb.open(file);
    dbs.push(db);
    expect(db.sentRows().map((r) => [r.kind, r.open])).toEqual([
      ["needs_you", 0],
      ["moved", 0],
      ["answer", 1],
    ]);
    const check = new DatabaseSync(file);
    const kinds = check
      .prepare("SELECT kind FROM outbox ORDER BY id")
      .all()
      .map((r) => r["kind"]);
    check.close();
    expect(kinds).toEqual(["check_failed", "action"]);
    expect(db.outbox("action")).toHaveLength(1);
  });

  it("moves the milestones an earlier release held for a batch into the milestones table, and drops their outbox rows", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-reports-")), "supervisor.db");
    SupervisorDb.open(file).close();
    const raw = new DatabaseSync(file);
    const held = (milestone: number, link: string | null) =>
      raw
        .prepare("INSERT INTO outbox (kind, json, due_at) VALUES ('milestone', ?, ?)")
        .run(JSON.stringify({ key: "work:w1", milestone, of: null, link, detail: null }), T0);
    held(6, PR);
    held(2, "https://github.com/acme/app/issues/717");
    raw.close();
    const db = SupervisorDb.open(file);
    dbs.push(db);
    expect(db.milestonesSince(0).map((r) => [r.work_key, r.cause, r.at])).toEqual([
      ["work:w1", `m6:${PR}`, T0],
      ["work:w1", "m2", T0],
    ]);
    expect(db.sentRows()).toEqual([]);
    expect(db.outbox("root")).toEqual([]);
  });
});

describe("the dashboard button at the bottom of the morning summary", () => {
  it("posts the Open status dashboard button right after the summary, and no overview", async () => {
    const w = setup();
    const stored = snap(T0, [session()], [work()]);
    w.db.saveSnapshot(stored, () => T0);
    await w.reports.handle([{ kind: "morning" }], stored);
    expect(w.texts()).toEqual(["WRITTEN", "dashboard"]);
  });

  it("posts no button when the summary's post fails", async () => {
    const w = setup();
    const stored = snap(T0, [session()], [work()]);
    w.db.saveSnapshot(stored, () => T0);
    w.messenger.postDm = () => Promise.reject(new Error("slack is down"));
    await w.reports.handle([{ kind: "morning" }], stored);
    expect(w.texts()).toEqual([]);
  });
});

describe("work records that can't be read (supervisor design, Failures) (GH-885)", () => {
  const unreadable = (at: number): Snapshot => ({
    ...snap(at, []),
    obErrors: { "/home/u/shop": "spawn ob ENOENT" },
  });

  it("tells the owner once a day, with the error and the ob it ran, while ob fails", async () => {
    const w = setup();
    const reports = new Reports({
      messenger: w.messenger,
      db: w.db,
      writer: { write: () => Promise.resolve({ text: "WRITTEN" }) },
      settings: () => DEFAULT_SETTINGS,
      log: () => {},
      now: () => w.clock.t,
      obCommand: () => "/copy/bin/ob",
    });
    await reports.handle([], unreadable(w.clock.t));
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("spawn ob ENOENT");
    expect(w.texts()[0]).toContain("/copy/bin/ob");
    expect(w.texts()[0]).toContain("/home/u/shop");
    w.clock.t += 60 * MINUTE;
    await reports.handle([], unreadable(w.clock.t));
    expect(w.texts()).toHaveLength(1);
    w.clock.t += 24 * 60 * MINUTE;
    await reports.handle([], unreadable(w.clock.t));
    expect(w.texts()).toHaveLength(2);
  });

  it("says nothing while ob reads the records", async () => {
    const w = setup();
    await w.reports.handle([], snap(w.clock.t, []));
    expect(w.texts()).toEqual([]);
  });
});

describe("the work overview (quiet-slack design)", () => {
  it("groups builds in progress by project, Waiting on You first, then In Progress, each newest first", () => {
    const w = setup();
    expect(w.reports.overview()).toBeNull();
    const at = (id: string, over: Partial<SessionFacts> = {}) =>
      session({ id, workId: `w${id.slice(1)}`, ...over });
    const sessions = [
      at("s1", { status: "idle", lastEntryAt: T0 - 5 * MINUTE }),
      at("s2", { lastEntryAt: T0 - 2 * HOUR }),
      at("s3", { lastEntryAt: T0 - 3 * MINUTE }),
      at("s5", { projectName: "ouroboros", lastEntryAt: T0 - MINUTE }),
    ];
    const old = { updatedAt: T0 - 3 * HOUR, ticketView: null };
    const works = [
      work({ id: "w1", ticket: "GH-1", sessions: ["s1"], blockers: [access], ...old }),
      work({ id: "w2", ticket: "GH-2", sessions: ["s2"], stage: "designing", ...old }),
      work({
        id: "w3",
        ticket: "GH-3",
        sessions: ["s3"],
        tasks: [
          { title: "a", state: "done" },
          { title: "b", state: "building" },
        ],
        ...old,
      }),
      work({ id: "w4", ticket: "GH-4", sessions: [], stage: "delivered", ...old }),
      work({ id: "w5", ticket: null, projectDir: "/work/ouroboros", sessions: ["s5"], ...old }),
    ];
    w.db.addMilestone("work:w4", "m9", T0 - HOUR);
    w.db.addSent({
      workKey: "work:w1",
      kind: "root",
      channel: "DOWNER",
      ts: "1800000000.000100",
      sentAt: T0,
    });
    w.db.saveSnapshot(snap(T0, sessions, works), () => T0);
    const o = w.reports.overview();
    // A build that needs the owner counts there only, so the counts add up to the builds shown.
    expect(o?.counts).toEqual({ needsYou: 1, inProgress: 3, delivered: 1 });
    expect(o?.more).toBe(0);
    expect(
      o?.groups.map((g) => [
        g.project,
        g.builds.map(({ row: r }) => [r.name, r.state, r.progress]),
      ]),
    ).toEqual([
      [
        "app",
        [
          ["GH-1", "waiting_on_you", "Building"],
          ["GH-3", "in_progress", "Building 1/2 tasks"],
          ["GH-2", "in_progress", "Designing"],
        ],
      ],
      ["ouroboros", [["Supervisor build", "in_progress", "Building"]]],
    ]);
    // Open thread leads to the build's status message; a build without one gets no button.
    expect(o?.groups[0]?.builds[0]?.row).toMatchObject({
      thread: { channel: "DOWNER", id: "1800000000.000100" },
      movedAt: T0 - 5 * MINUTE,
    });
    expect(o?.groups[0]?.builds[1]?.row.thread).toBeNull();
  });

  it("carries each build's status message as it shows, and none for a build without one", () => {
    const w = setup();
    const old = { updatedAt: T0 - 3 * HOUR, ticketView: null };
    const works = [
      work({ id: "w1", ticket: "GH-1", sessions: [], blockers: [access], ...old }),
      work({ id: "w2", ticket: "GH-2", sessions: [], stage: "designing", ...old }),
    ];
    const card: WorkCard = {
      workKey: "work:w1",
      state: "waiting_on_you",
      name: "GH-1",
      title: null,
      link: null,
      stage: "Building",
      progress: { done: 4, total: 5 },
      actions: [],
      pullRequests: [],
      latest: null,
      dive: null,
    };
    w.db.addSent({
      workKey: "work:w1",
      kind: "root",
      channel: "DOWNER",
      ts: "1800000000.000100",
      sentAt: T0,
      text: JSON.stringify(card),
    });
    w.db.saveSnapshot(snap(T0, [], works), () => T0);
    const builds = w.reports.overview()?.groups.flatMap((g) => g.builds);
    expect(builds?.map((b) => [b.row.name, b.card])).toEqual([
      ["GH-1", card],
      ["GH-2", null],
    ]);
  });

  it("shows 20 rows and counts the rest", () => {
    const w = setup();
    const works = Array.from({ length: 23 }, (_, i) =>
      work({ id: `w${i}`, ticket: `GH-${i}`, sessions: [] }),
    );
    w.db.saveSnapshot(snap(T0, [], works), () => T0);
    const o = w.reports.overview();
    expect(o?.groups.flatMap((g) => g.builds)).toHaveLength(20);
    expect(o?.more).toBe(3);
  });
});

describe("one project's overview, for the web app (GH-1143)", () => {
  it("lists the project's builds in progress in the overview's order, then its sessions in no build", () => {
    const w = setup();
    expect(w.reports.projectOverview("/work/app")).toBeNull();
    const sessions = [
      session({ id: "s1", workId: "w1", status: "idle", lastEntryAt: T0 - 5 * MINUTE }),
      session({ id: "s2", workId: "w2", lastEntryAt: T0 - MINUTE }),
      session({ id: "s3", workId: null, title: "Fix the docs", lastEntryAt: T0 - HOUR }),
      session({ id: "s4", workId: null, title: "Try a thing", lastEntryAt: T0 - 2 * MINUTE }),
      session({ id: "s5", workId: null, projectDir: "/work/ouroboros", projectName: "ouroboros" }),
    ];
    const old = { updatedAt: T0 - 3 * HOUR, ticketView: null };
    const works = [
      work({ id: "w1", ticket: "GH-1", sessions: ["s1"], blockers: [access], ...old }),
      work({ id: "w2", ticket: "GH-2", sessions: ["s2"], stage: "designing", ...old }),
      work({ id: "w3", ticket: "GH-3", sessions: [], stage: "delivered", ...old }),
      work({ id: "w4", ticket: "GH-4", sessions: [], projectDir: "/work/ouroboros", ...old }),
    ];
    w.db.saveSnapshot(snap(T0, sessions, works), () => T0);
    const o = w.reports.projectOverview("/work/app");
    expect(o?.builds.map((r) => [r.name, r.state, r.progress, r.sessionId])).toEqual([
      ["GH-1", "waiting_on_you", "Building", "s1"],
      ["GH-2", "in_progress", "Designing", "s2"],
    ]);
    expect(o?.sessions.map((s) => [s.id, s.title, s.movedAt])).toEqual([
      ["s4", "Try a thing", T0 - 2 * MINUTE],
      ["s3", "Fix the docs", T0 - HOUR],
    ]);
  });
});

describe("the dashboard button the supervisor posts on request", () => {
  it("posts the button, and edits nothing as builds move", async () => {
    const w = setup();
    const owner = new OwnerThreads({
      messenger: w.messenger,
      db: w.db,
      machine: "yol-desktop",
      log: () => {},
      peers: () => Promise.resolve(null),
      delivered: () => {},
      askTakeOver: () => Promise.resolve(),
    });
    const moved = async (over: Partial<WorkFacts>) => {
      const s = snap(w.clock.t, [session()], [work(over)]);
      w.db.saveSnapshot(s, () => w.clock.t);
      await w.reports.handle([], s);
    };
    await moved({ stage: "designing" });
    await owner.postDashboard();
    expect(w.messenger.posts.at(-1)?.message).toEqual({ kind: "dashboard" });
    const edits = w.messenger.calls.filter((c) => c.method === "update").length;
    w.clock.t += MINUTE;
    await moved({ stage: "building" });
    expect(w.messenger.calls.filter((c) => c.method === "update").length).toBe(edits);
  });
});

describe("a /ob:hello setup's status message and summary (GH-1153)", () => {
  const question = {
    text: "Which Stripe key?",
    options: ["Use the one in ~/.acme/stripe.env", "Skip"],
  };
  const parked: Blocker = {
    needs: "The api's Stripe key",
    why: "The api's checks call Stripe",
    question,
    opened_at: new Date(T0 - MINUTE).toISOString(),
    cleared_at: null,
  };
  const setupWork = (over: Partial<WorkFacts> = {}) =>
    work({
      kind: "setup",
      ticket: null,
      ticketView: null,
      tasks: [
        { title: "api", state: "done" },
        { title: "web", state: "building" },
      ],
      ...over,
    });

  it("names the work after the project and says Setting up where a build says Building, with setup words for its latest step", async () => {
    const w = setup();
    w.db.addMilestone("work:w1", "m1", T0 - 20 * MINUTE);
    await w.reports.handle(
      [{ kind: "root", key: "work:w1" }],
      snap(T0, [session()], [setupWork()]),
    );
    expect(cardOf(w)).toMatchObject({
      name: "Setting up app",
      title: null,
      stage: "Setting up",
      latest: { text: "Setup started", at: T0 - 20 * MINUTE },
    });
  });

  it("tells the morning summary's writer the work is a setup, and lists its open question as a blocker to clear", async () => {
    const w = setup();
    const blocked = setupWork({ blockers: [parked] });
    await w.reports.handle(
      [{ kind: "need", key: "work:w1", blocker: parked }],
      snap(T0, [session({ status: "waiting_for_input" })], [blocked]),
    );
    await w.reports.handle([{ kind: "morning" }], snap(T0, [session()], [blocked]));
    const input = w.inputs.find((i) => i.kind === "summary");
    const asks = input?.kind === "summary" ? input.asks : [];
    expect(asks.map((a) => [a.work.kind, a.work.title])).toEqual([["setup", "Setting up app"]]);
    expect(asks[0]?.needs.map((n) => [n.action, n.question])).toEqual([
      ["Blocker to clear", question],
    ]);
  });

  it("keeps a build's card as it was: no kind, its ticket's name and Building", async () => {
    const w = setup();
    await w.reports.handle([{ kind: "root", key: "work:w1" }], snap(T0, [session()], [work()]));
    expect(cardOf(w)).toMatchObject({ name: "GH-717", stage: "Building" });
  });
});
