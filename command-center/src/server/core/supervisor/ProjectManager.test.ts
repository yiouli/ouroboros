import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import {
  type Conversation,
  NOTHING,
  ownerSessions,
  PASSING_ON,
  ProjectManager,
  RECORDED,
  runFailure,
  syncsDue,
} from "./ProjectManager.ts";
import type { Snapshot, WorkFacts } from "./Snapshot.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const T0 = new Date(2026, 11, 4, 14, 0).getTime();

const work = (over: Partial<WorkFacts> = {}): WorkFacts => ({
  id: "w1",
  projectDir: "/work/app",
  ticket: "GH-1017",
  stage: "designing",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  updatedAt: T0,
  sessions: ["s1"],
  ticketView: null,
  pullRequests: [],
  ticketReadAt: null,
  ticketReadFor: null,
  trackerError: null,
  readyPrs: [],
  reached: "designing",
  prsRead: true,
  ...over,
});

const snap = (works: WorkFacts[]): Snapshot => ({
  at: T0,
  sessions: {},
  work: Object.fromEntries(works.map((w) => [w.id, w])),
  obErrors: {},
});

const pr = (state: "open" | "merged") => ({
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  state,
  draft: false,
  checks: "passing" as const,
  reviewDecision: null,
  updatedAt: "2026-12-04T14:00:00Z",
});

const setup = (o: { run?: () => Promise<void> } = {}) => {
  const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-pm-")), "supervisor.db"));
  const transcript: MirrorEntry[] = [];
  const runs: { dir: string; conversation: Conversation }[] = [];
  let running = 0;
  let overlapped = false;
  const pm = new ProjectManager({
    db,
    entries: (_sessionId, after) => {
      const from = after === null ? 0 : transcript.findIndex((e) => e.uuid === after) + 1;
      return transcript.slice(from);
    },
    run: async (dir, conversation) => {
      running += 1;
      overlapped ||= running > 1;
      runs.push({ dir, conversation });
      await Promise.resolve();
      running -= 1;
      await o.run?.();
    },
    log: () => {},
  });
  return { db, transcript, runs, pm, overlapped: () => overlapped };
};

describe("syncsDue (GH-1017)", () => {
  it("syncs a build when its stage changes or one of its pull requests merges, and at nothing else", () => {
    expect(syncsDue(snap([work()]), snap([work({ stage: "planning_tasks" })]))).toEqual(["w1"]);
    expect(
      syncsDue(
        snap([work({ pullRequests: [pr("open")] })]),
        snap([work({ pullRequests: [pr("merged")] })]),
      ),
    ).toEqual(["w1"]);
    expect(syncsDue(snap([work()]), snap([work({ updatedAt: T0 + 1 })]))).toEqual([]);
    // A build first seen is synced at its next stage change, not on sight.
    expect(syncsDue(snap([]), snap([work()]))).toEqual([]);
  });
});

describe("runFailure (GH-1017)", () => {
  it("passes a run only when the skill's last line says it recorded the decisions or found none (teeth)", () => {
    expect(runFailure(`Pushed gh-7/decisions.\n${RECORDED}\n`)).toBeNull();
    expect(runFailure(NOTHING)).toBeNull();
    // Seen live: a run that found the owner's answers but had no area to record them in exited 0.
    expect(
      runFailure("I recorded nothing, because this build has nowhere to put its decisions."),
    ).toContain("nowhere to put its decisions");
    expect(runFailure("")).not.toBeNull();
  });
});

describe("ownerSessions (GH-63)", () => {
  it("names each session the owner's words came into, once, and no session of only the build's replies", () => {
    const say = (from: "owner" | "build", session: string) => ({
      from,
      session,
      at: null,
      relayed: false,
      text: "Use the staging database.",
    });
    const conversation = (messages: Conversation["messages"]): Conversation => ({
      work: "w1",
      since: null,
      until: null,
      messages,
    });
    expect(
      ownerSessions(
        conversation([
          say("owner", "s1"),
          say("build", "s2"),
          say("owner", "s3"),
          say("owner", "s1"),
        ]),
      ),
    ).toEqual({ OB_OWNER_SESSIONS: "s1,s3" });
    expect(ownerSessions(conversation([say("build", "s2")]))).toEqual({ OB_OWNER_SESSIONS: "" });
  });
});

describe("ProjectManager (GH-1017)", () => {
  it("hands the skill the owner's messages, relayed ones included, and the build's replies, without the supervisor's nudges (teeth)", async () => {
    const w = setup();
    w.transcript.push(
      { uuid: "a", kind: "user", text: "Build the keep-working supervisor.", at: T0 },
      { uuid: "b", kind: "reply", text: "I'll store sync points by session.", at: T0 + 1 },
      {
        uuid: "c",
        kind: "user",
        text: "From the command center's supervisor, not the owner, at 14:05: carry on.",
        at: T0 + 2,
      },
      { uuid: "d", kind: "user", text: `${PASSING_ON}:\n\nUse the staging database.`, at: T0 + 3 },
      { uuid: "e", kind: "other", at: T0 + 4 },
    );
    w.pm.observe(snap([work()]), snap([work({ stage: "planning_tasks" })]));
    await w.pm.idle();
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]?.dir).toBe("/work/app");
    expect(w.runs[0]?.conversation).toMatchObject({
      work: "w1",
      messages: [
        {
          from: "owner",
          session: "s1",
          relayed: false,
          text: "Build the keep-working supervisor.",
        },
        { from: "build", session: "s1", text: "I'll store sync points by session." },
        { from: "owner", session: "s1", relayed: true, text: "Use the staging database." },
      ],
    });
  });

  it("starts the next sync where the last one ended, and runs nothing when nothing new was said", async () => {
    const w = setup();
    w.transcript.push({ uuid: "a", kind: "user", text: "First.", at: T0 });
    w.pm.observe(snap([work()]), snap([work({ stage: "planning_tasks" })]));
    await w.pm.idle();
    w.pm.observe(snap([work({ stage: "planning_tasks" })]), snap([work({ stage: "building" })]));
    await w.pm.idle();
    expect(w.runs).toHaveLength(1);
    w.transcript.push({ uuid: "b", kind: "reply", text: "Second.", at: T0 + 1 });
    w.pm.observe(snap([work({ stage: "building" })]), snap([work({ stage: "delivering" })]));
    await w.pm.idle();
    expect(w.runs.at(-1)?.conversation.messages.map((m) => m.text)).toEqual(["Second."]);
  });

  it("tries a failed sync again from the same place at the next sync point", async () => {
    let fail = true;
    const w = setup({
      run: () => (fail ? Promise.reject(new Error("claude exited 1")) : Promise.resolve()),
    });
    w.transcript.push({ uuid: "a", kind: "user", text: "First.", at: T0 });
    w.pm.observe(snap([work()]), snap([work({ stage: "planning_tasks" })]));
    await w.pm.idle();
    fail = false;
    w.pm.observe(snap([work({ stage: "planning_tasks" })]), snap([work({ stage: "building" })]));
    await w.pm.idle();
    expect(w.runs.map((r) => r.conversation.messages.map((m) => m.text))).toEqual([
      ["First."],
      ["First."],
    ]);
  });

  it("runs one sync at a time", async () => {
    const w = setup();
    w.transcript.push({ uuid: "a", kind: "user", text: "First.", at: T0 });
    const two = [work(), work({ id: "w2", sessions: ["s2"] })];
    w.pm.observe(snap(two), snap(two.map((x) => ({ ...x, stage: "building" as const }))));
    await w.pm.idle();
    expect(w.runs).toHaveLength(2);
    expect(w.overlapped()).toBe(false);
  });
});
