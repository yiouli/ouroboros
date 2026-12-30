import { describe, expect, it } from "vitest";
import type { DiscordApi, DiscordEvents, DiscordInteraction, DiscordMessage, DiscordPost, DiscordRow } from "../src/discord/api.js";
import { DiscordApiError, idAfter } from "../src/discord/api.js";
import { LIVE_ENDED } from "../src/chat/words.js";
import { discordMarkStopped } from "../src/discord/markStopped.js";
import { ACTION, DiscordMessenger, MAX_TEXT, renderMessage, STATUS_COMMAND } from "../src/discord/messenger.js";
import { LIVE, MessengerError, type MessengerHandlers, type Overview, type WorkCard } from "../src/messenger.js";

const OWNER = "500";
const BOT = "900";
const CHANNEL = "100";

/** Discord in memory: channels and threads by id, each a list of messages, and the calls the messenger made. */
class FakeDiscord implements DiscordApi {
  readonly guildId = "1";
  events!: DiscordEvents;
  readonly channels = new Map<string, (DiscordMessage & { post: DiscordPost })[]>([[CHANNEL, []]]);
  readonly reactions: string[] = [];
  readonly commands: string[] = [];
  readonly privateThreads: { channel: string; name: string; member: string }[] = [];
  readonly deleted: string[] = [];
  private next = 1000;

  async login(events: DiscordEvents) {
    this.events = events;
    return { botId: BOT, botName: "ob-test-bot" };
  }
  async destroy() {}
  async ownerChannel(name: string, owner: string) {
    expect([name, owner]).toEqual(["cc-test", OWNER]);
    return CHANNEL;
  }
  async registerCommand(name: string) {
    this.commands.push(name);
  }
  private list(channel: string) {
    const list = this.channels.get(channel);
    if (list === undefined) throw new DiscordApiError("gone", `no channel ${channel}`);
    return list;
  }
  add(channel: string, m: Partial<DiscordMessage> & { content: string }, post: DiscordPost = { content: m.content }): string {
    const id = String(this.next++);
    this.list(channel).push({ id, channelId: channel, authorId: BOT, notPerson: false, sentAt: Number(id), hasThread: false, ...m, post });
    return id;
  }
  async send(channel: string, post: DiscordPost) {
    return this.add(channel, { content: post.content }, post);
  }
  find(channel: string, id: string) {
    const m = this.list(channel).find((x) => x.id === id);
    if (m === undefined) throw new DiscordApiError("gone", `no message ${id}`);
    return m;
  }
  async edit(channel: string, id: string, post: DiscordPost) {
    Object.assign(this.find(channel, id), { content: post.content, post });
  }
  async remove(channel: string, id: string) {
    this.find(channel, id);
    this.channels.set(channel, this.list(channel).filter((m) => m.id !== id));
  }
  async react(channel: string, id: string, emoji: string) {
    this.find(channel, id);
    this.reactions.push(`${id} ${emoji}`);
  }
  async unpin() {}
  async thread(channel: string, root: string) {
    const m = this.find(channel, root);
    m.hasThread = true;
    if (!this.channels.has(root)) this.channels.set(root, []);
  }
  async privateThread(channel: string, name: string, member: string) {
    this.privateThreads.push({ channel, name, member });
    const id = String(this.next++);
    this.channels.set(id, []);
    return id;
  }
  async deleteChannel(id: string) {
    this.deleted.push(id);
    this.channels.delete(id);
  }
  async message(channel: string, id: string) {
    return this.find(channel, id);
  }
  async messages(channel: string, after: string) {
    return this.list(channel).filter((m) => BigInt(m.id) > BigInt(after));
  }
  async typing() {}
}

/** A click as Discord delivers it, recording how the messenger answered. */
function click(over: Partial<DiscordInteraction> & { customId: string }) {
  const answers: { how: string; post?: DiscordPost }[] = [];
  let answered = false;
  const say = (how: string) => async (post?: DiscordPost) => {
    answered = true;
    answers.push({ how, ...(post === undefined ? {} : { post }) });
  };
  const i: DiscordInteraction = {
    id: `i${Math.random()}`,
    kind: "button",
    values: [],
    fields: {},
    user: OWNER,
    channelId: CHANNEL,
    reply: say("reply"),
    update: say("update"),
    deferUpdate: say("deferUpdate"),
    deferReply: say("deferReply"),
    editReply: say("editReply"),
    deleteReply: say("deleteReply"),
    showModal: async (modal) => {
      answered = true;
      answers.push({ how: `modal ${modal.id}` });
    },
    get answered() {
      return answered;
    },
    ...over,
  };
  return { i, answers };
}

type Calls = { [K in keyof MessengerHandlers]?: unknown[] };
async function started() {
  const api = new FakeDiscord();
  const calls: Calls = {};
  const record =
    (name: keyof MessengerHandlers) =>
    (e?: unknown): undefined => {
      (calls[name] ??= []).push(e);
      return undefined;
    };
  let status: ReturnType<MessengerHandlers["onStatusAsked"]> = { note: "Nothing is running." };
  const handlers: MessengerHandlers = {
    onConnected: record("onConnected"),
    onDisconnected: record("onDisconnected"),
    onDirectMessage: record("onDirectMessage"),
    onSettingsClicked: record("onSettingsClicked"),
    onSettingsSaved: record("onSettingsSaved"),
    onRequestAnswer: record("onRequestAnswer"),
    onDmButtonClicked: record("onDmButtonClicked"),
    onTakeOverAnswered: record("onTakeOverAnswered"),
    onStatusAsked: () => status,
    onDiveClicked: record("onDiveClicked"),
    onLiveClosed: record("onLiveClosed"),
    onActivityClicked: record("onActivityClicked"),
    onActionClicked: record("onActionClicked"),
    onActionReplied: record("onActionReplied"),
  };
  const m = new DiscordMessenger(api, { owner: OWNER, channelName: "cc-test" });
  await m.start(handlers);
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { api, m, calls, tick, setStatus: (s: typeof status) => (status = s) };
}

const card = (over: Partial<WorkCard> = {}): WorkCard => ({
  workKey: "w1",
  state: "in_progress",
  name: "GH-7",
  title: "Add Discord",
  link: "https://github.com/o/r/issues/7",
  stage: "Building",
  progress: { done: 2, total: 5 },
  actions: [],
  pullRequests: [],
  latest: null,
  dive: { sessionId: "s1" },
  ...over,
});

describe("the Discord messenger's chat", () => {
  it("talks with the owner in the private channel, and registers /ob-status", async () => {
    const { m, api } = await started();
    expect(await m.ownerDm()).toEqual({ id: CHANNEL });
    expect(api.commands).toEqual([STATUS_COMMAND]);
  });

  it("posts a top-level message under its own id, and a reply in the thread it starts on the root", async () => {
    const { m, api } = await started();
    const root = await m.postDm("**Build started**");
    expect(root).toEqual({ channel: CHANNEL, id: expect.stringMatching(/^\d+$/) });
    const reply = await m.post({ channel: CHANNEL, root: root.id }, { kind: "reply", text: "done" });
    expect(reply.id).toMatch(new RegExp(`^${root.id}/\\d+$`));
    expect(api.channels.get(root.id)?.map((x) => x.content)).toEqual(["done"]);
    await m.update(reply, { kind: "reply", text: "redone" });
    expect(api.channels.get(root.id)?.[0]?.content).toBe("redone");
    await m.markReceived(reply);
    expect(api.reactions).toEqual([`${reply.id.split("/")[1]} ✅`]);
  });

  it("notifies only the person a message mentions", async () => {
    const { m, api } = await started();
    await m.postDm("Needs you", undefined, undefined, { id: OWNER });
    expect(api.channels.get(CHANNEL)?.[0]?.post).toMatchObject({ content: `<@${OWNER}> Needs you`, mention: OWNER });
  });

  it("says a message is gone when Discord no longer has it", async () => {
    const { m } = await started();
    await expect(m.update({ channel: CHANNEL, id: "1" }, { kind: "reply", text: "x" })).rejects.toBeInstanceOf(MessengerError);
    await expect(m.delete({ channel: CHANNEL, id: "1" })).resolves.toBeUndefined();
  });

  it("passes on the owner's messages, top-level and in threads, and no one else's", async () => {
    const { m, api, calls } = await started();
    const root = await m.postDm("status");
    const at = (channelId: string, authorId: string, content: string, parentId?: string) =>
      api.events.message({ id: "77", channelId, authorId, notPerson: false, content, sentAt: 5, hasThread: false, direct: false, ...(parentId === undefined ? {} : { parentId }) });
    at(CHANNEL, OWNER, `<@${BOT}> hello`);
    at(root.id, OWNER, "in thread", CHANNEL);
    at(CHANNEL, "666", "stranger");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.onDirectMessage).toEqual([
      { thread: { channel: CHANNEL }, at: { channel: CHANNEL, id: "77" }, person: { id: OWNER }, text: "hello", sentAt: 5 },
      { thread: { channel: CHANNEL, root: root.id }, at: { channel: CHANNEL, id: `${root.id}/77` }, person: { id: OWNER }, text: "in thread", sentAt: 5 },
    ]);
  });

  it("says a live conversation from before a restart has ended, and passes nothing on", async () => {
    const { api, calls, tick } = await started();
    api.channels.set("700", []);
    api.events.message({ id: "8", channelId: "700", authorId: OWNER, notPerson: false, content: "still there?", sentAt: 1, hasThread: false, direct: false, parentId: CHANNEL, privateThread: true });
    await tick();
    expect(calls.onDirectMessage).toBeUndefined();
    expect(api.channels.get("700")?.[0]?.content).toBe(LIVE_ENDED);
  });

  it("points a direct message to the bot at the owner's channel", async () => {
    const { api, calls } = await started();
    api.channels.set("dm", []);
    api.events.message({ id: "8", channelId: "dm", authorId: OWNER, notPerson: false, content: "hi", sentAt: 1, hasThread: false, direct: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.onDirectMessage).toBeUndefined();
    expect(api.channels.get("dm")?.[0]?.content).toContain(`<#${CHANNEL}>`);
  });

  it("reads back the owner's messages since a time, in the channel and in its threads", async () => {
    const { m, api } = await started();
    const root = await m.postDm("status");
    await m.post({ channel: CHANNEL, root: root.id }, { kind: "reply", text: "bot reply" });
    api.add(CHANNEL, { content: "top", authorId: OWNER });
    api.add(root.id, { content: "threaded", authorId: OWNER });
    api.add(root.id, { content: "joined", authorId: OWNER, notPerson: true });
    const found = await m.dmHistory(0, []);
    expect(found.map((f) => [f.text, f.thread])).toEqual([
      ["top", { channel: CHANNEL }],
      ["threaded", { channel: CHANNEL, root: root.id }],
    ]);
  });

  it("reads a thread's replies with the root first", async () => {
    const { m } = await started();
    const root = await m.postDm("status");
    await m.post({ channel: CHANNEL, root: root.id }, { kind: "reply", text: "one" });
    const replies = await m.replies({ channel: CHANNEL, root: root.id });
    expect(replies.map((r) => [r.text, r.byBot])).toEqual([
      ["status", true],
      ["one", true],
    ]);
    expect(await m.replies({ channel: CHANNEL, root: "42" })).toEqual([]);
  });
});

describe("the Discord messenger's buttons and views", () => {
  it("answers a question once each one is picked", async () => {
    const { m, api, calls, tick } = await started();
    const q = (question: string) => ({ question, header: question, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false });
    const at = await m.post({ channel: CHANNEL }, { kind: "question", requestId: "r1", questions: [q("A?"), q("B?")] });
    const message = { id: at.id, channelId: CHANNEL, content: "", rows: [] };
    api.events.interaction(click({ customId: `${ACTION.answer}|r1|0|1`, message }).i);
    await tick();
    expect(calls.onRequestAnswer).toBeUndefined();
    api.events.interaction(click({ customId: `${ACTION.answer}|r1|1|0`, message }).i);
    await tick();
    expect(calls.onRequestAnswer).toEqual([{ person: { id: OWNER }, requestId: "r1", at, answer: { answers: { "A?": "No", "B?": "Yes" } } }]);
  });

  it("answers a question of several picks from its menu and Submit", async () => {
    const { m, api, calls, tick } = await started();
    const question = { question: "Which?", header: "Pick", options: [{ label: "A", description: "" }, { label: "B", description: "" }, { label: "C", description: "" }], multiSelect: true };
    const at = await m.post({ channel: CHANNEL }, { kind: "question", requestId: "r2", questions: [question] });
    const rows = api.channels.get(CHANNEL)?.[0]?.post.rows ?? [];
    expect(rows[0]).toMatchObject({ select: { id: `${ACTION.choose}|r2|0`, max: 3 } });
    const message = { id: at.id, channelId: CHANNEL, content: "", rows };
    api.events.interaction(click({ kind: "select", customId: `${ACTION.choose}|r2|0`, values: ["0", "2"], message }).i);
    api.events.interaction(click({ customId: `${ACTION.submit}|r2`, message }).i);
    await tick();
    expect(calls.onRequestAnswer).toEqual([{ person: { id: OWNER }, requestId: "r2", at, answer: { answers: { "Which?": "A, C" } } }]);
  });

  it("allows a tool from its approval's button", async () => {
    const { m, api, calls, tick } = await started();
    const at = await m.post({ channel: CHANNEL }, { kind: "permission", requestId: "p1", tool: "Bash", detail: "ls" });
    api.events.interaction(click({ customId: `${ACTION.allow}|p1`, message: { id: at.id, channelId: CHANNEL, content: "", rows: [] } }).i);
    await tick();
    expect(calls.onRequestAnswer).toEqual([{ person: { id: OWNER }, requestId: "p1", at, answer: { allow: true } }]);
  });

  it("opens Settings as a reply only the clicker sees, and saves the menus' picks", async () => {
    const { m, api, calls, tick } = await started();
    const opened = click({ customId: `${ACTION.settings}|s1` });
    api.events.interaction(opened.i);
    await tick();
    expect(opened.answers.map((a) => a.how)).toEqual(["deferReply"]);
    const [clicked] = (calls.onSettingsClicked ?? []) as { trigger: { id: string } }[];
    await m.openSettings(clicked!.trigger, { sessionId: "s1", current: { model: null, effort: "high", permissionMode: null }, models: ["opus"] });
    expect(opened.answers[1]).toMatchObject({ how: "editReply", post: { content: "**Session settings**" } });
    api.events.interaction(click({ kind: "select", customId: `${ACTION.settingsModel}|s1`, values: ["opus"] }).i);
    const save = click({ customId: `${ACTION.settingsSave}|s1` });
    api.events.interaction(save.i);
    await tick();
    expect(save.answers[0]).toMatchObject({ how: "update", post: { content: "Saved." } });
    expect(calls.onSettingsSaved).toEqual([{ person: { id: OWNER }, sessionId: "s1", settings: { model: "opus", effort: "high", permissionMode: "default" } }]);
  });

  it("dives into a session in a private thread with the owner, and reports the thread closed", async () => {
    const { m, api, calls, tick } = await started();
    const dive = click({ customId: `${ACTION.dive}|s1`, message: { id: "5", channelId: CHANNEL, content: "", rows: [] } });
    api.events.interaction(dive.i);
    await tick();
    const [clicked] = (calls.onDiveClicked ?? []) as { trigger: { id: string }; sessionId: string }[];
    expect(clicked?.sessionId).toBe("s1");
    const live = await m.openLive(clicked!.trigger, { sessionId: "s1", name: "GH-7 Add Discord" }, false);
    expect(live.channel).toBe(LIVE);
    expect(api.privateThreads).toEqual([{ channel: CHANNEL, name: "GH-7 Add Discord", member: OWNER }]);
    expect(dive.answers[1]?.post?.content).toContain(`<#${live.root}>`);
    const posted = await m.post(live, { kind: "reply", text: "hello" });
    expect(posted).toEqual({ channel: LIVE, id: expect.stringMatching(new RegExp(`^${live.root}/`)) });
    api.events.message({ id: "9", channelId: live.root, authorId: OWNER, notPerson: false, content: "go on", sentAt: 1, hasThread: false, direct: false, parentId: CHANNEL });
    await tick();
    expect(calls.onDirectMessage).toEqual([{ thread: live, at: { channel: LIVE, id: `${live.root}/9` }, person: { id: OWNER }, text: "go on", sentAt: 1 }]);
    api.events.threadClosed(live.root);
    expect(calls.onLiveClosed).toEqual([{ sessionId: "s1", thread: live }]);
  });

  it("ends a live conversation by deleting its thread", async () => {
    const { m, api, calls, tick } = await started();
    const dive = click({ customId: `${ACTION.dive}|s1` });
    api.events.interaction(dive.i);
    await tick();
    const live = await m.openLive({ id: dive.i.id }, { sessionId: "s1", name: "x" }, false);
    await m.endLive(live);
    expect(api.deleted).toEqual([live.root]);
    api.events.threadClosed(live.root);
    expect(calls.onLiveClosed).toBeUndefined();
  });

  it("shows /ob-status only to the person who typed it, with a menu that opens a build's status", async () => {
    const { m, api, tick, setStatus } = await started();
    const status = await m.postDm("status");
    const overview: Overview = {
      at: 1_797_000_000_000,
      counts: { needsYou: 0, inProgress: 1, delivered: 0 },
      groups: [{ project: "ouroboros", builds: [{ row: { state: "in_progress", name: "GH-7", title: "Add Discord", link: null, progress: "Building 2/5 tasks", movedAt: 1_797_000_000_000, thread: status }, card: card() }] }],
      more: 0,
    };
    setStatus({ overview });
    const asked = click({ kind: "command", customId: STATUS_COMMAND });
    api.events.interaction(asked.i);
    await tick();
    expect(asked.answers[0]?.how).toBe("reply");
    expect(asked.answers[0]?.post?.content).toContain("**1** in progress");
    expect(asked.answers[0]?.post?.rows?.[0]).toMatchObject({ select: { id: ACTION.overviewPick, options: [{ value: "0.0" }] } });
    const pick = click({ kind: "select", customId: ACTION.overviewPick, values: ["0.0"], message: { id: "77", channelId: CHANNEL, content: "", rows: [], from: asked.i.id } });
    api.events.interaction(pick.i);
    await tick();
    expect(pick.answers[0]?.post?.content).toContain("**In Progress**");
    expect(pick.answers[0]?.post?.content).toContain("[GH-7](https://github.com/o/r/issues/7)");
  });

  it("marks a clicked answer as passed on, then settles it", async () => {
    const { api, calls, tick } = await started();
    const rows: DiscordRow[] = [{ buttons: [{ label: "Merge", style: "primary", id: `${ACTION.dm}merge|7` }] }];
    const clicked = click({ customId: `${ACTION.dm}merge|7`, message: { id: "5", channelId: CHANNEL, content: "Ready", rows } });
    api.events.interaction(clicked.i);
    await tick();
    expect(clicked.answers[0]).toMatchObject({ how: "update", post: { content: "Ready\n*Passing it on…*", rows: [] } });
    const [e] = (calls.onDmButtonClicked ?? []) as { action: string; value: string; settle: (done: string | null) => Promise<void> }[];
    expect([e?.action, e?.value]).toEqual(["merge", "7"]);
    await e?.settle("Merged.");
    expect(clicked.answers[1]).toMatchObject({ how: "editReply", post: { content: "Ready\n*Merged.*" } });
  });
});

describe("Discord's messages", () => {
  it("splits a long reply into messages Discord takes", () => {
    const parts = renderMessage({ kind: "reply", text: "word ".repeat(1000) });
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.content.length).toBeLessThanOrEqual(MAX_TEXT);
  });

  it("shows a permission request's command as a code block", () => {
    const [post] = renderMessage({ kind: "permission", requestId: "p1", tool: "Bash", detail: "```\nls *.md\n```" });
    expect(post?.content).toContain("\n```\nls *.md\n```");
  });

  it("lists a build's actions with an Open button each, and Dive in and Details", () => {
    const [post] = renderMessage({ kind: "workCard", card: card({ actions: [{ kind: "need", title: "Approve the plan", item: { actions: "Approve", why: null, question: null } }] }) });
    expect(post?.content).toContain("1. Approve the plan");
    expect(post?.rows).toEqual([
      { buttons: [{ label: "Open 1", id: `${ACTION.action}|0`, style: "primary" }] },
      { buttons: [{ label: "Dive in", id: `${ACTION.dive}|s1`, style: "secondary" }, { label: "Details", id: `${ACTION.activity}|w1`, style: "secondary" }] },
    ]);
  });

  it("shows an answered blocker as resolving, with the owner's words, on the status message and the blocker's own message", () => {
    const item = { actions: "Pick the database", why: null, question: null, answered: { words: "Staging", delivered: true } };
    const [status] = renderMessage({ kind: "workCard", card: card({ actions: [{ kind: "need", title: "Pick the database", item }] }) });
    const [own] = renderMessage({ kind: "blockers", mention: OWNER, name: "GH-1090", blockers: [item] });
    for (const post of [status, own]) expect(post?.content).toContain("*Resolving: you answered “Staging”. Waiting for the session.*");
  });

  it("finds the messages after a time from Discord's ids", () => {
    // Discord's ids hold the milliseconds since 2015 in their high bits.
    expect(BigInt(idAfter(1_420_070_400_000 + 1000))).toBe((1000n << 22n) - 1n);
    expect(idAfter(0)).toBe("0");
  });

  it("marks a status line disconnected, in its thread", async () => {
    const edits: unknown[] = [];
    await discordMarkStopped(async (...a) => {
      edits.push(a);
    })({ channel: CHANNEL, id: "300/301" });
    expect(edits).toEqual([["300", "301", { content: expect.stringContaining("Disconnected"), components: [] }]]);
  });
});
