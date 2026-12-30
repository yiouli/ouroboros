import { describe, expect, it } from "vitest";
import { LIVE, MessengerError } from "../src/messenger.js";
import type { MessengerHandlers, Overview, RequestAnswer, StatusReply, WorkCard } from "../src/messenger.js";
import { ACTION, MAX_BLOCKS, MAX_TEXT, renderAction, renderActivity, type MessengerApi, type MessengerTransport, renderMessage, SlackMessenger, type SlackMessage, splitText } from "../src/slack/messenger.js";

const BOT = "UBOT";
const ALICE = "UALICE";
const CHANNEL = "C0PROJ";

/** Records each Web API call; history is what a test puts in. */
class FakeApi implements MessengerApi {
  calls: string[] = [];
  posted: { channel: string; text: string; thread_ts?: string; blocks?: unknown[]; metadata?: SlackMessage["metadata"]; ts: string }[] = [];
  updated: { channel: string; ts: string; text: string; blocks?: unknown[] }[] = [];
  historyMessages: SlackMessage[] = [];
  replyMessages: SlackMessage[] = [];
  private next = 1;
  async authTest() {
    return { userId: BOT, url: "https://acme.slack.com/" };
  }
  postError: string | undefined;
  async postMessage(args: Parameters<MessengerApi["postMessage"]>[0]) {
    if (this.postError) throw Object.assign(new Error(this.postError), { data: { error: this.postError } });
    const ts = `1800000000.00${this.next++}`;
    this.calls.push(`post ${args.channel}${args.thread_ts ? ` in ${args.thread_ts}` : ""}`);
    this.posted.push({ ...args, ts });
    return { ts };
  }
  async update(args: Parameters<MessengerApi["update"]>[0]) {
    this.calls.push(`update ${args.ts}`);
    this.updated.push(args);
  }
  deleteError: string | undefined;
  async delete(channel: string, ts: string) {
    if (this.deleteError) throw Object.assign(new Error(this.deleteError), { data: { error: this.deleteError } });
    this.calls.push(`delete ${channel} ${ts}`);
  }
  /** Set to make `pinsRemove` fail with this Slack error. */
  unpinError: string | undefined;
  async pinsRemove(_channel: string, ts: string) {
    if (this.unpinError) throw Object.assign(new Error(this.unpinError), { data: { error: this.unpinError } });
    this.calls.push(`unpin ${ts}`);
  }
  historyOldest: number[] = [];
  async history(_channel: string, oldestSec: number) {
    this.historyOldest.push(oldestSec);
    return this.historyMessages;
  }
  /** A root's replies, the root first, as conversations.replies answers; replyMessages for any other root. */
  repliesByRoot: Record<string, SlackMessage[]> = {};
  /** Set to make `replies` fail with this Slack error. */
  repliesError: string | undefined;
  async replies(_channel: string, root: string) {
    this.calls.push(`replies ${root}`);
    if (this.repliesError) throw Object.assign(new Error(this.repliesError), { data: { error: this.repliesError } });
    return this.repliesByRoot[root] ?? this.replyMessages;
  }
  /** Set to make the assistant call fail with this Slack error. */
  assistantError: string | undefined;
  assistant: string[] = [];
  async assistantSetStatus(channel: string, threadTs: string, status: string) {
    if (this.assistantError) throw this.slackError(this.assistantError);
    this.assistant.push(`status ${channel} ${threadTs} ${status}`);
  }
  async reactionsAdd(_channel: string, ts: string, name: string) {
    this.calls.push(`react ${name} ${ts}`);
  }
  async openDm(user: string) {
    this.calls.push(`openDm ${user}`);
    return `D${user}`;
  }
  /** As chat.getPermalink answers: a root with replies carries its thread, one without doesn't. */
  async permalink(channel: string, ts: string) {
    const base = `https://acme.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
    return ts.endsWith("180") ? `${base}?thread_ts=${ts}&cid=${channel}` : base;
  }
  async postEphemeral(channel: string, user: string, text: string) {
    this.calls.push(`ephemeral ${channel} ${user} ${text}`);
  }
  opened: { triggerId: string; view: any }[] = [];
  viewUpdates: { viewId: string; view: any; hash?: string }[] = [];
  viewGone = false;
  async viewsOpen(triggerId: string, view: unknown) {
    this.opened.push({ triggerId, view });
    return { id: "V1", hash: "h1" };
  }
  pushed: { triggerId: string; view: any }[] = [];
  async viewsPush(triggerId: string, view: unknown) {
    this.pushed.push({ triggerId, view });
    return { id: "V2", hash: "h2" };
  }
  /** The channels Slack holds, by id, and whether each is archived. */
  channels = new Map<string, { id: string; archived: boolean; left?: boolean }>();
  private slackError(error: string): Error {
    return Object.assign(new Error(error), { data: { error } });
  }
  async conversationsArchive(channel: string) {
    this.calls.push(`archive ${channel}`);
    const c = this.channels.get(channel);
    if (c === undefined) throw this.slackError("channel_not_found");
    if (c.left) throw this.slackError("not_in_channel");
    if (c.archived) throw this.slackError("already_archived");
    c.archived = true;
  }
  async viewsUpdate(viewId: string, view: unknown, hash?: string) {
    if (this.viewGone) throw Object.assign(new Error("not_found"), { data: { error: "not_found" } });
    this.viewUpdates.push({ viewId, view, ...(hash === undefined ? {} : { hash }) });
  }
}

class FakeTransport implements MessengerTransport {
  on: Parameters<MessengerTransport["start"]>[0] | undefined;
  async start(on: Parameters<MessengerTransport["start"]>[0]) {
    this.on = on;
  }
  async stop() {}
  /** Like Socket Mode: the envelope's answer is acknowledged, then `acked` runs. */
  async send(type: string, body: unknown) {
    const answer = await this.on?.envelope(type, body);
    this.on?.acked?.(type, body);
    return answer;
  }
  /** The envelope alone, before Slack has the acknowledgement. */
  envelopeOnly(type: string, body: unknown) {
    return this.on?.envelope(type, body);
  }
}

const setup = async () => {
  const api = new FakeApi();
  const status: { asked: string[]; reply: StatusReply } = { asked: [], reply: { note: "" } };
  const transport = new FakeTransport();
  const logged: string[] = [];
  const messenger = new SlackMessenger(api, transport, { owner: ALICE, log: (msg) => logged.push(msg) });
  const seen: { direct: string[]; answers: { requestId: string; answer: RequestAnswer; at?: string }[]; settingsClicked: string[]; settingsSaved: { person: string; sessionId: string; settings: unknown }[]; takeOvers: { person: string; sessionId: string; at: string; confirm: boolean }[]; dmButtons: string[]; settles: ((done: string | null) => Promise<void>)[]; dives: string[]; liveAt: string[]; liveClosed: string[]; diveTriggers: string[]; settingsInDialog: boolean[] } = { settingsInDialog: [], liveAt: [], liveClosed: [], diveTriggers: [], dives: [], direct: [], dmButtons: [], settles: [], takeOvers: [], answers: [], settingsClicked: [], settingsSaved: [] };
  const handlers: MessengerHandlers = {
    onConnected: () => {},
    onDisconnected: () => {},
    onDirectMessage: (e) => {
      seen.direct.push(`${e.person.id}: ${e.text} @${e.thread.root ?? e.thread.channel}`);
      if (e.at.channel === LIVE) seen.liveAt.push(e.at.id);
    },
    onLiveClosed: (e) => seen.liveClosed.push(`${e.sessionId} ${e.thread.root}`),
    onSettingsClicked: (e) => {
      seen.settingsClicked.push(`${e.person.id} ${e.channel.id} ${e.sessionId} ${e.trigger.id}`);
      if (e.trigger.inDialog) seen.settingsInDialog.push(true);
    },
    onSettingsSaved: (e) => seen.settingsSaved.push({ person: e.person.id, sessionId: e.sessionId, settings: e.settings }),
    onRequestAnswer: (e) => seen.answers.push({ requestId: e.requestId, answer: e.answer, ...(e.at.id === "" ? {} : { at: `${e.at.channel} ${e.at.id}` }) }),
    onTakeOverAnswered: (e) => seen.takeOvers.push({ person: e.person.id, sessionId: e.sessionId, at: `${e.at.channel} ${e.at.id}`, confirm: e.confirm }),
    onStatusAsked: (e) => {
      status.asked.push(e.person.id);
      return status.reply;
    },
    onDmButtonClicked: (e) => {
      api.calls.push(`clicked ${e.action}`);
      seen.dmButtons.push(`${e.person.id} ${e.action} ${e.value} ${e.at.channel} ${e.at.id}`);
      seen.settles.push(e.settle);
    },
    onDiveClicked: (e) => {
      seen.dives.push(`dive ${e.person.id} ${e.sessionId} ${e.at.channel} ${e.at.id}`);
      seen.diveTriggers.push(`${e.sessionId} ${e.trigger.id} ${e.push ? "push" : "open"}`);
    },
    onActivityClicked: (e) => seen.dives.push(`activity ${e.person.id} ${e.workKey} ${e.trigger.id}${e.trigger.inDialog ? " in dialog" : ""}`),
    onActionClicked: (e) => seen.dives.push(`action ${e.person.id} ${e.at.channel} ${e.at.id} ${e.index} ${e.trigger.id}${e.trigger.inDialog ? " in dialog" : ""}`),
    onActionReplied: (e) => seen.dives.push(`replied ${e.person.id} ${e.at.channel} ${e.at.id} ${e.workKey} ${e.text}`),
  };
  expect(await messenger.start(handlers)).toEqual({ botUserId: BOT });
  return { api, transport, messenger, seen, logged, status };
};

describe("chat threads", () => {
  it("links a thread so Slack opens its thread view, even before it has replies (GH-359)", async () => {
    const { messenger } = await setup();
    const link = await messenger.linkTo({ channel: "D1", root: "1793552832.749179" });
    expect(link).toBe("https://acme.slack.com/archives/D1/p1793552832749179?thread_ts=1793552832.749179&cid=D1");
    // A link Slack already gave with its thread is kept as it is.
    const again = await messenger.linkTo({ channel: "D1", root: "1793552832.749180" });
    expect(again).toBe("https://acme.slack.com/archives/D1/p1793552832749180?thread_ts=1793552832.749180&cid=D1");
    // A message's own link stays a message link.
    expect(await messenger.linkTo({ channel: "C1", id: "5.0" })).toBe("https://acme.slack.com/archives/C1/p50");
  });

  it("setStatus edits the line in place, and with move deletes it and posts it at the bottom", async () => {
    const { api, messenger } = await setup();
    const thread = { channel: "G1", root: "1.0" };
    const line = await messenger.setStatus(thread, { status: "working", since: 1_800_000_000_000 });
    expect(await messenger.setStatus(thread, { status: "idle", since: 1_800_000_060_000 }, line)).toEqual(line);
    expect(api.calls.at(-1)).toBe(`update ${line.id}`);
    const moved = await messenger.setStatus(thread, { status: "working", since: 1_800_000_120_000 }, line, true);
    expect(api.calls.slice(-2)).toEqual([`delete ${line.channel} ${line.id}`, `post G1 in ${thread.root}`]);
    expect(moved.id).not.toBe(line.id);
  });

  it("setStatus names why a message waits, and says every session slot is busy only for a full cap (CC-40)", async () => {
    const { api, messenger } = await setup();
    const thread = { channel: "G1", root: "1.0" };
    const texts: Record<string, string> = {};
    for (const status of ["queued", "restarting", "renaming", "taking_over", "awaiting_takeover"] as const) {
      await messenger.setStatus(thread, { status, since: 1_800_000_000_000 });
      texts[status] = String(api.posted.at(-1)?.text);
    }
    expect(texts["queued"]).toContain("Queued: every session slot is busy");
    for (const status of ["restarting", "renaming", "taking_over", "awaiting_takeover"])
      expect(texts[status]).not.toContain("slot");
    expect(texts["restarting"]).toContain("restarts with its new settings");
    expect(texts["renaming"]).toContain("being renamed");
    expect(texts["taking_over"]).toContain("Taking the session over");
    expect(texts["awaiting_takeover"]).toContain("mid-turn in another process");
  });

  it("converts a reply to mrkdwn and splits it at 3,000 characters", () => {
    const parts = renderMessage({ kind: "reply", text: `**Done.**\n${"a".repeat(3500)}` });
    expect(parts).toHaveLength(2);
    expect(parts[0]?.text.startsWith("*Done.*")).toBe(true);
    expect(parts.every((p) => p.text.length <= 3000)).toBe(true);
    expect(splitText("line\n".repeat(1000)).every((c) => c.length <= 3000)).toBe(true);
  });

  it("posts the supervisor's message under its own label, Supervisor, never as the owner's", () => {
    const [m] = renderMessage({ kind: "elsewhere", text: "From the command center's supervisor, not the owner", from: "supervisor" });
    expect(m?.text).toBe("Supervisor: From the command center's supervisor, not the owner");
    expect(JSON.stringify(m?.blocks)).toContain("*Supervisor*");
    expect(JSON.stringify(m?.blocks)).not.toContain("bust_in_silhouette");
    const [up] = renderMessage({ kind: "catchUp", omitted: 0, messages: [{ kind: "elsewhere", text: "hi", from: "supervisor" }] });
    expect(JSON.stringify(up?.blocks)).toContain("*Supervisor:*");
  });

  it("posts text typed elsewhere as a quote under a bold label, so it reads apart from the agent's replies", () => {
    const [terminal] = renderMessage({ kind: "elsewhere", text: "**Resume**\nthen splice", from: "terminal" });
    expect(terminal?.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: ":bust_in_silhouette: *Typed in the terminal*\n> *Resume*\n> then splice" } }]);
    expect(terminal?.text).toBe("Typed in the terminal: *Resume*\nthen splice");
    const [web] = renderMessage({ kind: "elsewhere", text: "go", from: "web" });
    expect((web?.blocks as any[])[0].text.text).toBe(":bust_in_silhouette: *Sent from the web app*\n> go");
  });

  it("keeps every line of a long typed text quoted when it is split", () => {
    const parts = renderMessage({ kind: "elsewhere", text: "a".repeat(4000), from: "terminal" });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const text: string = (part.blocks as any[])[0].text.text;
      expect(text.length).toBeLessThanOrEqual(3000);
      expect(text.split("\n").slice(1).every((line) => line.startsWith("> "))).toBe(true);
    }
  });

  it("marks an undelivered message with an x reaction and the reason", async () => {
    const { api, messenger } = await setup();
    const thread = { channel: `D${ALICE}`, root: "1.0" };
    await messenger.markUndelivered({ channel: thread.channel, id: "1.5" }, thread, "the command center was not running when it was sent");
    expect(api.calls).toEqual([`react x 1.5`, `post D${ALICE} in 1.0`]);
    expect(api.posted.at(-1)?.text).toContain("Not delivered: the command center was not running");
  });
});

describe("what people do in Slack", () => {
  it("maps Dive in, Allow and Deny clicks to the handlers", async () => {
    const { transport, seen } = await setup();
    const click = (action_id: string, value: string) =>
      transport.send("interactive", { type: "block_actions", trigger_id: "TR", user: { id: ALICE }, channel: { id: CHANNEL }, actions: [{ action_id, value }] });
    await click(ACTION.dive, "s1");
    await click(ACTION.allow, "R1");
    await click(ACTION.deny, "R2");
    expect(seen.dives).toEqual([`dive ${ALICE} s1 ${CHANNEL} `]);
    expect(seen.answers).toEqual([
      { requestId: "R1", answer: { allow: true } },
      { requestId: "R2", answer: { allow: false } },
    ]);
  });

  it("carries the clicked message with an Allow, so a request nobody holds can still be closed (GH-273)", async () => {
    const { transport, seen } = await setup();
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: `D${ALICE}` }, message: { ts: "7.0" }, actions: [{ action_id: ACTION.allow, value: "R9" }] });
    expect(seen.answers).toEqual([{ requestId: "R9", answer: { allow: true }, at: `D${ALICE} 7.0` }]);
  });

  it("renders a request nobody can answer with its reason and no buttons (GH-273)", () => {
    const closed = { reason: "The command center restarted before anyone answered." };
    const [permission] = renderMessage({ kind: "permission", requestId: "R1", tool: "Bash", detail: "ls", closed });
    const [question] = renderMessage({
      kind: "question",
      requestId: "Q1",
      questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: "" }], multiSelect: true }],
      closed,
    });
    for (const rendered of [permission, question]) {
      const blocks = rendered?.blocks as any[];
      expect(blocks).toHaveLength(1);
      expect(blocks[0].type).toBe("section");
      expect(blocks[0].text.text).toContain(closed.reason);
      expect(JSON.stringify(blocks)).not.toContain("button");
    }
  });

  it("sends the owner's reply in a direct-message thread to onDirectMessage, and ignores the bot's own, edits and other people (GH-717)", async () => {
    const { transport, seen } = await setup();
    const event = (e: Record<string, unknown>) => transport.send("events_api", { event: { type: "message", channel: `D${ALICE}`, channel_type: "im", ts: "5.0", thread_ts: "1.0", ...e } });
    await event({ user: ALICE, text: "go on" });
    await event({ user: BOT, bot_id: "B1", text: "echo" });
    await event({ user: ALICE, text: "edited", subtype: "message_changed" });
    await event({ user: "UOTHER", channel: "DOTHER", text: "hi bot" });
    expect(seen.direct).toEqual([`${ALICE}: go on @1.0`]);
  });

  it("gives a message as plain text, not Slack's markup", async () => {
    const { transport, seen } = await setup();
    await transport.send("events_api", {
      event: { type: "message", channel: `D${ALICE}`, channel_type: "im", ts: "6.0", thread_ts: "1.0", user: ALICE, text: `<@${BOT}> is a &lt; b &amp;&amp; c? See <https://x.test/a|the doc> and <#C0AAA|eng>` },
    });
    expect(seen.direct).toEqual([`${ALICE}: is a < b && c? See the doc (https://x.test/a) and #eng @1.0`]);
  });

  it("answers a question request once every question has a pick", async () => {
    const { transport, seen } = await setup();
    const [rendered] = renderMessage({
      kind: "question",
      requestId: "Q1",
      questions: [
        { question: "Which database?", header: "Database", options: [{ label: "Postgres", description: "" }, { label: "SQLite", description: "" }], multiSelect: false },
        { question: "Which region?", header: "Region", options: [{ label: "us", description: "" }, { label: "eu", description: "" }], multiSelect: false },
      ],
    });
    const blocks = rendered?.blocks as any[];
    const button = (block: number, label: string) => blocks[block].elements.find((e: any) => e.text.text === label);
    const click = (b: any) =>
      transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: `D${ALICE}` }, message: { blocks }, actions: [{ action_id: b.action_id, value: b.value }] });
    await click(button(1, "SQLite"));
    expect(seen.answers).toEqual([]);
    await click(button(3, "eu"));
    expect(seen.answers).toEqual([{ requestId: "Q1", answer: { answers: { "Which database?": "SQLite", "Which region?": "eu" } } }]);
  });

  it("keys each answer by the question's own text, even with characters Slack escapes", async () => {
    const { transport, seen } = await setup();
    const question = "Keep R&D <beta> data?";
    const [rendered] = renderMessage({
      kind: "question",
      requestId: "Q3",
      questions: [{ question, header: "*Data*", options: [{ label: "Keep", description: "" }, { label: "Drop", description: "" }], multiSelect: false }],
    });
    const blocks = rendered?.blocks as any[];
    const keep = blocks[1].elements.find((e: any) => e.text.text === "Keep");
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: `D${ALICE}` }, message: { blocks }, actions: [{ action_id: keep.action_id, value: keep.value }] });
    expect(seen.answers).toEqual([{ requestId: "Q3", answer: { answers: { [question]: "Keep" } } }]);
  });

  it("gives each button of a question its own action id, which Slack requires within a block (GH-437)", () => {
    const [rendered] = renderMessage({
      kind: "question",
      requestId: "Q5",
      questions: [{ question: "Tea or coffee?", header: "Drink", options: [{ label: "Tea", description: "" }, { label: "Coffee", description: "" }], multiSelect: false }],
    });
    for (const block of (rendered?.blocks as any[]).filter((b) => b.type === "actions")) {
      const ids = block.elements.map((e: any) => e.action_id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("offers Chat about this under a question, and a click answers it as a wish to talk (GH-415)", async () => {
    const { transport, seen } = await setup();
    const [rendered] = renderMessage({
      kind: "question",
      requestId: "Q4",
      questions: [
        { question: "Which database?", header: "Database", options: [{ label: "Postgres", description: "" }, { label: "SQLite", description: "" }], multiSelect: false },
        { question: "Which checks?", header: "Checks", options: [{ label: "lint", description: "" }, { label: "e2e", description: "" }], multiSelect: true },
      ],
    });
    const blocks = rendered?.blocks as any[];
    const chat = blocks.flatMap((b) => (b.type === "actions" ? b.elements : [])).filter((e: any) => e.action_id === ACTION.clarify);
    expect(chat.map((e: any) => e.text.text)).toEqual(["Chat about this"]);
    // Every question's own buttons come before it.
    expect(blocks.at(-1).elements.at(-1).action_id).toBe(ACTION.clarify);
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: `D${ALICE}` }, message: { blocks }, actions: [{ action_id: ACTION.clarify, value: chat[0].value }] });
    expect(seen.answers).toEqual([{ requestId: "Q4", answer: { clarify: true } }]);

    const [answered] = renderMessage({
      kind: "question",
      requestId: "Q4",
      questions: [{ question: "Which database?", header: "Database", options: [{ label: "Postgres", description: "" }], multiSelect: false }],
      answered: { answers: {}, by: { id: ALICE }, clarify: true },
    });
    const text = JSON.stringify(answered?.blocks);
    expect(text).toContain("Chat about this");
    expect(text).not.toContain(ACTION.clarify);
  });

  it("answers a multi-select question from its checkboxes on Submit", async () => {
    const { transport, seen } = await setup();
    const [rendered] = renderMessage({
      kind: "question",
      requestId: "Q2",
      questions: [{ question: "Which checks?", header: "Checks", options: [{ label: "lint", description: "fast" }, { label: "e2e", description: "slow" }], multiSelect: true }],
    });
    const blocks = rendered?.blocks as any[];
    const options = blocks[1].elements[0].options;
    await transport.send("interactive", {
      type: "block_actions",
      user: { id: ALICE },
      channel: { id: `D${ALICE}` },
      message: { blocks },
      state: { values: { q0: { [ACTION.choose]: { selected_options: options } } } },
      actions: [{ action_id: ACTION.submit, value: "Q2" }],
    });
    expect(seen.answers).toEqual([{ requestId: "Q2", answer: { answers: { "Which checks?": "lint, e2e" } } }]);
  });
});

describe("session settings (GH-273)", () => {
  const settings = { model: "sonnet", effort: null, permissionMode: "auto" };

  it("shows a session's settings under its status, with a Settings button only when Slack may change them", async () => {
    const { api, messenger } = await setup();
    const thread = { channel: "G1" };
    await messenger.setStatus(thread, { status: "working", since: 1_800_000_000_000, settings: { ...settings, editable: true, sessionId: "s1" } });
    const editable = api.posted.at(-1)?.blocks as any[];
    expect(JSON.stringify(editable)).toContain("Model sonnet · Effort default · Mode auto");
    expect(editable.flatMap((b) => b.elements ?? (b.accessory ? [b.accessory] : [])).find((e: any) => e.action_id === ACTION.settings)?.value).toBe("s1");

    await messenger.setStatus(thread, { status: "working", since: 1_800_000_000_000, settings: { ...settings, editable: false, sessionId: "s1" } });
    const held = api.posted.at(-1)?.blocks as any[];
    expect(JSON.stringify(held)).toContain("Model sonnet · Effort the terminal's own · Mode auto");
    expect(JSON.stringify(held)).not.toContain(ACTION.settings);
  });

  it("opens a dialog of three menus with the current values, and never offers bypassing permissions", async () => {
    const { api, messenger } = await setup();
    await messenger.openSettings({ id: "T9" }, { sessionId: "s1", current: settings, models: ["opus", "sonnet", "haiku"] });
    expect(api.opened[0]?.triggerId).toBe("T9");
    const modal = api.opened[0]?.view;
    expect(modal.private_metadata).toBe("s1");
    const menus = modal.blocks.filter((b: any) => b.element?.type === "static_select");
    expect(menus).toHaveLength(3);
    const values = (m: any) => m.element.options.map((o: any) => o.value);
    expect(values(menus[0])).toEqual(["default", "opus", "sonnet", "haiku"]);
    expect(values(menus[1])).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
    expect(values(menus[2])).not.toContain("bypassPermissions");
    expect(menus.map((m: any) => m.element.initial_option?.value)).toEqual(["sonnet", "default", "auto"]);

    // A session already bypassing permissions shows it as its current mode.
    await messenger.openSettings({ id: "T10" }, { sessionId: "s1", current: { ...settings, permissionMode: "bypassPermissions" }, models: ["opus"] });
    const bypass = api.opened[1]?.view.blocks.filter((b: any) => b.element?.type === "static_select")[2];
    expect(bypass.element.initial_option.value).toBe("bypassPermissions");
  });

  it("maps a Settings click and a saved dialog to the handlers, the default as null", async () => {
    const { api, transport, messenger, seen } = await setup();
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: `D${ALICE}` }, trigger_id: "T3", actions: [{ action_id: ACTION.settings, value: "s1" }] });
    expect(seen.settingsClicked).toEqual([`${ALICE} D${ALICE} s1 T3`]);

    await messenger.openSettings({ id: "T3" }, { sessionId: "s1", current: settings, models: ["opus", "sonnet"] });
    const modal = api.opened[0]?.view;
    const values: Record<string, any> = {};
    const picks = ["opus", "default", "acceptEdits"];
    modal.blocks.filter((b: any) => b.element?.type === "static_select").forEach((b: any, i: number) => {
      values[b.block_id] = { [b.element.action_id]: { type: "static_select", selected_option: { value: picks[i] } } };
    });
    await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { id: "V1", callback_id: modal.callback_id, private_metadata: "s1", state: { values } } });
    expect(seen.settingsSaved).toEqual([{ person: ALICE, sessionId: "s1", settings: { model: "opus", effort: null, permissionMode: "acceptEdits" } }]);
  });

  it("saves the Default permission mode as Claude Code's default mode, not as no setting (GH-273)", async () => {
    const { api, transport, messenger, seen } = await setup();
    await messenger.openSettings({ id: "T4" }, { sessionId: "s1", current: settings, models: ["opus"] });
    const modal = api.opened[0]?.view;
    const values: Record<string, any> = {};
    modal.blocks.filter((b: any) => b.element?.type === "static_select").forEach((b: any) => {
      values[b.block_id] = { [b.element.action_id]: { type: "static_select", selected_option: { value: "default" } } };
    });
    await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { id: "V2", callback_id: modal.callback_id, private_metadata: "s1", state: { values } } });
    expect(seen.settingsSaved).toEqual([{ person: ALICE, sessionId: "s1", settings: { model: null, effort: null, permissionMode: "default" } }]);
  });
});

describe("the clean-up of session channels and dashboards", () => {
  it("archives a channel once, taking one already archived, gone or left as archived", async () => {
    const { api, messenger } = await setup();
    api.channels.set("G3", { id: "G3", archived: false });
    api.channels.set("G4", { id: "G4", archived: false, left: true });
    await messenger.archiveChannel({ id: "G3" });
    await messenger.archiveChannel({ id: "G3" });
    await messenger.archiveChannel({ id: "G9" });
    await messenger.archiveChannel({ id: "G4" });
    expect(api.channels.get("G3")?.archived).toBe(true);
  });

  it("unpins a message, taking one no longer pinned or in a channel the bot left as unpinned", async () => {
    const { api, messenger } = await setup();
    await messenger.unpin({ channel: "C1", id: "1.1" });
    expect(api.calls).toContain("unpin 1.1");
    for (const code of ["no_pin", "message_not_found", "not_in_channel", "channel_not_found", "is_archived"]) {
      api.unpinError = code;
      await messenger.unpin({ channel: "C1", id: "1.2" });
    }
    api.unpinError = "ratelimited";
    await expect(messenger.unpin({ channel: "C1", id: "1.2" })).rejects.toThrow("ratelimited");
  });

  it("takes a message in a channel the bot left as deleted", async () => {
    const { api, messenger } = await setup();
    for (const code of ["not_in_channel", "channel_not_found", "is_archived"]) {
      api.deleteError = code;
      await messenger.delete({ channel: "C1", id: "1.1" });
    }
  });
});

describe("people's messages", () => {
  it("reports the owner's direct message, and takes nothing from a private channel", async () => {
    const { transport, seen } = await setup();
    const send = (e: Record<string, unknown>) => transport.send("events_api", { event: { type: "message", user: ALICE, ts: "7.0", ...e } });
    await send({ channel: "G1", channel_type: "group", text: "top" });
    await send({ channel: `D${ALICE}`, channel_type: "im", text: "hello bot" });
    await send({ channel: `D${ALICE}`, channel_type: "im", text: "joined", subtype: "channel_join" });
    expect(seen.direct).toEqual([`${ALICE}: hello bot @D${ALICE}`]);
  });
});

describe("the catch-up message (GH-413, design §8)", () => {
  it("renders the omitted count, then each message in order, typed ones quoted", () => {
    const [only, ...rest] = renderMessage({ kind: "catchUp", omitted: 3, messages: [{ kind: "elsewhere", text: "fix it", from: "terminal" }, { kind: "reply", text: "**Fixed.**" }] });
    expect(rest).toEqual([]);
    const blocks = only?.blocks as any[];
    expect(blocks[0]).toMatchObject({ type: "context" });
    expect(blocks[0].elements[0].text).toBe("Recap of the session so far, 3 older messages omitted");
    expect(only?.text).toBe("Recap of the session so far, 3 older messages omitted");
    expect(blocks[1].text.text).toContain("From the terminal:");
    expect(blocks[1].text.text).toContain("> fix it");
    expect(blocks[2].text.text).toBe("*Fixed.*");
  });

  it("says it is a recap, with no count when nothing is omitted", () => {
    const [only] = renderMessage({ kind: "catchUp", omitted: 0, messages: [{ kind: "reply", text: "hi" }] });
    const blocks = only?.blocks as any[];
    expect(blocks.map((b) => b.type)).toEqual(["context", "section"]);
    expect(blocks[0].elements[0].text).toBe("Recap of the session so far");
  });

  it("fits one Slack message, dropping the oldest into the count", () => {
    const messages = Array.from({ length: 80 }, (_, i) => ({ kind: "reply" as const, text: `${i} ${"x".repeat(2000)}` }));
    const [only, ...rest] = renderMessage({ kind: "catchUp", omitted: 5, messages });
    expect(rest).toEqual([]);
    const blocks = only?.blocks as any[];
    expect(blocks.length).toBeLessThanOrEqual(MAX_BLOCKS);
    expect(JSON.stringify(blocks).length).toBeLessThanOrEqual(40_000);
    const kept = blocks.length - 1;
    expect(blocks[0].elements[0].text).toBe(`Recap of the session so far, ${5 + 80 - kept} older messages omitted`);
    // The newest are kept.
    expect(blocks.at(-1).text.text.startsWith("79 ")).toBe(true);
  });
});

describe("the take-over question (GH-717)", () => {
  const warning = (where: string) =>
    `This session is running ${where}. Sending your message here stops the work in progress there and resumes the session in the command center. Some work might be lost.`;

  it("asks in the channel with the warning and the Stop it and send and Cancel buttons", async () => {
    const { api, messenger } = await setup();
    const at = await messenger.askTakeOver({ channel: "G1" }, { sessionId: "s1", where: "terminal" });
    const posted = api.posted.at(-1);
    expect(at).toEqual({ channel: "G1", id: posted?.ts });
    expect(posted?.thread_ts).toBeUndefined();
    expect(posted?.text).toBe(warning("in a terminal"));
    const blocks = posted?.blocks as any[];
    expect(blocks[0]).toMatchObject({ type: "section", text: { text: warning("in a terminal") } });
    const actions = blocks.find((b) => b.type === "actions");
    expect(actions.elements.map((e: any) => [e.action_id, e.text.text, e.value])).toEqual([
      [ACTION.takeoverConfirm, "Stop it and send", "s1"],
      [ACTION.takeoverCancel, "Cancel", "s1"],
    ]);
    expect(ACTION.takeoverConfirm).toBe("cc_takeover_confirm");
    expect(ACTION.takeoverCancel).toBe("cc_takeover_cancel");
    await messenger.askTakeOver({ channel: "G1" }, { sessionId: "s1", where: "background" });
    expect(api.posted.at(-1)?.text).toBe(warning("in the background"));
  });

  it("raises onTakeOverAnswered with the clicker, the session and the question, for either button", async () => {
    const { transport, seen } = await setup();
    const click = (action_id: string) =>
      transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: "G1" }, message: { ts: "7.0" }, actions: [{ action_id, value: "s1" }] });
    await click(ACTION.takeoverConfirm);
    await click(ACTION.takeoverCancel);
    await transport.send("interactive", { type: "block_actions", user: { id: "UOTHER" }, channel: { id: "G1" }, message: { ts: "7.0" }, actions: [{ action_id: ACTION.takeoverConfirm, value: "s1" }] });
    expect(seen.takeOvers).toEqual([
      { person: ALICE, sessionId: "s1", at: "G1 7.0", confirm: true },
      { person: ALICE, sessionId: "s1", at: "G1 7.0", confirm: false },
      // The command center answers someone who isn't an owner; the messenger reports every click.
      { person: "UOTHER", sessionId: "s1", at: "G1 7.0", confirm: true },
    ]);
  });

  it("edits the question to its outcome, with no buttons left", async () => {
    const { api, messenger } = await setup();
    const at = { channel: "G1", id: "7.0" };
    await messenger.updateTakeOver(at, "taken_over");
    await messenger.updateTakeOver(at, "cancelled");
    await messenger.updateTakeOver(at, "failed");
    await messenger.updateTakeOver(at, "expired");
    expect(api.updated.map((u) => [u.channel, u.ts, u.text])).toEqual([
      ["G1", "7.0", "Stopped the session where it was running; it continues here."],
      ["G1", "7.0", "Not sent: the session keeps running where it is."],
      ["G1", "7.0", "The session couldn't be taken over."],
      ["G1", "7.0", "This question has expired."],
    ]);
    for (const u of api.updated) expect(JSON.stringify(u.blocks ?? [])).not.toContain("cc_takeover");
  });
});

describe("the owner's direct messages with the assistant experience (GH-717)", () => {
  it("opens the owner's direct-message channel once, and posts there at the top level or in a thread", async () => {
    const { api, messenger } = await setup();
    expect(await messenger.ownerDm()).toEqual({ id: `D${ALICE}` });
    expect(await messenger.ownerDm()).toEqual({ id: `D${ALICE}` });
    expect(api.calls.filter((c) => c.startsWith("openDm"))).toEqual([`openDm ${ALICE}`]);
    const top = await messenger.postDm("Needs you");
    const reply = await messenger.postDm("an answer", "5.0");
    expect(api.posted.map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
      [`D${ALICE}`, undefined, "Needs you"],
      [`D${ALICE}`, "5.0", "an answer"],
    ]);
    expect(top).toEqual({ channel: `D${ALICE}`, id: api.posted[0]?.ts });
    expect(reply).toEqual({ channel: `D${ALICE}`, id: api.posted[1]?.ts });
  });

  it("posts buttons under a direct message, and passes a click on with its action, value and message (GH-1017)", async () => {
    const { api, transport, messenger, seen } = await setup();
    const at = await messenger.postDm("Session can't be got going.", "5.0", [
      { action: "resume", label: "Resume", value: "work:w1", style: "primary" },
      { action: "abandon", label: "Abandon", value: "work:w1", style: "danger" },
    ]);
    const blocks = api.posted[0]?.blocks as any[];
    expect(blocks[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "Session can't be got going." } });
    expect(blocks[1].elements.map((b: any) => [b.action_id, b.text.text, b.value, b.style])).toEqual([
      ["cc_dm_resume", "Resume", "work:w1", "primary"],
      ["cc_dm_abandon", "Abandon", "work:w1", "danger"],
    ]);
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, channel: { id: at.channel }, message: { ts: at.id }, actions: [{ action_id: "cc_dm_resume", value: "work:w1" }] });
    expect(seen.dmButtons).toEqual([`${ALICE} resume work:w1 ${at.channel} ${at.id}`]);
  });

  it("swaps a clicked direct message's buttons for a pending line before passing the click on, and drops a second click (GH-1135)", async () => {
    const { api, transport, messenger, seen } = await setup();
    const at = await messenger.postDm("Session can't be got going.", "5.0", [
      { action: "resume", label: "Resume", value: "work:w1", style: "primary" },
      { action: "abandon", label: "Abandon", value: "work:w1", style: "danger" },
    ]);
    const blocks = api.posted[0]?.blocks as any[];
    const click = { type: "block_actions", user: { id: ALICE }, channel: { id: at.channel }, message: { ts: at.id, text: "Session can't be got going.", blocks }, actions: [{ action_id: "cc_dm_resume", value: "work:w1" }] };
    await transport.send("interactive", click);
    await transport.send("interactive", click);
    expect(api.calls.slice(-2)).toEqual([`update ${at.id}`, "clicked resume"]);
    const pending = api.updated.at(-1)?.blocks as any[];
    expect(pending.some((b) => b.type === "actions")).toBe(false);
    expect(pending.at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "_Passing it on…_" }] });
    expect(seen.dmButtons).toHaveLength(1);
    await seen.settles[0]?.("_You resumed it._");
    expect((api.updated.at(-1)?.blocks as any[]).at(-1)).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: "_You resumed it._" }] });
    await transport.send("interactive", click);
    expect(seen.dmButtons).toHaveLength(2);
    await seen.settles[1]?.(null);
    expect(api.updated.at(-1)?.blocks).toEqual(blocks);
  });

  it("swaps a clicked option in an action's dialog for a pending line, and puts it back when the click settles without a line (GH-1135)", async () => {
    const { api, transport, seen } = await setup();
    const options = { type: "actions", elements: [{ type: "button", action_id: "cc_dm_answer_0", text: { type: "plain_text", text: "Staging" }, value: "work:w1 t0" }] };
    const view = { id: "V1", hash: "H1", type: "modal", callback_id: "cc_action", title: { type: "plain_text", text: "Action" }, private_metadata: JSON.stringify({ channel: "D0OWNER", id: "1800000000.000500", workKey: "work:w1" }), blocks: [{ type: "section", text: { type: "mrkdwn", text: "Which?" } }, options], state: { values: {} } };
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, container: { type: "view" }, view, actions: [{ action_id: "cc_dm_answer_0", value: "work:w1 t0" }] });
    const pending = api.viewUpdates.at(-1) as any;
    expect(pending).toMatchObject({ viewId: "V1", hash: "H1" });
    expect(pending.view.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "Which?" } }, { type: "context", elements: [{ type: "mrkdwn", text: "_Passing it on…_" }] }]);
    expect(pending.view).toMatchObject({ type: "modal", callback_id: "cc_action", private_metadata: view.private_metadata });
    expect(pending.view.id).toBeUndefined();
    await seen.settles[0]?.(null);
    expect((api.viewUpdates.at(-1) as any).view.blocks).toEqual(view.blocks);
  });

  it("turns a reply under a root that is gone into a gone error, and leaves other failures as they are (GH-961)", async () => {
    const { api, messenger } = await setup();
    for (const code of ["thread_not_found", "message_not_found", "invalid_thread_ts"]) {
      api.postError = code;
      await expect(messenger.postDm("an answer", "5.0")).rejects.toMatchObject({ kind: "gone" });
    }
    api.postError = "channel_is_archived";
    await expect(messenger.postDm("an answer", "5.0")).rejects.not.toBeInstanceOf(MessengerError);
    api.postError = "thread_not_found";
    await expect(messenger.postDm("top level")).rejects.not.toBeInstanceOf(MessengerError);
  });

  it("posts the supervisor's Markdown as Slack mrkdwn, a mention first, and splits long text under Slack's limit", async () => {
    const { api, messenger } = await setup();
    await messenger.postDm("[y](https://x) Access to grant: **read** & write, for \\*not\\_bold\\*\n> quoted", undefined, undefined, { id: ALICE });
    expect(api.posted[0]?.text).toBe(`<@${ALICE}> <https://x|y> Access to grant: *read* &amp; write, for *not_bold*\n> quoted`);
    const line = "• [GH-717 · Supervisor](https://example.slack.com/archives/C1): building increment 5";
    const long = Array.from({ length: 200 }, () => line).join("\n");
    await messenger.postDm(long, "5.0");
    const parts = api.posted.slice(1).map((p) => p.text);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(MAX_TEXT);
    expect(parts.join("\n")).toBe(long.replaceAll("[GH-717 · Supervisor](https://example.slack.com/archives/C1)", "<https://example.slack.com/archives/C1|GH-717 · Supervisor>"));
  });

  it("sets a thread's status, and clears it", async () => {
    const { api, messenger } = await setup();
    const thread = { channel: `D${ALICE}`, root: "5.0" };
    await messenger.setThreadStatus(thread, "is checking GH-717…");
    await messenger.setThreadStatus(thread, "");
    expect(api.assistant).toEqual([`status D${ALICE} 5.0 is checking GH-717…`, `status D${ALICE} 5.0 `]);
  });

  it("logs a missing assistant:write scope once and otherwise carries on, and throws any other error", async () => {
    const { api, messenger, logged } = await setup();
    const thread = { channel: `D${ALICE}`, root: "5.0" };
    api.assistantError = "missing_scope";
    await messenger.setThreadStatus(thread, "is checking…");
    await messenger.setThreadStatus(thread, "");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("assistant:write");
    api.assistantError = "ratelimited";
    await expect(messenger.setThreadStatus(thread, "x")).rejects.toThrow("ratelimited");
  });

  it("takes the owner opening the Messages tab without a call or a handler: the manifest's prompts are what the agent view shows", async () => {
    const { api, transport, seen } = await setup();
    const answer = await transport.send("events_api", { event: { type: "app_home_opened", user: ALICE, channel: `D${ALICE}`, tab: "messages" } });
    expect(answer).toBeUndefined();
    expect(api.calls).toEqual([]);
    expect(api.assistant).toEqual([]);
    expect(seen.direct).toEqual([]);
  });

  it("reads the owner's direct messages after a ts: top level, the replies in their threads, and a reply under an old root, oldest first", async () => {
    const { api, messenger } = await setup();
    api.historyMessages = [
      { ts: "300.000002", user: ALICE, text: "newer top", replyCount: 1 },
      { ts: "250.000000", user: BOT, botId: "B1", text: "a report" },
      { ts: "200.000001", user: ALICE, text: "older top" },
      { ts: "200.000000", user: ALICE, text: "the since message itself" },
      { ts: "210.000000", user: "UOTHER", text: "someone else" },
    ];
    api.repliesByRoot = {
      "300.000002": [{ ts: "300.000002", user: ALICE, text: "newer top", replyCount: 1 }, { ts: "301.000000", user: ALICE, text: "in its thread", threadTs: "300.000002" }],
      // A report sent days ago: the root is older than `since`, the reply is new.
      "100.000000": [{ ts: "100.000000", user: BOT, botId: "B1", text: "old report" }, { ts: "150.000000", user: ALICE, text: "too old" }, { ts: "260.000000", user: ALICE, text: "reply to an old report", threadTs: "100.000000" }, { ts: "270.000000", user: BOT, botId: "B1", text: "bot reply" }],
    };
    const got = await messenger.dmHistory(200_000, ["100.000000", "300.000002"]);
    expect(got.map((m) => [m.text, m.thread, m.at])).toEqual([
      ["older top", { channel: `D${ALICE}` }, { channel: `D${ALICE}`, id: "200.000001" }],
      ["reply to an old report", { channel: `D${ALICE}`, root: "100.000000" }, { channel: `D${ALICE}`, id: "260.000000" }],
      ["newer top", { channel: `D${ALICE}` }, { channel: `D${ALICE}`, id: "300.000002" }],
      ["in its thread", { channel: `D${ALICE}`, root: "300.000002" }, { channel: `D${ALICE}`, id: "301.000000" }],
    ]);
    // One history read reaches back to the oldest root, for each root's latest reply.
    expect(api.historyOldest).toEqual([100]);
  });

  it("reads the replies only of threads with a reply after the ts, and of roots history didn't return", async () => {
    const { api, messenger } = await setup();
    api.historyMessages = [
      { ts: "300.000000", user: ALICE, text: "new top", replyCount: 1, latestReply: "301.000000" },
      { ts: "120.000000", user: BOT, botId: "B1", text: "quiet report", replyCount: 2, latestReply: "150.000000" },
      { ts: "110.000000", user: BOT, botId: "B1", text: "busy report", replyCount: 1, latestReply: "250.000000" },
      { ts: "105.000000", user: BOT, botId: "B1", text: "report nobody answered" },
    ];
    api.repliesByRoot = {
      "300.000000": [{ ts: "301.000000", user: ALICE, text: "in the new thread", threadTs: "300.000000" }],
      "110.000000": [{ ts: "250.000000", user: ALICE, text: "late reply", threadTs: "110.000000" }],
      "90.000000": [{ ts: "260.000000", user: ALICE, text: "under a root history missed", threadTs: "90.000000" }],
    };
    const got = await messenger.dmHistory(200_000, ["120.000000", "110.000000", "105.000000", "90.000000"]);
    expect(api.calls.filter((c) => c.startsWith("replies")).sort()).toEqual(["replies 110.000000", "replies 300.000000", "replies 90.000000"]);
    expect(got.map((m) => m.text)).toEqual(["late reply", "under a root history missed", "new top", "in the new thread"]);
  });
});

describe("a /ob from an app whose manifest still has it", () => {
  it("gets no answer and calls no handler", async () => {
    const api = new FakeApi();
    const transport = new FakeTransport();
    const messenger = new SlackMessenger(api, transport, { owner: ALICE });
    const called: string[] = [];
    const handlers = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => void called.push(`${String(name)} ${JSON.stringify(args)}`) });
    await messenger.start(handlers as unknown as MessengerHandlers);
    called.length = 0;
    const ack = await transport.send("slash_commands", { command: "/ob", text: "", user_id: ALICE, channel_id: `D${ALICE}`, trigger_id: "TC", response_url: "https://hooks.slack.test/cmd" });
    expect(ack).toBeUndefined();
    expect(called).toEqual([]);
  });
});

describe("quiet Slack: status messages, blockers replies, the overview and dives", () => {
  const DM = `D${ALICE}`;
  const card: WorkCard = {
    workKey: "work:w1",
    state: "in_progress",
    name: "GH-1090",
    title: "Fix the login redirect",
    link: "https://github.com/o/r/issues/1090",
    stage: "Building",
    progress: { done: 6, total: 9 },
    actions: [],
    pullRequests: [{ label: "#1091", url: "https://github.com/o/r/pull/1091", state: "open, checks passing" }],
    latest: { text: "task \"Add the redirect test\" done", at: 1_800_000_000_000 },
    dive: { sessionId: "s1" },
  };
  const textOf = (blocks: any[]): string => JSON.stringify(blocks);

  const pick = { kind: "need" as const, title: "Which database?", item: { actions: "Pick the database", why: "The totals can't be checked without it.", question: { text: "Which database?", options: [{ action: "answer_0", label: "Staging", value: "work:w1 t0", style: "primary" as const }, { action: "answer_1", label: "Production copy", value: "work:w1 t0" }] } } };
  const stuck = { kind: "cannot_resume" as const, title: "Run `claude --resume s1` on mac-mini", item: { actions: "To resume it yourself, run `claude --resume s1` on mac-mini.", why: null, question: { text: "Resume it, or abandon the build?", options: [{ action: "resume", label: "Resume", value: "work:w1", style: "primary" as const }, { action: "abandon", label: "Abandon", value: "work:w1", style: "danger" as const }] } } };
  const prompt = { kind: "request" as const, title: "Answer the permission prompt or question of Build", item: { actions: "Answer the permission prompt or question of the session Build, posted below.", why: null, question: null } };

  it("renders a build's status message as its state, its actions under a Waiting on you header, a progress bar with its percentage, its pull requests, then Dive in and Details", () => {
    const [only, ...rest] = renderMessage({ kind: "workCard", card: { ...card, state: "waiting_on_you", actions: [pick, stuck] } });
    expect(rest).toEqual([]);
    const blocks = only?.blocks as any[];
    expect(only?.text).toBe("Blocked: GH-1090 Fix the login redirect, 67% done");
    expect(blocks[0].text.text).toBe(":red_circle: *Blocked*   <https://github.com/o/r/issues/1090|GH-1090> · Fix the login redirect");
    expect(blocks[1].text.text).toBe("*Waiting on you*");
    expect(blocks[2]).toMatchObject({ text: { text: "• Which database?" }, accessory: { action_id: "cc_action_open", value: "0", text: { text: "Open" } } });
    expect(blocks[3]).toMatchObject({ text: { text: "• Run `claude --resume s1` on mac-mini" }, accessory: { action_id: "cc_action_open", value: "1" } });
    expect(blocks[4].text.text).toBe("▰▰▰▰▰▰▰▱▱▱  *67%*  Building");
    expect(blocks[5].text.text).toBe("*Pull requests*\n<https://github.com/o/r/pull/1091|#1091> open, checks passing");
    expect(blocks[6].elements[0].text).toContain("Latest: task \"Add the redirect test\" done");
    expect(blocks[7].elements).toEqual([
      expect.objectContaining({ type: "button", action_id: "cc_dive", value: "s1", text: expect.objectContaining({ text: "Dive in" }) }),
      expect.objectContaining({ type: "button", action_id: "cc_activity", value: "work:w1", text: expect.objectContaining({ text: "Details" }) }),
    ]);
  });

  it("says one of four words on its top line, and lists no actions and no pull requests when there are none", () => {
    const top = (state: WorkCard["state"]) => ((renderMessage({ kind: "workCard", card: { ...card, state, pullRequests: [] } })[0]?.blocks as any[])[0].text.text as string).split("   ")[0];
    expect(["in_progress", "waiting_on_you", "error", "delivered"].map((s) => top(s as WorkCard["state"]))).toEqual([":large_green_circle: *In Progress*", ":red_circle: *Blocked*", ":warning: *Error*", ":white_check_mark: *Delivered*"]);
    const blocks = renderMessage({ kind: "workCard", card: { ...card, pullRequests: [], progress: { done: 0, total: 6 } } })[0]?.blocks as any[];
    expect(blocks.map((b) => b.type)).toEqual(["section", "section", "context", "actions"]);
    expect(blocks[1].text.text).toBe("▱▱▱▱▱▱▱▱▱▱  *0%*  Building");
  });

  it("maps Open on an action to its handler with the status message, and opens the action's dialog with its details and options", async () => {
    const { transport, seen, api, messenger } = await setup();
    await transport.send("interactive", { type: "block_actions", trigger_id: "T9", user: { id: ALICE }, channel: { id: DM }, message: { ts: "1800000000.000500" }, actions: [{ action_id: "cc_action_open", value: "1" }] });
    expect(seen.dives).toEqual([`action ${ALICE} ${DM} 1800000000.000500 1 T9`]);
    await messenger.openAction({ id: "T9" }, { at: { channel: DM, id: "1800000000.000500" }, workKey: "work:w1", name: "GH-1090 · Fix the login redirect", action: pick, dive: null });
    const view = api.opened.at(-1)?.view;
    expect(view).toMatchObject({ callback_id: "cc_action", title: { text: "Action needed" }, submit: { text: "Send" } });
    expect(JSON.parse(view.private_metadata)).toEqual({ channel: DM, id: "1800000000.000500", workKey: "work:w1" });
    expect(textOf(view.blocks)).toContain("Pick the database");
    expect(textOf(view.blocks)).toContain("The totals can't be checked without it.");
    expect(view.blocks.find((b: any) => b.type === "actions").elements.map((e: any) => [e.action_id, e.text.text, e.value])).toEqual([["cc_dm_answer_0", "Staging", "work:w1 t0"], ["cc_dm_answer_1", "Production copy", "work:w1 t0"]]);
    expect(view.blocks.at(-1)).toMatchObject({ type: "input", block_id: "cc_action_reply" });
  });

  it("gives Error's dialog Resume and Abandon, and a prompt's dialog Dive in, neither with a box to type in", () => {
    const error = renderAction({ at: { channel: DM, id: "1" }, workKey: "work:w1", name: "GH-1090", action: stuck, dive: { sessionId: "s1" } }) as any;
    expect(textOf(error.blocks)).toContain("claude --resume s1");
    expect(error.blocks.find((b: any) => b.type === "actions").elements.map((e: any) => e.action_id)).toEqual(["cc_dm_resume", "cc_dm_abandon"]);
    expect(error.submit).toBeUndefined();
    const request = renderAction({ at: { channel: DM, id: "1" }, workKey: "work:w1", name: "GH-1090", action: prompt, dive: { sessionId: "s1" } }) as any;
    expect(request.blocks.find((b: any) => b.type === "actions").elements[0]).toMatchObject({ action_id: "cc_dive", value: "s1" });
    expect(request.blocks.some((b: any) => b.type === "input")).toBe(false);
  });

  it("takes a click in an action's dialog as one on its status message, and sends what the owner typed there", async () => {
    const { transport, seen } = await setup();
    const view = { callback_id: "cc_action", private_metadata: JSON.stringify({ channel: DM, id: "1800000000.000500", workKey: "work:w1" }) };
    await transport.send("interactive", { type: "block_actions", trigger_id: "T9", user: { id: ALICE }, container: { type: "view" }, view, actions: [{ action_id: "cc_dm_answer_1", value: "work:w1 t0" }] });
    expect(seen.dmButtons).toEqual([`${ALICE} answer_1 work:w1 t0 ${DM} 1800000000.000500`]);
    const empty = (await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { ...view, state: { values: { cc_action_reply: { cc_action_reply: { value: "  " } } } } } })) as any;
    expect(empty).toEqual({ response_action: "errors", errors: { cc_action_reply: "Enter what to tell the session." } });
    await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { ...view, state: { values: { cc_action_reply: { cc_action_reply: { value: " Stored it. " } } } } } });
    expect(seen.dives.at(-1)).toBe(`replied ${ALICE} ${DM} 1800000000.000500 work:w1 Stored it.`);
  });

  it("lists every blocker in one reply, with each question's options as buttons, and drops the buttons once closed", () => {
    const message = {
      kind: "blockers" as const,
      mention: ALICE,
      name: "GH-1090",
      blockers: [
        { actions: "Store the token with `pixie-env secret set`", why: "The live run needs it.", question: null },
        { actions: "Pick the storage", why: null, question: { text: "Where do dives live?", options: [{ action: "answer_0", label: "DM", value: "need:1:Pick", style: "primary" as const }, { action: "answer_1", label: "Channel", value: "need:1:Pick" }] } },
      ],
    };
    const [only, ...rest] = renderMessage(message);
    expect(rest).toEqual([]);
    const blocks = only?.blocks as any[];
    expect(blocks[0].text.text).toBe(`<@${ALICE}> *GH-1090* needs you:`);
    expect(textOf(blocks)).toContain("*Blocker 1*\\nStore the token with `pixie-env secret set`");
    expect(textOf(blocks)).toContain("The live run needs it.");
    expect(textOf(blocks)).toContain("*Blocker 2*\\nPick the storage");
    const actions = blocks.filter((b) => b.type === "actions");
    expect(actions).toHaveLength(1);
    expect(actions[0].elements.map((e: any) => [e.action_id, e.text.text, e.value])).toEqual([["cc_dm_answer_0", "DM", "need:1:Pick"], ["cc_dm_answer_1", "Channel", "need:1:Pick"]]);
    const [closed] = renderMessage({ ...message, closed: "It works again." });
    expect((closed?.blocks as any[]).some((b) => b.type === "actions")).toBe(false);
    expect(textOf(closed?.blocks as any[])).toContain("It works again.");
  });

  it("shows an answered blocker with the owner's words and no buttons, on the status message, the blockers reply and the dialog", () => {
    const sent = { ...pick, item: { ...pick.item, answered: { words: "Staging", delivered: false } } };
    const delivered = { ...pick, item: { ...pick.item, answered: { words: "Staging", delivered: true } } };
    const cardBlocks = renderMessage({ kind: "workCard", card: { ...card, actions: [delivered] } })[0]?.blocks as any[];
    expect(textOf(cardBlocks)).toContain("_Resolving: you answered “Staging”. Waiting for the session._");
    expect(textOf(cardBlocks)).not.toContain("*Waiting on you*");
    const reply = renderMessage({ kind: "blockers", mention: ALICE, name: "GH-1090", blockers: [sent.item] })[0]?.blocks as any[];
    expect(textOf(reply)).toContain("_Resolving: you answered “Staging”. Passing it on…_");
    expect(reply.some((b) => b.type === "actions")).toBe(false);
    const dialog = renderAction({ at: { channel: DM, id: "1" }, workKey: "work:w1", name: "GH-1090", action: delivered, dive: null }) as any;
    expect(textOf(dialog.blocks)).toContain("_Resolving: you answered “Staging”. Waiting for the session._");
    expect(dialog.blocks.some((b: any) => b.type === "actions" || b.type === "input")).toBe(false);
    expect(dialog.submit).toBeUndefined();
  });

  it("numbers the blockers only when there are several, since a blocker's actions are often a numbered list", () => {
    const [only] = renderMessage({ kind: "blockers", mention: ALICE, name: "GH-1090", blockers: [{ actions: "1. Run /ob:hello\n2. Add a remote", why: null, question: null }] });
    const blocks = only?.blocks as any[];
    expect(blocks[1].text.text).toBe("1. Run /ob:hello\n2. Add a remote");
  });

  const row = (i: number) => ({ state: "in_progress" as const, name: `GH-${i}`, title: `Work ${i}`, link: null, progress: "Building 3/5 tasks", movedAt: 1_800_000_000_000, thread: { channel: DM, id: `1800000000.0012${String(i).padStart(2, "0")}` } });
  const built = (i: number) => ({ row: row(i), card: { ...card, workKey: `work:w${i}`, name: `GH-${i}`, title: `Work ${i}` } });

  it("draws the status dashboard as each build's status message, with Open thread beside its buttons, within Slack's 100 blocks", async () => {
    const { api, transport, status } = await setup();
    const blocked = { ...built(0), card: { ...built(0).card, state: "waiting_on_you" as const, actions: [pick] } };
    const overview: Overview = {
      at: 1_800_000_000_000,
      counts: { needsYou: 1, inProgress: 20, delivered: 3 },
      groups: [
        { project: "pixie-swe", builds: [blocked, ...Array.from({ length: 9 }, (_, i) => built(i + 1))] },
        { project: "ouroboros", builds: Array.from({ length: 10 }, (_, i) => built(i + 10)) },
      ],
      more: 7,
    };
    status.reply = { overview };
    await transport.send("slash_commands", { command: "/ob-status", text: "", user_id: ALICE, channel_id: CHANNEL, trigger_id: "TS" });
    const view = api.opened[0]?.view;
    const blocks = view.blocks as any[];
    expect(view).toMatchObject({ callback_id: "cc_overview", notify_on_close: true, title: { text: "Work overview" } });
    expect(blocks.length).toBeLessThanOrEqual(100);
    expect(textOf(blocks)).toContain(":red_circle: *1* need you");
    expect(textOf(blocks)).toContain("*pixie-swe*");
    // The blocked build's status message, as its thread shows it, with its blocker's Open button.
    const first = renderMessage({ kind: "workCard", card: blocked.card })[0]?.blocks as any[];
    const shown = blocks.filter((b) => String(b.block_id ?? "").startsWith(`${DM}/1800000000.001200~`));
    expect(shown.map(({ block_id: _, ...b }) => b).slice(0, first.length - 1)).toEqual(first.slice(0, -1));
    expect(shown.find((b) => b.accessory?.action_id === "cc_action_open")?.accessory.value).toBe("0");
    expect(shown.at(-1).elements.map((e: any) => e.text.text)).toEqual(["Dive in", "Details", "Open thread"]);
    expect(shown.at(-1).elements[2]).toMatchObject({ url: `https://acme.slack.com/archives/${DM}/p1800000000001200?thread_ts=1800000000.001200&cid=${DM}` });
    // Builds past Slack's cap are counted, with the 7 the overview left out.
    const drawn = new Set(blocks.map((b) => String(b.block_id ?? "").split("~")[0] ?? "").filter((id) => id.startsWith(DM)));
    expect(textOf(blocks)).toContain(`and ${7 + 20 - drawn.size} more`);
  });

  it("shows a build without a status message yet as its one-line row, with no button", async () => {
    const { api, transport, status } = await setup();
    const overview: Overview = { at: 1_800_000_000_000, counts: { needsYou: 0, inProgress: 1, delivered: 0 }, groups: [{ project: "pixie-swe", builds: [{ row: { ...row(1), name: "GH-1", title: null, progress: "Designing", thread: null }, card: null }] }], more: 0 };
    status.reply = { overview };
    await transport.send("slash_commands", { command: "/ob-status", text: "", user_id: ALICE, channel_id: CHANNEL, trigger_id: "TS" });
    const blocks = api.opened[0]?.view.blocks as any[];
    expect(textOf(blocks)).toContain("*GH-1*\\nDesigning");
    expect(blocks.filter((b) => b.accessory !== undefined || b.type === "actions")).toEqual([]);
  });

  it("takes Open and Details on the dashboard as clicks on the build's status message, and opens their dialogs on top of it", async () => {
    const { transport, seen, api, messenger } = await setup();
    const view = { id: "V1", callback_id: "cc_overview" };
    const click = (action_id: string, value: string) => transport.send("interactive", { type: "block_actions", trigger_id: "T9", user: { id: ALICE }, container: { type: "view" }, view, actions: [{ action_id, value, block_id: `${DM}/1800000000.000500~2` }] });
    await click("cc_action_open", "0");
    await click("cc_activity", "work:w1");
    expect(seen.dives).toEqual([`action ${ALICE} ${DM} 1800000000.000500 0 T9 in dialog`, `activity ${ALICE} work:w1 T9 in dialog`]);
    await messenger.openAction({ id: "T9", inDialog: true }, { at: { channel: DM, id: "1800000000.000500" }, workKey: "work:w1", name: "GH-1090", action: pick, dive: null });
    await messenger.openActivity({ id: "T9", inDialog: true }, { name: "GH-1090", criteria: [], tasks: [], items: [] });
    expect(api.opened).toEqual([]);
    expect(api.pushed.map((p) => p.view.title.text)).toEqual(["Action needed", "Details"]);
  });

  it("redraws an open dashboard when a status message it shows is edited, until the owner closes it", async () => {
    const { api, transport, status, messenger } = await setup();
    status.reply = { overview: { at: 1_800_000_000_000, counts: { needsYou: 1, inProgress: 0, delivered: 0 }, groups: [{ project: "pixie-swe", builds: [built(1), built(2)] }], more: 0 } };
    await transport.send("slash_commands", { command: "/ob-status", text: "", user_id: ALICE, channel_id: CHANNEL, trigger_id: "TS" });
    const answered = { ...built(1).card, actions: [{ ...pick, item: { ...pick.item, answered: { words: "Staging", delivered: false } } }] };
    await messenger.update({ channel: DM, id: "1800000000.001299" }, { kind: "workCard", card: answered });
    expect(api.viewUpdates).toEqual([]);
    await messenger.update(row(1).thread, { kind: "workCard", card: answered });
    expect(api.viewUpdates.map((u) => u.viewId)).toEqual(["V1"]);
    const redrawn = api.viewUpdates[0]?.view;
    expect(redrawn).toMatchObject({ callback_id: "cc_overview", title: { text: "Work overview" } });
    expect(textOf(redrawn.blocks)).toContain("_Resolving: you answered “Staging”. Passing it on…_");
    expect(textOf(redrawn.blocks)).toContain("GH-2");
    await transport.send("interactive", { type: "view_closed", view: { id: "V1", callback_id: "cc_overview" } });
    await messenger.update(row(1).thread, { kind: "workCard", card: built(1).card });
    expect(api.viewUpdates).toHaveLength(1);
  });

  it("opens the overview in a modal for /ob-status, from any conversation, and answers with the note it is given otherwise", async () => {
    const { api, transport, status } = await setup();
    const overview: Overview = { at: 1_800_000_000_000, counts: { needsYou: 0, inProgress: 1, delivered: 0 }, groups: [{ project: "pixie-swe", builds: [{ row: { state: "in_progress", name: "GH-1", title: null, link: null, progress: "Designing", movedAt: 1_800_000_000_000, thread: { channel: DM, id: "1800000000.000100" } }, card: null }] }], more: 0 };
    status.reply = { overview };
    const ack = await transport.send("slash_commands", { command: "/ob-status", text: "", user_id: ALICE, channel_id: CHANNEL, trigger_id: "TS" });
    expect(ack).toBeUndefined();
    expect(status.asked).toEqual([ALICE]);
    expect(api.opened).toHaveLength(1);
    expect(api.opened[0]?.triggerId).toBe("TS");
    const view = api.opened[0]?.view;
    expect(view).toMatchObject({ type: "modal", title: { text: "Work overview" } });
    expect(textOf(view.blocks)).toContain("*1* in progress");
    expect(view.blocks.find((b: any) => b.accessory !== undefined)?.accessory).toMatchObject({ url: `https://acme.slack.com/archives/${DM}/p1800000000000100?thread_ts=1800000000.000100&cid=${DM}` });
    status.reply = { note: "Only the owner of this command center can use `/ob-status`." };
    const note = await transport.send("slash_commands", { command: "/ob-status", text: "", user_id: "UBOB", channel_id: CHANNEL, trigger_id: "TS2" });
    expect(note).toEqual({ response_type: "ephemeral", text: "Only the owner of this command center can use `/ob-status`." });
    expect(api.opened).toHaveLength(1);
    await transport.send("slash_commands", { command: "/ob-status-magicbox", text: "", user_id: ALICE, channel_id: CHANNEL, trigger_id: "TS3" });
    expect(status.asked).toEqual([ALICE, "UBOB", ALICE]);
  });

  it("draws the dashboard message as the Open status dashboard button alone, with no overview in it", () => {
    const [only, ...rest] = renderMessage({ kind: "dashboard" }, "https://acme.slack.com/");
    expect(rest).toEqual([]);
    expect(only).toEqual({ text: "Open status dashboard", blocks: [{ type: "actions", elements: [{ type: "button", action_id: ACTION.dashboard, text: { type: "plain_text", text: "Open status dashboard" } }] }] });
  });

  it("opens the live overview for Open status dashboard, as /ob-status does, and tells the clicker alone the note otherwise", async () => {
    const { api, transport, status } = await setup();
    const overview: Overview = { at: 1_800_000_000_000, counts: { needsYou: 0, inProgress: 1, delivered: 0 }, groups: [], more: 0 };
    const click = (user: string, trigger_id: string) => transport.send("interactive", { type: "block_actions", trigger_id, user: { id: user }, channel: { id: DM }, message: { ts: "1800000000.000500" }, actions: [{ action_id: ACTION.dashboard }] });
    status.reply = { overview };
    await click(ALICE, "TD");
    await new Promise((r) => setTimeout(r, 0));
    expect(status.asked).toEqual([ALICE]);
    expect(api.opened).toHaveLength(1);
    expect(api.opened[0]?.triggerId).toBe("TD");
    expect(api.opened[0]?.view).toMatchObject({ type: "modal", title: { text: "Work overview" } });
    expect(textOf(api.opened[0]?.view.blocks)).toContain("*1* in progress");
    status.reply = { note: "The overview isn't ready yet. Try again in a minute." };
    await click("UBOB", "TD2");
    await new Promise((r) => setTimeout(r, 0));
    expect(api.opened).toHaveLength(1);
    expect(api.calls).toContain(`ephemeral ${DM} UBOB The overview isn't ready yet. Try again in a minute.`);
  });

  it("maps a Dive in click to its handler", async () => {
    const { transport, seen } = await setup();
    const click = (action_id: string, value: string) => transport.send("interactive", { type: "block_actions", trigger_id: "T9", response_url: "https://hooks.slack.test/menu1", user: { id: ALICE }, channel: { id: DM }, message: { ts: "1800000000.000500" }, actions: [{ action_id, value }] });
    await click("cc_dive", "s1");
    expect(seen.dives).toEqual([`dive ${ALICE} s1 ${DM} 1800000000.000500`]);
  });

  it("maps Details to its handler with the build and the click's trigger, and opens the criteria, the tasks, then the timeline newest first", async () => {
    const { transport, seen, api, messenger } = await setup();
    await transport.send("interactive", { type: "block_actions", trigger_id: "T9", user: { id: ALICE }, channel: { id: DM }, message: { ts: "1800000000.000500" }, actions: [{ action_id: "cc_activity", value: "work:w1" }] });
    expect(seen.dives).toEqual([`activity ${ALICE} work:w1 T9`]);
    await messenger.openActivity({ id: "T9" }, {
      name: "GH-1090 · Fix the login redirect",
      criteria: [{ text: "Login lands on /home", status: "passed" }, { text: "Logout lands on /", status: "pending" }],
      tasks: [{ title: "Add the redirect test", state: "done" }, { title: "Fix the redirect", state: "building" }],
      items: [
        { at: 1_800_000_000_000, text: "Understanding of the request recorded", link: null },
        { at: 1_800_000_600_000, text: "Pull request #1091 ready for your review", link: "https://github.com/o/r/pull/1091" },
      ],
    });
    const view = api.opened.at(-1)?.view;
    expect(api.opened.at(-1)?.triggerId).toBe("T9");
    expect(view.title.text).toBe("Details");
    expect(view.blocks[1].text.text).toBe("*Completion criteria*\n:white_check_mark: Login lands on /home _passed_\n:white_circle: Logout lands on / _pending_");
    expect(view.blocks[2].text.text).toBe("*Tasks*\n:white_check_mark: Add the redirect test _done_\n:hammer_and_wrench: Fix the redirect _building_");
    expect(view.blocks[3].text.text).toBe("*Activity*");
    expect(view.blocks[4].text.text).toContain("Pull request #1091 ready for your review\n<https://github.com/o/r/pull/1091|Open>");
    expect(view.blocks[5].text.text).toContain("Understanding of the request recorded");
    expect(view.blocks[4].text.text).toContain("<!date^1800000600^");
  });

  it("caps the timeline at Slack's 100 blocks, saying how many earlier ones it left out", () => {
    const items = Array.from({ length: 150 }, (_, i) => ({ at: 1_800_000_000_000 + i * 1000, text: `step ${i}`, link: null }));
    const view = renderActivity({ name: "GH-1", criteria: [], tasks: [], items }) as any;
    expect(view.blocks).toHaveLength(100);
    expect(view.blocks[1].text.text).toBe("*Completion criteria*\nNone yet.");
    expect(view.blocks[4].text.text).toContain("step 149");
    expect(view.blocks.at(-1).elements[0].text).toBe("and 55 earlier");
  });

  it("renders a direct message's Dive in button as the dive action, with the session as its value", () => {
    const [only] = renderMessage({ kind: "markdown", text: "Started", buttons: [{ action: "dive", label: "Dive in", value: "s1", dive: true }] });
    expect((only?.blocks as any[])[1].elements[0]).toMatchObject({ action_id: "cc_dive", value: "s1" });
  });

  it("deletes a message, taking one already gone as deleted, and lists a thread's messages with who posted them and their text, Slack's markup made plain", async () => {
    const { api, messenger } = await setup();
    await messenger.delete({ channel: DM, id: "1.1" });
    expect(api.calls).toContain(`delete ${DM} 1.1`);
    api.deleteError = "message_not_found";
    await messenger.delete({ channel: DM, id: "1.2" });
    api.repliesByRoot["1.1"] = [
      { ts: "1.1", botId: "B1", text: "Live" },
      { ts: "1.2", user: ALICE, text: "see <https://x.test/runbook|the runbook> &amp; GH-812" },
      { ts: "1.3", user: BOT, text: "reply" },
    ];
    expect(await messenger.replies({ channel: DM, root: "1.1" })).toEqual([
      { at: { channel: DM, id: "1.1" }, byBot: true, text: "Live" },
      { at: { channel: DM, id: "1.2" }, byBot: false, text: "see the runbook (https://x.test/runbook) & GH-812" },
      { at: { channel: DM, id: "1.3" }, byBot: true, text: "reply" },
    ]);
    // A thread whose root is gone has no messages left.
    api.repliesError = "thread_not_found";
    expect(await messenger.replies({ channel: DM, root: "1.1" })).toEqual([]);
  });
});

describe("a live conversation in a modal (GH-1111)", () => {
  const live = { channel: LIVE, root: "V1" };
  const blocksOf = (view: any): any[] => view.blocks;
  const shown = (api: FakeApi): string => JSON.stringify(api.viewUpdates.at(-1)?.view.blocks);
  const opened = async () => {
    const s = await setup();
    expect(await s.messenger.openLive({ id: "TR" }, { sessionId: "s1", name: "Fix the login redirect" }, false)).toEqual(live);
    return s;
  };

  it("opens a modal named after the session, with a box and Send, that says when it is closed", async () => {
    const { api } = await opened();
    const view = api.opened[0]!.view;
    expect(api.opened[0]!.triggerId).toBe("TR");
    expect(view).toMatchObject({ type: "modal", callback_id: "cc_live", notify_on_close: true, submit: { text: "Send" } });
    expect(JSON.stringify(blocksOf(view))).toContain("Fix the login redirect");
    expect(blocksOf(view).at(-1)).toMatchObject({ type: "input", element: { type: "plain_text_input", multiline: true } });
  });

  it("pushes the modal over the dialog the click came from", async () => {
    const { api, messenger } = await setup();
    expect(await messenger.openLive({ id: "TR" }, { sessionId: "s1", name: "n" }, true)).toEqual({ channel: LIVE, root: "V2" });
    expect(api.pushed).toHaveLength(1);
    expect(api.opened).toHaveLength(0);
  });

  it("shows posts, edits, the status line and deletes in the modal, and posts nothing in a channel", async () => {
    const { api, messenger } = await opened();
    const first = await messenger.post(live, { kind: "reply", text: "first reply" });
    const second = await messenger.post(live, { kind: "notice", text: "a notice" });
    await messenger.setStatus(live, { status: "working", since: 1_800_000_000_000 });
    expect(first.channel).toBe(LIVE);
    expect(first.id).not.toBe(second.id);
    expect(shown(api)).toContain("first reply");
    expect(shown(api)).toContain("a notice");
    expect(shown(api)).toContain("Working");
    await messenger.update(first, { kind: "reply", text: "edited reply" });
    await messenger.delete(second);
    expect(shown(api)).toContain("edited reply");
    expect(shown(api)).not.toContain("first reply");
    expect(shown(api)).not.toContain("a notice");
    expect(api.posted).toEqual([]);
    expect(api.updated).toEqual([]);
    const ids = api.viewUpdates.at(-1)!.view.blocks.map((b: any) => b.block_id).filter((id: unknown) => id !== undefined);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the last 20 messages within Slack's 100 blocks", async () => {
    const { api, messenger } = await opened();
    for (let i = 0; i < 25; i++) await messenger.post(live, { kind: "reply", text: `reply ${i}` });
    const view = api.viewUpdates.at(-1)!.view;
    expect(JSON.stringify(view.blocks)).not.toContain("reply 4\"");
    expect(JSON.stringify(view.blocks)).toContain("reply 5");
    expect(JSON.stringify(view.blocks)).toContain("reply 24");
    expect(view.blocks.length).toBeLessThanOrEqual(100);
  });

  it("keeps the modal open on Send, shows the owner's message with a fresh box, and passes it on after the acknowledgement", async () => {
    const { api, messenger, transport, seen } = await opened();
    const view = api.opened[0]!.view;
    const box = blocksOf(view).at(-1).block_id;
    const answer: any = await transport.send("interactive", {
      type: "view_submission",
      user: { id: ALICE },
      view: { id: "V1", callback_id: "cc_live", private_metadata: "s1", state: { values: { [box]: { [ACTION.liveText]: { value: "  hello session  " } } } } },
    });
    expect(answer.response_action).toBe("update");
    expect(JSON.stringify(answer.view.blocks)).toContain("hello session");
    expect(answer.view.blocks.at(-1).block_id).not.toBe(box);
    expect(seen.direct).toEqual([`${ALICE}: hello session @V1`]);
    await messenger.markReceived({ channel: LIVE, id: seen.liveAt[0]! });
    expect(shown(api)).toContain("white_check_mark");
    expect(api.calls.filter((c) => c.startsWith("react"))).toEqual([]);
  });

  it("refuses an empty Send", async () => {
    const { api, transport, seen } = await opened();
    const box = blocksOf(api.opened[0]!.view).at(-1).block_id;
    const answer: any = await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live", private_metadata: "s1", state: { values: { [box]: { [ACTION.liveText]: { value: "  " } } } } } });
    expect(answer).toMatchObject({ response_action: "errors" });
    expect(seen.direct).toEqual([]);
  });

  it("shows why a message didn't reach the session", async () => {
    const { api, messenger, transport, seen } = await opened();
    const box = blocksOf(api.opened[0]!.view).at(-1).block_id;
    await transport.send("interactive", { type: "view_submission", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live", private_metadata: "s1", state: { values: { [box]: { [ACTION.liveText]: { value: "hi" } } } } } });
    await messenger.markUndelivered({ channel: LIVE, id: seen.liveAt[0]! }, live, "the session's folder is gone");
    expect(shown(api)).toContain("Not delivered: the session's folder is gone");
    expect(api.posted).toEqual([]);
  });

  it("says when the owner closes the modal, and draws nothing in it afterwards", async () => {
    const { api, messenger, transport, seen } = await opened();
    await transport.send("interactive", { type: "view_closed", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live", private_metadata: "s1" } });
    expect(seen.liveClosed).toEqual(["s1 V1"]);
    const before = api.viewUpdates.length;
    await messenger.post(live, { kind: "reply", text: "after close" });
    expect(api.viewUpdates.length).toBe(before);
  });

  it("takes a redraw Slack refuses as the modal closed", async () => {
    const { api, messenger, seen } = await opened();
    api.viewGone = true;
    await messenger.post(live, { kind: "reply", text: "x" });
    expect(seen.liveClosed).toEqual(["s1 V1"]);
  });

  it("answers an approval clicked in the modal at its entry, and shows the answer there", async () => {
    const { api, messenger, transport, seen } = await opened();
    const at = await messenger.post(live, { kind: "permission", requestId: "R1", tool: "Bash", detail: "ls" });
    const actions = api.viewUpdates.at(-1)!.view.blocks.find((b: any) => b.type === "actions");
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live", private_metadata: "s1" }, actions: [{ action_id: ACTION.allow, value: "R1", block_id: actions.block_id }] });
    expect(seen.answers).toEqual([{ requestId: "R1", answer: { allow: true }, at: `${LIVE} ${at.id}` }]);
    await messenger.update(at, { kind: "permission", requestId: "R1", tool: "Bash", detail: "ls", answered: { allow: true, by: "web" } });
    expect(shown(api)).toContain("Allowed by the web app");
  });

  it("answers a question picked in the modal", async () => {
    const { api, messenger, transport, seen } = await opened();
    await messenger.post(live, { kind: "question", requestId: "R2", questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] });
    const view = api.viewUpdates.at(-1)!.view;
    const block = view.blocks.find((b: any) => String(b.block_id).endsWith("q0"));
    const button = block.elements[1];
    await transport.send("interactive", { type: "block_actions", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live", private_metadata: "s1", blocks: view.blocks }, actions: [{ action_id: button.action_id, value: button.value, block_id: block.block_id }] });
    expect(seen.answers.map((a) => a.answer)).toEqual([{ answers: { "Which?": "B" } }]);
  });

  it("opens Settings from the modal's status line on top of the modal", async () => {
    const { api, messenger, transport, seen } = await opened();
    await transport.send("interactive", { type: "block_actions", trigger_id: "T5", user: { id: ALICE }, view: { id: "V1", callback_id: "cc_live" }, actions: [{ action_id: ACTION.settings, value: "s1" }] });
    expect(seen.settingsInDialog).toEqual([true]);
    await messenger.openSettings({ id: "T5", inDialog: true }, { sessionId: "s1", current: { model: null, effort: null, permissionMode: null }, models: ["opus"] });
    expect(api.pushed.map((p) => p.triggerId)).toEqual(["T5"]);
    expect(api.opened).toHaveLength(1);
  });

  it("ends a live conversation with one line and no box", async () => {
    const { api, messenger } = await opened();
    await messenger.endLive(live);
    const view = api.viewUpdates.at(-1)!.view;
    expect(view.submit).toBeUndefined();
    expect(JSON.stringify(view.blocks)).toContain("This live conversation ended. Click Dive in to open it again.");
  });

  it("gives a Dive in click its trigger, and says when it came from a dialog", async () => {
    const { transport, seen } = await setup();
    await transport.send("interactive", { type: "block_actions", trigger_id: "T1", user: { id: ALICE }, channel: { id: `D${ALICE}` }, message: { ts: "5.0" }, actions: [{ action_id: ACTION.dive, value: "s1" }] });
    await transport.send("interactive", { type: "block_actions", trigger_id: "T2", user: { id: ALICE }, view: { id: "VA", callback_id: "cc_action", private_metadata: "{}" }, actions: [{ action_id: ACTION.dive, value: "s2" }] });
    expect(seen.diveTriggers).toEqual(["s1 T1 open", "s2 T2 push"]);
  });
});
