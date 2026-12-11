import { LIVE } from "@pixie/command-center-relay";
import { describe, expect, it } from "vitest";
import type { ThreadRow } from "../ChatDb.ts";
import { DIVE_IDLE_MS, Dives } from "./Dives.ts";
import { OWNER, threadWorld } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const MINUTE = 60_000;
const TRIGGER = { id: "T1" };

const setup = () => {
  const world = threadWorld();
  world.messenger.dmOwner = OWNER.id;
  const clock = { now: 1_000_000 };
  const opened: ThreadRow[] = [];
  const dives = new Dives({
    messenger: world.messenger,
    threads: world.threads,
    owners: [OWNER.id],
    sessionOf: (id) =>
      Promise.resolve(id === "gone" ? null : { name: `Fix ${id}`, projectDir: "/w/app" }),
    open: async (row) => {
      opened.push(row);
      // What the recap and status line post in the thread.
      await world.messenger.post(
        { channel: row.channel, root: row.root },
        { kind: "reply", text: "recap" },
      );
    },
    now: () => clock.now,
  });
  return { ...world, dives, clock, opened };
};

/** The thread of the `n`th live conversation the test opened. */
const liveAt = (w: ReturnType<typeof setup>, n: number) => {
  const opened = w.messenger.lives[n];
  if (opened === undefined) throw new Error(`no live conversation ${n}`);
  return opened.thread;
};

describe("Dives", () => {
  const click = (sessionId: string, push = false, person = OWNER) => ({
    person,
    sessionId,
    trigger: TRIGGER,
    push,
  });

  it("Dive in opens the session's live conversation in a modal, posts nothing in the direct messages, and brings it up to date", async () => {
    const w = setup();
    await w.dives.clicked(click(S1));
    expect(w.messenger.lives).toHaveLength(1);
    const thread = liveAt(w, 0);
    expect(thread.channel).toBe(LIVE);
    expect(w.messenger.lives[0]).toMatchObject({
      live: { sessionId: S1, name: `Fix ${S1}` },
      push: false,
    });
    expect(w.threads.get(S1, OWNER.id)).toMatchObject({
      channel: LIVE,
      root: thread.root,
      project_dir: "/w/app",
    });
    expect(w.opened).toHaveLength(1);
    expect(w.messenger.posts.map((p) => p.thread)).toEqual([thread]);
    expect(w.dives.of(thread)?.session_id).toBe(S1);
  });

  it("pushes the modal over the dialog the click came from", async () => {
    const w = setup();
    await w.dives.clicked(click(S1, true));
    expect(w.messenger.lives[0]?.push).toBe(true);
  });

  it("opens one modal for two clicks at once, and a later click opens a new one and ends the old", async () => {
    const w = setup();
    await Promise.all([w.dives.clicked(click(S1)), w.dives.clicked(click(S1))]);
    expect(w.messenger.lives).toHaveLength(1);
    const old = liveAt(w, 0);
    await w.dives.clicked(click(S1));
    expect(w.messenger.lives).toHaveLength(2);
    expect(w.messenger.calls.filter((c) => c.method === "endLive").map((c) => c.args[0])).toEqual([
      old,
    ]);
    expect(w.threads.allThreads().map((r) => r.root)).toEqual([liveAt(w, 1).root]);
  });

  it("takes Dive in only from an owner, and only for a session in a project", async () => {
    const w = setup();
    await w.dives.clicked(click(S1, false, { id: "USTRANGER" }));
    await w.dives.clicked(click("gone"));
    expect(w.messenger.lives).toHaveLength(0);
  });

  it("closing the modal ends the live conversation and stops following the session", async () => {
    const w = setup();
    await w.dives.clicked(click(S1));
    const thread = liveAt(w, 0);
    w.dives.closed({ thread });
    expect(w.threads.get(S1, OWNER.id)).toBeNull();
    expect(w.messenger.deleted).toHaveLength(0);
  });

  it("ends a live conversation after 30 minutes with no new message, showing it ended", async () => {
    const w = setup();
    await w.dives.clicked(click(S1));
    await w.dives.clicked(click(S2));
    w.clock.now += 20 * MINUTE;
    w.dives.active(S2);
    w.clock.now += DIVE_IDLE_MS - 20 * MINUTE - 1;
    await w.dives.endIdle();
    expect(w.threads.allThreads()).toHaveLength(2);
    w.clock.now += 1;
    await w.dives.endIdle();
    expect(w.threads.allThreads().map((r) => r.session_id)).toEqual([S2]);
    expect(w.messenger.calls.filter((c) => c.method === "endLive").map((c) => c.args[0])).toEqual([
      liveAt(w, 0),
    ]);
  });

  it("at start, ends every live conversation the last run left open, and drops a live thread from before without deleting it", async () => {
    const w = setup();
    await w.dives.clicked(click(S1));
    w.threads.insert({
      session_id: S2,
      person: OWNER.id,
      channel: "DOLD",
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
      link: null,
    });
    const next = new Dives({
      messenger: w.messenger,
      threads: w.threads,
      owners: [OWNER.id],
      sessionOf: () => Promise.resolve(null),
      open: () => Promise.resolve(),
    });
    await next.sweep();
    expect(w.threads.allThreads()).toHaveLength(0);
    expect(w.messenger.calls.filter((c) => c.method === "endLive").map((c) => c.args[0])).toEqual([
      liveAt(w, 0),
    ]);
    expect(w.messenger.deleted).toHaveLength(0);
  });
});
