import type { ChatMessage } from "@pixie/command-center-relay";
import { describe, expect, it } from "vitest";
import { Inbox, Requests, Turns } from "../ChatDb.ts";
import { Interruptions } from "./Interruptions.ts";
import { OWNER, threadWorld } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const SECOND = { id: "U0SECOND" };

const setup = (running: (sessionId: string) => boolean = () => false) => {
  const turns = { current: undefined as Turns | undefined };
  // The status line reads the cut-off record, as the service's does through `sessionStatus`.
  const world = threadWorld((sessionId) => ({
    status: turns.current?.isCutOff(sessionId) === true ? "interrupted" : "idle",
    since: 1,
  }));
  turns.current = new Turns(world.db);
  for (const person of [OWNER.id, SECOND.id]) {
    world.threads.insert({
      session_id: S1,
      person,
      channel: `D${person}`,
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
    });
  }
  const inbox = new Inbox(world.db);
  const requests = new Requests(world.db);
  const interruptions = new Interruptions({
    ...world,
    turns: turns.current,
    inbox,
    requests,
    running,
  });
  return { ...world, turns: turns.current, inbox, requests, interruptions };
};

type Post = { thread: { channel: string; root?: string }; message: ChatMessage };
const notices = (posts: Post[]) => posts.filter((p) => p.message.kind === "notice");
const text = (p: Post) => (p.message.kind === "notice" ? p.message.text : "");

describe("Interruptions", () => {
  it("posts one notice in each thread and an interrupted status line when a process ends mid-turn", async () => {
    const { interruptions, messenger, turns } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 4242, at: 10 });
    await interruptions.exited({
      sessionId: S1,
      code: null,
      signal: "SIGKILL",
      reason: "crashed",
      inTurn: true,
    });

    const posted = notices(messenger.posts);
    expect(posted.map((p) => p.thread.channel).sort()).toEqual([`D${OWNER.id}`, `D${SECOND.id}`]);
    for (const p of posted) {
      expect(p.message).toEqual({
        kind: "notice",
        text: "This turn was cut off: the session's process was killed by SIGKILL. Work in progress may be lost. Your next message continues the session.",
      });
    }
    expect(messenger.statuses.map((s) => s.status.status)).toEqual(["interrupted", "interrupted"]);
    expect(turns.openTurns()).toEqual([]);
    expect(turns.isCutOff(S1)).toBe(true);
  });

  it("names the exit code, and the restart for a service that stopped mid-turn", async () => {
    const { interruptions, messenger } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 1, at: 10 });
    await interruptions.exited({
      sessionId: S1,
      code: 3,
      signal: null,
      reason: "crashed",
      inTurn: true,
    });
    interruptions.turnStarted({ sessionId: S1, pid: 2, at: 20 });
    await interruptions.exited({
      sessionId: S1,
      code: null,
      signal: "SIGTERM",
      reason: "service_stopping",
      inTurn: true,
    });
    const texts = notices(messenger.posts).map((p) => text(p));
    expect(texts.filter((t) => t.includes("exited with code 3"))).toHaveLength(2);
    expect(texts.filter((t) => t.includes("the command center restarted"))).toHaveLength(2);
  });

  it("posts nothing for a stop the web app asked for, an idle close, or a turn that ended", async () => {
    const { interruptions, messenger, turns } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 1, at: 10 });
    await interruptions.exited({
      sessionId: S1,
      code: null,
      signal: "SIGTERM",
      reason: "stopped",
      inTurn: true,
    });
    interruptions.turnStarted({ sessionId: S1, pid: 2, at: 20 });
    interruptions.turnEnded({ sessionId: S1 });
    await interruptions.exited({
      sessionId: S1,
      code: 0,
      signal: null,
      reason: "closed",
      inTurn: false,
    });
    expect(notices(messenger.posts)).toHaveLength(0);
    expect(turns.openTurns()).toEqual([]);
    expect(turns.isCutOff(S1)).toBe(false);
  });

  it("at start, cuts off every open turn nothing runs, once, and leaves alone one claude agents lists", async () => {
    const { interruptions, messenger, turns, threads } = setup();
    // What a killed service left: two turns it was running.
    turns.open(S1, 101, 10);
    turns.open(S2, 102, 10);
    threads.insert({
      session_id: S2,
      person: OWNER.id,
      channel: `D${OWNER.id}`,
      root: "2.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
    });

    await interruptions.sweep(new Set([S2]));
    expect(notices(messenger.posts).map((p) => p.thread.root)).toEqual(["1.0", "1.0"]);
    expect(
      notices(messenger.posts).every((p) => text(p).includes("the command center restarted")),
    ).toBe(true);
    expect(turns.openTurns().map((t) => t.session_id)).toEqual([S2]);

    // A second sweep, as after a crash during the first, posts no notice twice.
    await interruptions.sweep(new Set([S2]));
    expect(notices(messenger.posts)).toHaveLength(2);

    // Once claude agents no longer lists it, the left-alone turn is cut off too.
    await interruptions.recheck(new Set());
    expect(notices(messenger.posts).map((p) => p.thread.root)).toEqual(["1.0", "1.0", "2.0"]);
    expect(turns.openTurns()).toEqual([]);
  });

  it("leaves alone a turn this service's runner started before the first connect", async () => {
    const { interruptions, messenger, turns } = setup((sessionId) => sessionId === S1);
    // The web app started a turn before Slack connected; `claude agents` doesn't list `claude -p`.
    interruptions.turnStarted({ sessionId: S1, pid: 7, at: 10 });
    await interruptions.sweep(new Set());
    await interruptions.recheck(new Set());
    expect(notices(messenger.posts)).toHaveLength(0);
    expect(turns.openTurns().map((t) => t.session_id)).toEqual([S1]);
  });

  it("posts a notice a crash during the sweep never posted", async () => {
    const { interruptions, messenger, turns } = setup();
    turns.cutOff(S1, 10, "the command center restarted");
    turns.markNoticed(S1, OWNER.id);
    await interruptions.sweep(new Set());
    expect(notices(messenger.posts).map((p) => p.thread.channel)).toEqual([`D${SECOND.id}`]);
  });

  it("clears the cut-off when the session's next turn starts", async () => {
    const { interruptions, turns } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 1, at: 10 });
    await interruptions.exited({
      sessionId: S1,
      code: 1,
      signal: null,
      reason: "crashed",
      inTurn: true,
    });
    expect(turns.isCutOff(S1)).toBe(true);
    interruptions.turnStarted({ sessionId: S1, pid: 2, at: 20 });
    expect(turns.isCutOff(S1)).toBe(false);
    expect(turns.openTurns()).toEqual([{ session_id: S1, started_at: 20, pid: 2 }]);
  });

  it("at start, marks each message a stop caught still queued, and closes each request left open (GH-273)", async () => {
    const { interruptions, messenger, inbox, requests } = setup();
    inbox.addQueued({
      message_id: "5.0",
      session_id: S1,
      channel: `D${OWNER.id}`,
      root: "1.0",
      queued_at: 10,
    });
    const copies = [
      { channel: `D${OWNER.id}`, id: "3.0" },
      { channel: `D${SECOND.id}`, id: "3.1" },
    ];
    requests.open(
      "R1",
      S1,
      { kind: "permission", requestId: "R1", tool: "Bash", detail: "ls" },
      10,
    );
    for (const at of copies) requests.addCopy("R1", at);

    await interruptions.sweep(new Set());

    const marked = messenger.calls.filter((c) => c.method === "markUndelivered");
    expect(marked.map((c) => c.args[0])).toEqual([{ channel: `D${OWNER.id}`, id: "5.0" }]);
    expect(String(marked[0]?.args[2])).toBe(
      "The command center restarted before this message's turn started. Send it again.",
    );
    const updates = messenger.calls.filter((c) => c.method === "update");
    expect(updates.map((c) => c.args[0])).toEqual(copies);
    for (const u of updates)
      expect(u.args[1]).toMatchObject({
        kind: "permission",
        closed: { reason: "The command center restarted before anyone answered." },
      });
    expect(inbox.queuedFor(S1)).toEqual([]);
    expect(requests.all()).toEqual([]);
  });

  it("marks a queued message undelivered when its session's process ends before its turn (GH-273)", async () => {
    const { interruptions, messenger, inbox } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 1, at: 10 });
    inbox.addQueued({
      message_id: "6.0",
      session_id: S1,
      channel: `D${OWNER.id}`,
      root: "1.0",
      queued_at: 11,
    });
    await interruptions.exited({
      sessionId: S1,
      code: null,
      signal: "SIGKILL",
      reason: "crashed",
      inTurn: true,
    });
    const marked = messenger.calls.filter((c) => c.method === "markUndelivered");
    expect(marked.map((c) => c.args[0])).toEqual([{ channel: `D${OWNER.id}`, id: "6.0" }]);
    expect(inbox.queuedFor(S1)).toEqual([]);
  });

  it("gives a waiting message the reason a resume found later failed (GH-717)", async () => {
    const { interruptions, messenger, inbox } = setup();
    inbox.addQueued({ message_id: "10.0", session_id: S1, channel: "G1", root: "", queued_at: 13 });
    await interruptions.exited({
      sessionId: S1,
      code: null,
      signal: null,
      reason: "crashed",
      inTurn: false,
      error: { kind: "folder_missing", detail: "the folder is gone" },
    });
    const reasons = messenger.calls
      .filter((c) => c.method === "markUndelivered")
      .map((c) => c.args[2]);
    expect(reasons).toEqual(["The session's folder is gone: the folder is gone"]);
    expect(inbox.queuedFor(S1)).toEqual([]);
  });

  it("at start leaves a message waiting on a take-over question to that question's own reply (GH-717)", async () => {
    const { interruptions, messenger, inbox } = setup();
    inbox.addQueued({ message_id: "10.0", session_id: S1, channel: "G1", root: "", queued_at: 13 });
    inbox.holdForTakeOver("10.0", "go on");
    await interruptions.sweep(new Set());
    expect(messenger.calls.filter((c) => c.method === "markUndelivered")).toEqual([]);
    expect(inbox.takeoverFor(S1)).toHaveLength(1);
  });

  it("keeps a waiting message when the runner closed the process itself, since it goes to the resumed one (GH-273)", async () => {
    const { interruptions, messenger, inbox } = setup();
    interruptions.turnStarted({ sessionId: S1, pid: 1, at: 10 });
    interruptions.turnEnded({ sessionId: S1 });
    // Held for a close at the turn's end, for a new effort level, or being handed over as an idle process closes.
    inbox.addQueued({
      message_id: "7.0",
      session_id: S1,
      channel: `D${OWNER.id}`,
      root: "1.0",
      queued_at: 12,
    });
    await interruptions.exited({
      sessionId: S1,
      code: 0,
      signal: null,
      reason: "closed",
      inTurn: false,
    });
    expect(messenger.calls.filter((c) => c.method === "markUndelivered")).toEqual([]);
    expect(inbox.queuedFor(S1).map((q) => q.message_id)).toEqual(["7.0"]);
  });
});
