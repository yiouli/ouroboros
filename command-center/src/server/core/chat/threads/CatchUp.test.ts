import { describe, expect, it } from "vitest";
import { CatchUp, RECAP_MESSAGES } from "./CatchUp.ts";
import { OWNER, threadWorld } from "./testWorld.ts";
import { entriesAfter, type MirrorEntry } from "./transcriptEntries.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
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

const HOUR = 3_600_000;
const LAST = Date.UTC(2026, 9, 30, 12);

const setup = (
  transcript: MirrorEntry[] = [
    { uuid: "a", kind: "user", text: "fix it", at: LAST - 2 * HOUR },
    { uuid: "b", kind: "reply", text: "Fixed.", at: LAST - HOUR },
    { uuid: "c", kind: "reply", text: "Tests pass.", at: LAST },
  ],
) => {
  const world = threadWorld();
  world.threads.insert(row);
  const catchUp = new CatchUp({
    ...world,
    entriesAfter: (_id, uuid) => entriesAfter(transcript, uuid),
    originOf: () => "terminal",
  });
  return { ...world, catchUp };
};

describe("CatchUp", () => {
  it("posts one catch-up message holding the session's messages, typed ones quoted, then the status line below it", async () => {
    const w = setup();
    await w.catchUp.run(row);
    expect(w.messenger.posts.map((p) => p.message)).toEqual([
      {
        kind: "catchUp",
        omitted: 0,
        messages: [
          { kind: "elsewhere", text: "fix it", from: "terminal" },
          { kind: "reply", text: "Fixed." },
          { kind: "reply", text: "Tests pass." },
        ],
      },
    ]);
    expect(w.threads.get(S1, OWNER.id)?.mirrored_entry).toBe("c");
    expect(w.messenger.statuses).toHaveLength(1);
    // Nothing new since: no second catch-up, only the status line.
    await w.catchUp.run(row);
    expect(w.messenger.posts).toHaveLength(1);
  });

  it("keeps only the messages from the 24 hours before the session's last one, counting the older ones as omitted", async () => {
    const transcript: MirrorEntry[] = Array.from({ length: 70 }, (_, i) => ({
      uuid: `e${i}`,
      kind: "reply" as const,
      text: `reply ${i}`,
      // The first 20 are more than a day before the last.
      at: i < 20 ? LAST - 48 * HOUR + i : LAST - 50 + i,
    }));
    const w = setup(transcript);
    await w.catchUp.run(row);
    const posted = w.messenger.posts.map((p) => p.message);
    expect(posted).toHaveLength(1);
    const [only] = posted;
    expect(only?.kind === "catchUp" && only.omitted).toBe(20);
    expect(only?.kind === "catchUp" && only.messages.map((m) => m.text)).toEqual(
      Array.from({ length: 50 }, (_, i) => `reply ${i + 20}`),
    );
  });

  it("posts nothing but the status line when the gap holds nothing to show", async () => {
    const w = setup([{ uuid: "x", kind: "other", at: LAST }]);
    await w.catchUp.run(row);
    expect(w.messenger.posts).toEqual([]);
    expect(w.threads.get(S1, OWNER.id)?.mirrored_entry).toBe("x");
    expect(w.messenger.statuses).toHaveLength(1);
  });

  it("after a reconnect, catches up each thread its session moved on in, once, and only those", async () => {
    const w = setup();
    w.threads.setMirrored(S1, OWNER.id, "a");
    w.threads.insert({
      ...row,
      person: "U0OTHER",
      channel: "DO",
      root: "2.0",
      mirrored_entry: "c",
    });
    w.threads.insert({
      ...row,
      session_id: "22222222-2222-4222-8222-222222222222",
      person: "U0NEW",
      channel: "DN",
      root: "3.0",
      pending_start: true,
    });
    const prepared: string[] = [];
    await w.catchUp.reconnected((r) => {
      prepared.push(r.person);
      return Promise.resolve();
    });
    expect(w.messenger.posts.map((p) => [p.thread.channel, p.message.kind])).toEqual([
      ["DU", "catchUp"],
    ]);
    // A New session thread whose session hasn't started has nothing to catch up on.
    expect(prepared.sort()).toEqual([OWNER.id, "U0OTHER"].sort());
  });

  it("runs one catch-up at a time when Slack reconnects again before the last one finished (GH-291)", async () => {
    const w = setup();
    let prepares = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const prepare = async () => {
      prepares++;
      await gate;
    };
    const first = w.catchUp.reconnected(prepare);
    const second = w.catchUp.reconnected(prepare);
    const third = w.catchUp.reconnected(prepare);
    release();
    await Promise.all([first, second, third]);
    // One pass for the run in flight, and at most one more for the reconnects that came during it.
    expect(prepares).toBeLessThanOrEqual(2);
    expect(w.messenger.posts.filter((p) => p.message.kind === "catchUp")).toHaveLength(1);
  });
});

describe("CatchUp.recap", () => {
  it("posts the context window as one message keeping the newest 20, counting the older ones as omitted, then the status line", async () => {
    const w = setup([]);
    const window: MirrorEntry[] = Array.from({ length: 45 }, (_, i) => ({
      uuid: `r${i}`,
      kind: "reply",
      text: `reply ${i}`,
    }));
    await w.catchUp.recap(row, [{ uuid: "t", kind: "other" }, ...window]);
    const [post] = w.messenger.posts;
    expect(post?.message).toMatchObject({ kind: "catchUp", omitted: 25 });
    const messages = post?.message.kind === "catchUp" ? post.message.messages : [];
    expect(messages).toHaveLength(RECAP_MESSAGES);
    expect(messages[0]).toEqual({ kind: "reply", text: "reply 25" });
    expect(w.threads.get(S1, OWNER.id)?.mirrored_entry).toBe("r44");
    expect(w.messenger.statuses).toHaveLength(1);
  });

  it("shows the owner's own messages from an earlier live conversation as theirs, since a new modal starts empty (GH-1111)", async () => {
    const w = setup([]);
    w.threads.recordDelivery(S1, "reply with pineapple", Date.now());
    await w.catchUp.recap(row, [
      { uuid: "a", kind: "user", text: "reply with pineapple" },
      { uuid: "b", kind: "reply", text: "pineapple" },
    ]);
    const [post] = w.messenger.posts;
    expect(post?.message).toMatchObject({
      kind: "catchUp",
      messages: [
        { kind: "elsewhere", text: "reply with pineapple", from: "you" },
        { kind: "reply", text: "pineapple" },
      ],
    });
  });

  it("posts only the status line for a session with nothing in its context window", async () => {
    const w = setup([]);
    await w.catchUp.recap(row, []);
    expect(w.messenger.posts).toHaveLength(0);
    expect(w.messenger.statuses).toHaveLength(1);
  });
});
