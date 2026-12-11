import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTLE_MS } from "./StatusLine.ts";
import { OWNER, threadWorld } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const setup = () => {
  let current: "working" | "waiting_for_input" = "working";
  const world = threadWorld(() => ({ status: current, since: 1 }));
  const row = {
    session_id: S1,
    person: OWNER.id,
    channel: "DU",
    root: "1.0",
    project_dir: "/w/app",
    mirrored_entry: null,
    pending_start: false,
    status_message: null,
  };
  world.threads.insert(row);
  return { ...world, row, setStatus: (s: typeof current) => (current = s) };
};

/** The ids of the thread's messages in posting order: posts and the status line. */
const lastMessage = (w: ReturnType<typeof setup>) =>
  [...w.messenger.posts.map((p) => p.at.id), ...w.messenger.statuses.map((s) => s.at.id)]
    .sort()
    .at(-1);

describe("StatusLine", () => {
  it("posts nothing in a dormant thread (GH-359)", async () => {
    const { messenger, threads, status } = threadWorld();
    const dormant = {
      session_id: "s1",
      person: "U0OWNER",
      channel: "D1",
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
      dormant: true,
    };
    threads.insert(dormant);
    await status.set(dormant);
    await status.changed("s1");
    expect(messenger.statuses).toHaveLength(0);
  });

  it("is the thread's last message 3 seconds after the last post", async () => {
    const w = setup();
    await w.status.set(w.row);
    await w.messenger.post({ channel: "DU", root: "1.0" }, { kind: "reply", text: "one" });
    w.status.posted(w.row);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1000);
    await w.messenger.post({ channel: "DU", root: "1.0" }, { kind: "reply", text: "two" });
    w.status.posted(w.row);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1000);
    // Not yet: the second post restarted the wait.
    expect(lastMessage(w)).toBe(w.messenger.posts.at(-1)?.at.id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.messenger.statuses).toHaveLength(1);
    expect(lastMessage(w)).toBe(w.messenger.statuses[0]?.at.id);
    expect(w.threads.get(S1, OWNER.id)?.status_message).toBe(w.messenger.statuses[0]?.at.id);
  });

  it("edits the line in place on a status change, and moves it at once when a turn ends", async () => {
    const w = setup();
    await w.status.set(w.row);
    const first = w.messenger.statuses[0]?.at.id;
    w.setStatus("waiting_for_input");
    await w.status.changed(S1);
    expect(w.messenger.statuses.map((s) => s.at.id)).toEqual([first]);
    expect(w.messenger.statuses[0]?.status.status).toBe("waiting_for_input");
    await w.messenger.post({ channel: "DU", root: "1.0" }, { kind: "reply", text: "done" });
    w.status.posted(w.row);
    await w.status.turnEnded(S1);
    expect(lastMessage(w)).toBe(w.messenger.statuses[0]?.at.id);
  });

  it("shows every posted line's current status again, in place, after a reconnect", async () => {
    const w = setup();
    await w.status.set(w.row);
    const first = w.messenger.statuses[0]?.at.id;
    await w.status.disconnectAll(5);
    w.setStatus("waiting_for_input");
    await w.status.refreshAll();
    const last = w.messenger.statuses.at(-1);
    expect(last?.status.status).toBe("waiting_for_input");
    expect(last?.at.id).toBe(first);
  });

  it("says disconnected, in place, on every thread's line when the service stops", async () => {
    const w = setup();
    await w.status.set(w.row);
    const first = w.messenger.statuses[0]?.at.id;
    w.threads.insert({ ...w.row, person: "U0OTHER", channel: "DO", root: "2.0" });
    await w.status.disconnectAll(5);
    const last = w.messenger.statuses.at(-1);
    expect(last?.status).toEqual({ status: "disconnected", since: 5 });
    expect(last?.at.id).toBe(first);
    // A thread with no line yet gets none: it never showed a status.
    expect(w.messenger.statuses.filter((s) => s.status.status === "disconnected")).toHaveLength(1);
  });

  it("carries the session's settings on the line, also while delivery overrides the status (GH-273)", async () => {
    const settings = {
      model: "opus",
      effort: null,
      permissionMode: "auto",
      editable: true,
      sessionId: S1,
    };
    const world = threadWorld(() => ({ status: "working", since: 1, settings }));
    const row = {
      session_id: S1,
      person: OWNER.id,
      channel: "DU",
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
    };
    world.threads.insert(row);
    await world.status.set(row);
    await world.status.override(S1, "queued");
    // Each line as set, in order; the fake keeps only the latest edit of a line.
    const lines = world.messenger.calls
      .filter((c) => c.method === "setStatus")
      .map((c) => c.args[1]);
    expect(lines).toMatchObject([
      { status: "working", settings },
      { status: "queued", settings },
    ]);
  });
});
