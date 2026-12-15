import { describe, expect, it } from "vitest";
import type { Messenger } from "../src/messenger.js";
import { ALICE, FakeMessenger } from "../src/testing.js";

// The fake the chat threads are tested against, used through the interface.

describe("FakeMessenger", () => {
  it("keeps one status line that moves to the bottom", async () => {
    const fake = new FakeMessenger();
    const messenger: Messenger = fake;
    const thread = { channel: "G1" };
    const line = await messenger.setStatus(thread, { status: "working", since: 1 });
    await messenger.post(thread, { kind: "reply", text: "done" });
    const moved = await messenger.setStatus(thread, { status: "idle", since: 2 }, line, true);
    expect(fake.statuses.map((s) => s.at.id)).toEqual([moved.id]);
  });
});

describe("FakeMessenger take-over questions (GH-717)", () => {
  it("records each question and its outcome, and plays a click on it", async () => {
    const fake = new FakeMessenger();
    const messenger: Messenger = fake;
    const answered: string[] = [];
    await fake.start({ onStatusAsked: () => ({ note: "" }), onConnected() {}, onDisconnected() {}, onSettingsClicked() {}, onSettingsSaved() {}, onRequestAnswer() {}, onDirectMessage() {}, onDmButtonClicked() {}, onTakeOverAnswered: (e) => answered.push(`${e.person.id} ${e.sessionId} ${e.at.id} ${e.confirm}`) });
    const at = await messenger.askTakeOver({ channel: "G1" }, { sessionId: "s1", where: "background" });
    expect(fake.takeOvers).toEqual([{ to: { channel: "G1" }, at, sessionId: "s1", where: "background", outcome: null }]);
    await messenger.updateTakeOver(at, "cancelled");
    expect(fake.takeOvers[0]?.outcome).toBe("cancelled");
    fake.answerTakeOver({ id: "U1" }, at, true);
    expect(answered).toEqual([`U1 s1 ${at.id} true`]);
  });
});

describe("FakeMessenger direct messages (GH-717)", () => {
  it("posts in the owner's direct messages, records thread statuses, plays direct messages, and reads them back", async () => {
    const fake = new FakeMessenger();
    const messenger: Messenger = fake;
    const direct: string[] = [];
    await fake.start({ onStatusAsked: () => ({ note: "" }), onConnected() {}, onDisconnected() {}, onSettingsClicked() {}, onSettingsSaved() {}, onRequestAnswer() {}, onTakeOverAnswered() {}, onDmButtonClicked() {}, onDirectMessage: (m) => direct.push(`${m.text} @${m.thread.root ?? "top"}`) });
    const dm = await messenger.ownerDm();
    expect(dm).toEqual({ id: `D${ALICE}` });
    const report = await messenger.postDm("Needs you");
    await messenger.postDm("an answer", report.id);
    expect(fake.posts.map((p) => [p.thread, p.message])).toEqual([
      [{ channel: dm.id }, { kind: "markdown", text: "Needs you" }],
      [{ channel: dm.id, root: report.id }, { kind: "markdown", text: "an answer" }],
    ]);
    const thread = { channel: dm.id, root: report.id };
    await messenger.setThreadStatus(thread, "is checking…");
    expect(fake.threadStatuses).toEqual([{ thread, status: "is checking…" }]);

    const T = 1_800_000_000_000;
    const old = fake.directMessage("before", undefined, { sentAt: T });
    const top = fake.directMessage("what needs me?", undefined, { sentAt: T + 1 });
    const reply = fake.directMessage("and this one?", report.id, { sentAt: T + 2 });
    // Missed while disconnected: in history, never played.
    const missed = fake.directMessage("missed", report.id, { play: false, sentAt: T + 3 });
    expect(direct).toEqual(["before @top", "what needs me? @top", `and this one? @${report.id}`]);
    const got = await messenger.dmHistory(old.sentAt + 1, [report.id]);
    expect(got.map((m) => m.text)).toEqual([top.text, reply.text, missed.text]);
    // A reply under a root not asked for is left out.
    expect((await messenger.dmHistory(old.sentAt + 1, [])).map((m) => m.text)).toEqual([top.text]);
  });
});

describe("FakeMessenger thread replies", () => {
  it("lists a thread's messages, the root first, each with who posted it and its text", async () => {
    const fake = new FakeMessenger();
    const top = fake.directMessage("Should uploads retry with backoff?", undefined, { play: false });
    await fake.postDm("Option 1 or option 2?", top.at.id);
    fake.directMessage("go with option 2", top.at.id, { play: false });
    expect(await fake.replies({ channel: top.thread.channel, root: top.at.id })).toEqual([
      { at: top.at, byBot: false, text: "Should uploads retry with backoff?" },
      { at: expect.anything(), byBot: true, text: "Option 1 or option 2?" },
      { at: expect.anything(), byBot: false, text: "go with option 2" },
    ]);
  });
});
