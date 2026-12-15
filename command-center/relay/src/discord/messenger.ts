/* The Discord messenger (docs/discord-chat/design.md). The owner's direct messages are a private channel in the server
   only the owner and the bot see; a Slack thread is a Discord thread on the message it hangs under; Dive in is a private
   thread; Settings, Details, an action and the dashboard are replies only the clicking person sees. */
import type {
  ActionView,
  ActivityView,
  Answerer,
  BlockerItem,
  CatchUpMessage,
  ChannelRef,
  ChatMessage,
  ConversationRef,
  DiveTarget,
  DmButton,
  IncomingMessage,
  MessageRef,
  Messenger,
  MessengerHandlers,
  Overview,
  PersonRef,
  Question,
  SessionSettings,
  SettingsView,
  StatusLine,
  TakeOverOutcome,
  TakeOverWhere,
  ThreadRef,
  Trigger,
  WorkCard,
} from "../messenger.js";
import { LIVE, MessengerError } from "../messenger.js";
import { escapeMarkdown } from "../chat/markdown.js";
import {
  answeredWords,
  CATCH_UP_FROM,
  catchUpHead,
  DEFAULT,
  ELSEWHERE_LABEL,
  elsewhereEmoji,
  EMOJI,
  type Emoji,
  LIVE_ENDED,
  MODE_LABELS,
  PASSING_ON,
  progressOf,
  settingsLine,
  settingsMenus,
  splitText,
  STATUS_MARK,
  STATUS_WORDS,
  statusWords,
  TAKE_OVER_OUTCOME,
  takeOverText,
  truncate,
  WORK_STATE,
} from "../chat/words.js";
import { type DiscordApi, DiscordApiError, type DiscordButton, type DiscordInteraction, type DiscordMessage, type DiscordPost, type DiscordRow, idAfter } from "./api.js";

/** Discord's limit on a message's text. */
export const MAX_TEXT = 2000;
/** Discord's limits on a message's rows, a row's buttons, a menu's options and a button's label. */
const MAX_ROWS = 5;
const MAX_BUTTONS = 5;
const MAX_OPTIONS = 25;
const MAX_LABEL = 80;
/** Discord's limit on a component's id. */
const MAX_ID = 100;

/** The command the owner types for the work overview. */
export const STATUS_COMMAND = "ob-status";

/** The first part of each component id; the rest, after `|`, is what it carries. */
export const ACTION = {
  dm: "cc_dm_",
  dive: "cc_dive",
  allow: "cc_allow",
  deny: "cc_deny",
  answer: "cc_answer",
  choose: "cc_choose",
  submit: "cc_submit",
  clarify: "cc_clarify",
  settings: "cc_settings",
  settingsModel: "cc_set_model",
  settingsEffort: "cc_set_effort",
  settingsMode: "cc_set_mode",
  settingsSave: "cc_set_save",
  takeoverConfirm: "cc_takeover_confirm",
  takeoverCancel: "cc_takeover_cancel",
  activity: "cc_activity",
  action: "cc_action",
  reply: "cc_reply",
  dashboard: "cc_dashboard",
  overviewPick: "cc_overview_pick",
} as const;

/** An emoji as Discord shows it. */
const emoji = (name: Emoji) => EMOJI[name];
/** A Discord time each reader sees in their own time zone, and one counted from their own clock. */
const when = (ms: number) => `<t:${Math.floor(ms / 1000)}:f>`;
const ago = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;
/** A component id from its action and what it carries. */
const cid = (...parts: string[]) => parts.join("|").slice(0, MAX_ID);
const button = (label: string, id: string, style: DiscordButton["style"] = "secondary"): DiscordButton => ({ label: truncate(label, MAX_LABEL), id, style });
const diveButton = (dive: DiveTarget) => button("Dive in", cid(ACTION.dive, dive.sessionId));
/** Rows of up to five buttons, as many as a message takes. */
const buttonRows = (buttons: DiscordButton[], room = MAX_ROWS): DiscordRow[] => {
  const rows: DiscordRow[] = [];
  for (let i = 0; i < buttons.length && rows.length < room; i += MAX_BUTTONS) rows.push({ buttons: buttons.slice(i, i + MAX_BUTTONS) });
  return rows;
};
const style = (b: DmButton): DiscordButton["style"] => (b.style === "primary" ? "primary" : b.style === "danger" ? "danger" : "secondary");
const dmButton = (b: DmButton) => button(b.label, b.dive === true ? cid(ACTION.dive, b.value) : cid(`${ACTION.dm}${b.action}`, b.value), style(b));
/** A line in Discord's small grey text. */
const small = (text: string) => `-# ${text}`;
const quote = (text: string) => text.split("\n").map((line) => `> ${line}`).join("\n");
const answerer = (by: Answerer) => (by === "web" ? "the web app" : `<@${by.id}>`);

/** A status line's text; the launcher writes the disconnected one after the service exits. */
export const statusText = (s: StatusLine) => `${emoji(STATUS_WORDS[s.status].emoji)} ${statusWords(s, when)}`;

/** A status line and, for a session the chat can change, its Settings button. */
function statusPost(status: StatusLine): DiscordPost {
  const s = status.settings;
  if (s === undefined || s === null) return { content: statusText(status) };
  const content = `${statusText(status)}\n${small(escapeMarkdown(settingsLine(s)))}`;
  return s.editable ? { content, rows: [{ buttons: [button("Settings", cid(ACTION.settings, s.sessionId))] }] } : { content };
}

/** A work's name as a link to its ticket when it has one, then its title. */
const workName = (w: { name: string; title: string | null; link: string | null }): string => {
  const name = escapeMarkdown(truncate(w.name, 150));
  const linked = w.link === null ? `**${name}**` : `[${name}](${w.link})`;
  return w.title === null ? linked : `${linked} · ${escapeMarkdown(truncate(w.title, 150))}`;
};
const answeredLine = (a: NonNullable<BlockerItem["answered"]>) => {
  const { words, after } = answeredWords(a);
  return `*Answered: “${escapeMarkdown(words)}”. ${after}*`;
};

/** The most actions a status message lists, each with its Open button. */
const MAX_CARD_ACTIONS = 10;

/** A build's status message; `at` is the status message the buttons act on, for a copy of it on the dashboard. */
export function workCardPost(card: WorkCard, at?: MessageRef): DiscordPost {
  const { word, emoji: mark } = WORK_STATE[card.state];
  const { percent, bar } = progressOf(card.progress);
  const lines = [`${emoji(mark)} **${word}**   ${workName(card)}`];
  if (card.actions.some((a) => a.item.answered === undefined)) lines.push("**Waiting on you**");
  const shown = card.actions.slice(0, MAX_CARD_ACTIONS);
  shown.forEach((a, i) => {
    lines.push(`${i + 1}. ${truncate(a.title, 300)}`);
    if (a.item.answered !== undefined) lines.push(`   ${answeredLine(a.item.answered)}`);
  });
  if (card.actions.length > shown.length) lines.push(small(`and ${card.actions.length - shown.length} more`));
  lines.push(`${bar}  **${percent}%**  ${escapeMarkdown(card.stage)}`);
  if (card.pullRequests.length > 0) lines.push("**Pull requests**", ...card.pullRequests.map((p) => `[${escapeMarkdown(p.label)}](${p.url}) ${escapeMarkdown(p.state)}`));
  if (card.latest !== null) lines.push(small(`Latest: ${escapeMarkdown(truncate(card.latest.text, 500))} · ${when(card.latest.at)}`));
  const target = at === undefined ? [] : [at.channel, at.id];
  const opens = shown.map((_, i) => button(`Open ${i + 1}`, cid(ACTION.action, String(i), ...target), "primary"));
  const details = button("Details", cid(ACTION.activity, card.workKey));
  return {
    content: truncate(lines.join("\n"), MAX_TEXT),
    rows: [...buttonRows(opens, MAX_ROWS - 1), { buttons: card.dive === null ? [details] : [diveButton(card.dive), details] }],
  };
}

/** One action's view: what to do and why, then how to do it here: the question's options, Dive in, or Reply to the session. */
export function actionPost(view: ActionView, reply: string): DiscordPost {
  const { kind, item } = view.action;
  const lines = [small(escapeMarkdown(truncate(view.name, 300))), item.actions];
  if (item.why !== null) lines.push(small(item.why));
  if (item.question !== null) lines.push(item.question.text);
  if (item.answered !== undefined) lines.push(answeredLine(item.answered));
  const rows: DiscordRow[] = [];
  if (item.question !== null && item.answered === undefined) rows.push(...buttonRows(item.question.options.map(dmButton), MAX_ROWS - 1));
  const last: DiscordButton[] = [];
  if (kind === "request" && view.dive !== null) last.push(diveButton(view.dive));
  if (kind === "need" && item.answered === undefined) last.push(button("Reply", reply, "primary"));
  if (last.length > 0) rows.push({ buttons: last });
  return { content: truncate(lines.join("\n"), MAX_TEXT), rows };
}

/** A build's Details: its criteria and tasks with their status, then its activity, newest first, within one message. */
export function activityPosts(view: ActivityView): DiscordPost[] {
  const list = (title: string, rows: { text: string; status: string }[]) =>
    [`**${title}**`, ...(rows.length === 0 ? ["None yet."] : rows.map((r) => `${STATUS_MARK[r.status] === undefined ? "" : emoji(STATUS_MARK[r.status]!)} ${escapeMarkdown(r.text)} *${r.status.replaceAll("_", " ")}*`))].join("\n");
  const items = [...view.items].sort((a, b) => b.at - a.at).map((i) => `${when(i.at)} ${escapeMarkdown(i.text)}${i.link === null ? "" : ` [Open](${i.link})`}`);
  const text = [small(escapeMarkdown(view.name)), list("Completion criteria", view.criteria), list("Tasks", view.tasks.map((t) => ({ text: t.title, status: t.state }))), `**Activity**\n${items.length === 0 ? "Nothing yet." : items.join("\n")}`].join("\n\n");
  return splitText(text, MAX_TEXT).map((content) => ({ content }));
}

/** The Settings view: three menus and Save, for the session `view.sessionId`. */
export function settingsPost(view: SettingsView): DiscordPost {
  const menus = settingsMenus(view);
  const menu = (id: string, placeholder: string, m: { values: string[]; current: string }, label: (v: string) => string = (v) => v): DiscordRow => ({
    select: { id: cid(id, view.sessionId), placeholder, options: m.values.slice(0, MAX_OPTIONS).map((v) => ({ label: v === DEFAULT ? "Default" : label(v), value: v, picked: v === m.current })) },
  });
  return {
    content: "**Session settings**",
    rows: [
      menu(ACTION.settingsModel, "Model", menus.model),
      menu(ACTION.settingsEffort, "Effort", menus.effort),
      menu(ACTION.settingsMode, "Permission mode", menus.mode, (v) => MODE_LABELS[v] ?? v),
      { buttons: [button("Save", cid(ACTION.settingsSave, view.sessionId), "primary")] },
    ],
  };
}

/** The dashboard: the time and counts, then each project's builds, with a menu that opens a build's status message. */
export function overviewPost(o: Overview, link: (at: MessageRef) => string): DiscordPost {
  const mark = (s: keyof typeof WORK_STATE) => emoji(WORK_STATE[s].emoji);
  const lines = [
    small(when(o.at)),
    `${mark("waiting_on_you")} **${o.counts.needsYou}** need you     ${mark("in_progress")} **${o.counts.inProgress}** in progress     ${mark("delivered")} **${o.counts.delivered}** delivered in the last 24 hours`,
  ];
  const picks: { label: string; value: string }[] = [];
  let left = o.more;
  for (const [g, group] of o.groups.entries()) {
    const head = `\n**${escapeMarkdown(group.project)}**`;
    for (const [b, { row }] of group.builds.entries()) {
      const thread = row.thread === null ? "" : ` · [Open thread](${link(row.thread)})`;
      const line = `${mark(row.state)} ${workName(row)}\n${small(`${escapeMarkdown(row.progress)} · moved ${ago(row.movedAt)}`)}${thread}`;
      const next = [...lines, ...(b === 0 ? [head] : []), line];
      if (next.join("\n").length > MAX_TEXT - 40) {
        left++;
        continue;
      }
      lines.splice(0, lines.length, ...next);
      if (row.thread !== null && picks.length < MAX_OPTIONS) picks.push({ label: truncate(`${row.name}${row.title === null ? "" : ` · ${row.title}`}`, 100), value: `${g}.${b}` });
    }
  }
  if (left > 0) lines.push(small(`and ${left} more`));
  return {
    content: lines.join("\n"),
    rows: picks.length === 0 ? [] : [{ select: { id: ACTION.overviewPick, placeholder: "Open a build's status", options: picks } }],
  };
}

/** A catch-up as one message: the count of older messages left out, then each message in order, typed ones quoted. */
function catchUpPost(omitted: number, messages: readonly CatchUpMessage[]): DiscordPost {
  const parts = messages.map((m) => (m.kind === "reply" ? m.text : `**${CATCH_UP_FROM[m.from]}:**\n${quote(m.text)}`));
  let kept = parts;
  const text = (k: string[]) => [small(catchUpHead(omitted + parts.length - k.length)), ...k].join("\n\n");
  while (kept.length > 1 && text(kept).length > MAX_TEXT) kept = kept.slice(1);
  return { content: truncate(text(kept), MAX_TEXT) };
}

function questionPost(message: Extract<ChatMessage, { kind: "question" }>): DiscordPost {
  const lines: string[] = [];
  const rows: DiscordRow[] = [];
  message.questions.forEach((q, index) => {
    lines.push(`${emoji("question")} **${escapeMarkdown(q.header)}** · ${escapeMarkdown(q.question)}`);
    if (message.answered?.clarify === true) return;
    if (message.answered) {
      lines.push(`${emoji("white_check_mark")} ${escapeMarkdown(message.answered.answers[q.question] ?? "no answer")} (${answerer(message.answered.by)})`);
      return;
    }
    if (q.multiSelect)
      rows.push({
        select: { id: cid(ACTION.choose, message.requestId, String(index)), placeholder: "Pick any", min: 0, max: Math.min(q.options.length, MAX_OPTIONS), options: q.options.slice(0, MAX_OPTIONS).map((o, i) => ({ label: truncate(o.label, 100), value: String(i), ...(o.description === "" ? {} : { description: truncate(o.description, 100) }) })) },
      });
    else rows.push(...buttonRows(q.options.map((o, i) => button(o.label, cid(ACTION.answer, message.requestId, String(index), String(i)))), 1));
  });
  if (message.answered?.clarify === true) lines.push(`${emoji("speech_balloon")} Chat about this (${answerer(message.answered.by)})`);
  else if (!message.answered) {
    // Claude Code's terminal offers Chat about this under every question too (GH-415).
    const chat = button("Chat about this", cid(ACTION.clarify, message.requestId));
    const submit = button("Submit", cid(ACTION.submit, message.requestId), "primary");
    rows.push({ buttons: message.questions.some((q) => q.multiSelect) ? [submit, chat] : [chat] });
  }
  return { content: truncate(lines.join("\n"), MAX_TEXT), rows: rows.slice(-MAX_ROWS) };
}

/** A chat message as Discord posts; a long reply is several. */
export function renderMessage(message: ChatMessage): DiscordPost[] {
  switch (message.kind) {
    case "reply":
      return splitText(message.text, MAX_TEXT).map((content) => ({ content }));
    case "markdown": {
      const mention = message.mention === undefined ? "" : `<@${message.mention.id}> `;
      const parts: DiscordPost[] = splitText(`${mention}${message.text}`, MAX_TEXT).map((content) => ({ content, ...(message.mention === undefined ? {} : { mention: message.mention.id }) }));
      const buttons = message.buttons ?? [];
      if (buttons.length > 0) parts[parts.length - 1]!.rows = buttonRows(buttons.map(dmButton));
      return parts;
    }
    case "notice":
      return [{ content: small(escapeMarkdown(message.text)) }];
    case "elsewhere": {
      // A quote under a bold label, so typed text never reads as one of the agent's replies.
      const head = `${emoji(elsewhereEmoji(message.from))} **${ELSEWHERE_LABEL[message.from]}**\n`;
      return splitText(quote(message.text), MAX_TEXT - head.length).map((chunk) => ({ content: `${head}${chunk.startsWith(">") ? chunk : quote(chunk)}` }));
    }
    case "catchUp":
      return [catchUpPost(message.omitted, message.messages)];
    case "permission": {
      if (message.closed !== undefined) return [{ content: `${emoji("no_entry_sign")} ${escapeMarkdown(message.closed.reason)}` }];
      const ask = `${emoji("raised_hand")} **${escapeMarkdown(message.tool)}** needs approval\n${truncate(escapeMarkdown(message.detail), MAX_TEXT - 200)}`;
      if (message.answered) return [{ content: `${ask}\n${message.answered.allow ? `${emoji("white_check_mark")} Allowed` : `${emoji("no_entry")} Denied`} by ${answerer(message.answered.by)}` }];
      return [{ content: ask, rows: [{ buttons: [button("Allow", cid(ACTION.allow, message.requestId), "success"), button("Deny", cid(ACTION.deny, message.requestId), "danger")] }] }];
    }
    case "question":
      if (message.closed !== undefined) return [{ content: `${emoji("no_entry_sign")} ${escapeMarkdown(message.closed.reason)}` }];
      return [questionPost(message)];
    case "workCard":
      return [workCardPost(message.card)];
    case "blockers": {
      const several = message.blockers.length > 1;
      const lines = [`<@${message.mention}> **${escapeMarkdown(message.name)}** stopped and needs you:`];
      const rows: DiscordRow[] = [];
      message.blockers.forEach((b, i) => {
        lines.push(several ? `**Blocker ${i + 1}**\n${b.actions}` : b.actions);
        if (b.why !== null) lines.push(small(b.why));
        if (b.question !== null) lines.push(b.question.text);
        if (message.closed === undefined && b.answered !== undefined) lines.push(answeredLine(b.answered));
        else if (message.closed === undefined && b.question !== null && b.question.options.length > 0 && rows.length < MAX_ROWS) rows.push(...buttonRows(b.question.options.map(dmButton), 1));
      });
      if (message.closed !== undefined) lines.push(`*${escapeMarkdown(message.closed)}*`);
      return [{ content: truncate(lines.join("\n\n"), MAX_TEXT), rows, mention: message.mention }];
    }
    case "dashboard":
      return [{ content: small("The status of every build on this machine"), rows: [{ buttons: [button("Open status dashboard", ACTION.dashboard)] }] }];
  }
}

/** Who the owner is, where the owner's channel is, and where the messenger logs what it skips. */
export interface DiscordMessengerOptions {
  /** The owner's Discord user id: the one person whose messages reach the supervisor. */
  owner: string;
  /** The owner's private channel, made at start when missing. */
  channelName: string;
  log?: (msg: string) => void;
}

/** How long Discord lets the bot edit a reply only one person sees. */
const REPLY_LIFE_MS = 14 * 60_000;
/** How long a click that waits for the command center to show something may wait before its reply is taken down. */
const OPEN_WAIT_MS = 15_000;

/** The Discord messenger. It never logs a token, nor message text. */
export class DiscordMessenger implements Messenger {
  private botUserId = "";
  private handlers: MessengerHandlers | undefined;
  private channel: Promise<string> | undefined;
  private ownerChannel = "";
  /** Interactions the command center may still answer, by id: the clicks a view opens for, and the person's latest. */
  private readonly triggers = new Map<string, DiscordInteraction>();
  private readonly latestOf = new Map<string, DiscordInteraction>();
  /** The live conversations open, as private threads, by thread id to session id. */
  private readonly lives = new Map<string, string>();
  /** Each open dashboard, by the interaction that shows it. */
  private readonly overviews = new Map<string, { interaction: DiscordInteraction; overview: Overview; at: number }>();
  /** The questions of each question message posted, and the answers picked so far. */
  private readonly questions = new Map<string, Question[]>();
  private readonly picked = new Map<string, Record<string, string>>();
  /** Settings views open, by `<person> <session>`: what each menu shows now. */
  private readonly settings = new Map<string, SessionSettings>();
  /** The build status message each open action view acts on, by the click that opened it. */
  private readonly actionViews = new Map<string, MessageRef>();
  /** The action views a Reply button opens a pop-up for, by number. */
  private readonly replyViews = new Map<string, { at: MessageRef; workKey: string; openedAt?: string }>();
  private nextReply = 0;
  /** Clicked messages whose answer the supervisor is passing on, so a second click is dropped. */
  private readonly pending = new Set<string>();

  constructor(
    private readonly api: DiscordApi,
    private readonly options: DiscordMessengerOptions,
  ) {}

  async start(handlers: MessengerHandlers): Promise<{ botUserId: string; botHandle?: string }> {
    this.handlers = handlers;
    const me = await this.api.login({
      connected: () => handlers.onConnected(),
      disconnected: () => handlers.onDisconnected(),
      message: (m) => void this.onMessage(m).catch((e) => this.log("couldn't take a message", e)),
      interaction: (i) => void this.onInteraction(i).catch((e) => this.log("couldn't answer a click", e)),
      threadClosed: (id) => this.closeLive(id),
    });
    this.botUserId = me.botId;
    await this.ownerDm();
    await this.api.registerCommand(STATUS_COMMAND, "The status of every build on this machine");
    return { botUserId: me.botId, botHandle: me.botName };
  }

  async stop(): Promise<void> {
    await this.api.destroy();
  }

  ownerDm(): Promise<ChannelRef> {
    this.channel ??= this.api.ownerChannel(this.options.channelName, this.options.owner).then(
      (id) => (this.ownerChannel = id),
      (error: unknown) => {
        // A failed find or make is tried again on the next call.
        this.channel = undefined;
        throw error;
      },
    );
    return this.channel.then((id) => ({ id }));
  }

  /** A Discord command center never had session channels, so the clean-up of them has nothing to archive. */
  async archiveChannel(_channel: ChannelRef): Promise<void> {}

  async unpin(at: MessageRef): Promise<void> {
    const { channel, id } = this.place(at);
    await this.api.unpin(channel, id).catch(ignoreGone);
  }

  async linkTo(at: ThreadRef | MessageRef): Promise<string> {
    if ("root" in at) return `https://discord.com/channels/${this.api.guildId}/${at.root}`;
    const { channel, id } = this.place(at);
    return `https://discord.com/channels/${this.api.guildId}/${channel}/${id}`;
  }

  /** The Discord channel or thread a conversation posts in; a thread is started on its root when it has none. */
  private async conversation(to: ConversationRef): Promise<string> {
    if (to.channel === LIVE) return to.root ?? "";
    if (to.root === undefined) return to.channel;
    await this.api.thread(to.channel, to.root);
    return to.root;
  }

  /** A message's id as the core holds it: a thread's messages carry their thread, which is the root's id. */
  private ref(to: ConversationRef, id: string): MessageRef {
    const inThread = to.channel === LIVE || to.root !== undefined;
    return { channel: to.channel, id: inThread ? `${to.root}/${id}` : id };
  }

  /** Where a message is in Discord. */
  private place(at: MessageRef): { channel: string; id: string } {
    const [thread, id] = at.id.includes("/") ? at.id.split("/") : [at.channel, at.id];
    return { channel: thread ?? at.channel, id: id ?? at.id };
  }

  async post(to: ConversationRef, message: ChatMessage): Promise<MessageRef> {
    const channel = await this.conversation(to);
    let id = "";
    for (const part of renderMessage(message)) id = await this.api.send(channel, part).catch(gone);
    if (message.kind === "question") this.questions.set(message.requestId, message.questions);
    return this.ref(to, id);
  }

  async update(at: MessageRef, message: ChatMessage): Promise<void> {
    const { channel, id } = this.place(at);
    const [first] = renderMessage(message);
    if (first !== undefined) await this.api.edit(channel, id, first).catch(gone);
    if (message.kind === "workCard") await this.redrawOverviews(at, message.card);
  }

  async delete(at: MessageRef): Promise<void> {
    const { channel, id } = this.place(at);
    await this.api.remove(channel, id).catch(ignoreGone);
  }

  async setStatus(to: ConversationRef, status: StatusLine, at?: MessageRef, move = false): Promise<MessageRef> {
    const post = statusPost(status);
    if (at !== undefined && !move) {
      const { channel, id } = this.place(at);
      await this.api.edit(channel, id, post).catch(gone);
      return at;
    }
    if (at !== undefined) await this.delete(at).catch(() => {});
    return this.ref(to, await this.api.send(await this.conversation(to), post).catch(gone));
  }

  async replies(thread: ThreadRef): Promise<{ at: MessageRef; byBot: boolean; text: string }[]> {
    const channel = thread.channel === LIVE ? thread.root : thread.channel;
    let messages: DiscordMessage[];
    try {
      const root = thread.channel === LIVE ? [] : [await this.api.message(channel, thread.root)];
      messages = [...root, ...(await this.api.messages(thread.root, "0"))];
    } catch (error) {
      // A thread whose root is gone has nothing left to read.
      if (error instanceof DiscordApiError && error.kind === "gone") return [];
      throw error;
    }
    return messages.map((m) => ({ at: m.id === thread.root ? { channel: thread.channel, id: m.id } : this.ref(thread, m.id), byBot: m.authorId === this.botUserId, text: this.plain(m.content) }));
  }

  async markUndelivered(at: MessageRef, to: ConversationRef, reason: string): Promise<void> {
    const { channel, id } = this.place(at);
    await this.api.react(channel, id, emoji("x"));
    await this.api.send(await this.conversation(to), { content: `${emoji("x")} Not delivered: ${escapeMarkdown(reason)}` });
  }

  async markReceived(at: MessageRef): Promise<void> {
    const { channel, id } = this.place(at);
    await this.api.react(channel, id, emoji("white_check_mark"));
  }

  async askTakeOver(to: ConversationRef, q: { sessionId: string; where: TakeOverWhere }): Promise<MessageRef> {
    const post: DiscordPost = {
      content: takeOverText(q.where),
      rows: [{ buttons: [button("Stop it and send", cid(ACTION.takeoverConfirm, q.sessionId), "danger"), button("Cancel", cid(ACTION.takeoverCancel, q.sessionId))] }],
    };
    return this.ref(to, await this.api.send(await this.conversation(to), post));
  }

  async updateTakeOver(at: MessageRef, outcome: TakeOverOutcome): Promise<void> {
    const { channel, id } = this.place(at);
    await this.api.edit(channel, id, { content: TAKE_OVER_OUTCOME[outcome], rows: [] }).catch(ignoreGone);
  }

  /** A note only `person` sees: the answer to their latest click when it still waits, else a post in `where`. */
  async tellOnly(person: PersonRef, where: ChannelRef, text: string): Promise<void> {
    const latest = this.latestOf.get(person.id);
    if (latest !== undefined) return this.show(latest, { content: text });
    await this.api.send(where.id, { content: text });
  }

  async openSettings(trigger: Trigger, view: SettingsView): Promise<void> {
    const i = this.trigger(trigger);
    this.settings.set(`${i.user} ${view.sessionId}`, { ...view.current, permissionMode: view.current.permissionMode ?? DEFAULT });
    await this.show(i, settingsPost(view));
  }

  async openActivity(trigger: Trigger, view: ActivityView): Promise<void> {
    const [first] = activityPosts(view);
    await this.show(this.trigger(trigger), first ?? { content: "Nothing yet." });
  }

  async openAction(trigger: Trigger, view: ActionView): Promise<void> {
    const n = String(this.nextReply++);
    this.actionViews.set(trigger.id, view.at);
    this.replyViews.set(n, { at: view.at, workKey: view.workKey, ...(view.action.openedAt === undefined ? {} : { openedAt: view.action.openedAt }) });
    await this.show(this.trigger(trigger), actionPost(view, cid(ACTION.reply, n)));
  }

  /** Dive in: a private thread in the owner's channel, with the owner in it; the click gets a link to it. */
  async openLive(trigger: Trigger, live: { sessionId: string; name: string }, _push: boolean): Promise<ThreadRef> {
    const channel = (await this.ownerDm()).id;
    const id = await this.api.privateThread(channel, truncate(live.name, 100), this.options.owner);
    this.lives.set(id, live.sessionId);
    const i = this.triggers.get(trigger.id);
    if (i !== undefined) await this.show(i, { content: `Live conversation: <#${id}>` });
    return { channel: LIVE, root: id };
  }

  async endLive(thread: ThreadRef): Promise<void> {
    this.lives.delete(thread.root);
    await this.api.deleteChannel(thread.root).catch(ignoreGone);
  }

  private closeLive(id: string): void {
    const sessionId = this.lives.get(id);
    if (sessionId === undefined) return;
    this.lives.delete(id);
    this.handlers?.onLiveClosed?.({ sessionId, thread: { channel: LIVE, root: id } });
  }

  async postDm(text: string, thread?: string, buttons?: DmButton[], mention?: PersonRef): Promise<MessageRef> {
    const channel = (await this.ownerDm()).id;
    const message: ChatMessage = { kind: "markdown", text, ...(buttons === undefined ? {} : { buttons }), ...(mention === undefined ? {} : { mention }) };
    return this.post(thread === undefined ? { channel } : { channel, root: thread }, message);
  }

  async setThreadStatus(thread: ThreadRef, status: string): Promise<void> {
    // Discord shows a bot at work as typing, for a few seconds; it has no line of words.
    if (status !== "") await this.api.typing(thread.root).catch(ignoreGone);
  }

  async dmHistory(since: number, roots: string[]): Promise<IncomingMessage[]> {
    const channel = (await this.ownerDm()).id;
    const after = idAfter(since);
    const top = await this.api.messages(channel, after);
    const found: IncomingMessage[] = top.filter((m) => this.byOwner(m)).map((m) => this.incoming({ channel }, m));
    const threads = new Set([...roots, ...top.filter((m) => m.hasThread).map((m) => m.id)]);
    for (const root of threads) {
      let replies: DiscordMessage[];
      try {
        replies = await this.api.messages(root, after);
      } catch (error) {
        // A root with no thread, or one that was deleted, has no replies to read.
        if (error instanceof DiscordApiError && error.kind !== "other") continue;
        throw error;
      }
      found.push(...replies.filter((m) => this.byOwner(m)).map((m) => this.incoming({ channel, root }, m)));
    }
    return found.sort((a, b) => a.sentAt - b.sentAt);
  }

  private byOwner(m: DiscordMessage): boolean {
    return !m.notPerson && m.authorId === this.options.owner;
  }

  private incoming(thread: ConversationRef, m: DiscordMessage): IncomingMessage {
    return { thread, at: this.ref(thread, m.id), person: { id: m.authorId }, text: this.plain(m.content), sentAt: m.sentAt };
  }

  /** What a person wrote, with the bot's own mention taken out. */
  private plain(text: string): string {
    return text.replaceAll(`<@${this.botUserId}>`, "").trim();
  }

  private async onMessage(m: DiscordMessage & { direct: boolean; parentId?: string; privateThread?: boolean }): Promise<void> {
    if (m.notPerson || m.authorId === this.botUserId) return;
    const channel = (await this.ownerDm()).id;
    if (m.direct) {
      // Discord's direct messages have no threads, so the owner's conversation is the private channel.
      await this.api.send(m.channelId, { content: `I talk with you in <#${channel}>, where your builds and their threads are.` });
      return;
    }
    if (m.authorId !== this.options.owner) return;
    if (this.lives.has(m.channelId)) {
      this.handlers?.onDirectMessage(this.incoming({ channel: LIVE, root: m.channelId }, m));
      return;
    }
    if (m.privateThread === true) {
      // A live conversation from before a restart: the session's live view ended with it, as Slack's does.
      await this.api.send(m.channelId, { content: LIVE_ENDED });
      return;
    }
    if (m.channelId === channel) this.handlers?.onDirectMessage(this.incoming({ channel }, m));
    else if (m.parentId === channel) this.handlers?.onDirectMessage(this.incoming({ channel, root: m.channelId }, m));
  }

  /** The interaction a click carried, for the view the command center opens for it. */
  private trigger(trigger: Trigger): DiscordInteraction {
    const i = this.triggers.get(trigger.id);
    if (i === undefined) throw new Error("the click this view answers is no longer open");
    return i;
  }

  /** Shows a post only the clicking person sees, as the interaction's answer, or as an edit of it once answered. */
  private async show(i: DiscordInteraction, post: DiscordPost): Promise<void> {
    this.triggers.delete(i.id);
    if (this.latestOf.get(i.user) === i) this.latestOf.delete(i.user);
    await (i.answered ? i.editReply(post) : i.reply(post));
  }

  /** Waits for the command center to show something for a click, which Discord needs answered within 3 seconds. */
  private async awaitView(i: DiscordInteraction, open: () => void): Promise<void> {
    this.triggers.set(i.id, i);
    this.latestOf.set(i.user, i);
    await i.deferReply();
    open();
    setTimeout(() => {
      if (!this.triggers.has(i.id)) return;
      this.triggers.delete(i.id);
      if (this.latestOf.get(i.user) === i) this.latestOf.delete(i.user);
      void i.deleteReply().catch(() => {});
    }, OPEN_WAIT_MS).unref();
  }

  private async onInteraction(i: DiscordInteraction): Promise<void> {
    const handlers = this.handlers;
    if (handlers === undefined) return;
    const person = { id: i.user };
    const [action = "", ...args] = i.customId.split("|");
    const at = (): MessageRef => (i.message === undefined ? { channel: i.channelId, id: "" } : this.atOf(i.message));
    if (i.kind === "command" && action === STATUS_COMMAND) return this.status(i);
    if (i.kind === "modal" && action === ACTION.reply) {
      const view = this.replyViews.get(args[0] ?? "");
      const text = (i.fields["text"] ?? "").trim();
      await i.deferUpdate();
      if (view !== undefined && text !== "") handlers.onActionReplied?.({ person, ...view, text });
      return;
    }
    if (action.startsWith(ACTION.dm)) return this.dmClicked(i, action.slice(ACTION.dm.length), args.join("|"));
    switch (action) {
      case ACTION.dive:
        return this.awaitView(i, () => handlers.onDiveClicked?.({ person, sessionId: args[0] ?? "", at: at(), trigger: { id: i.id }, push: false }));
      case ACTION.activity:
        return this.awaitView(i, () => handlers.onActivityClicked?.({ person, workKey: args[0] ?? "", trigger: { id: i.id } }));
      case ACTION.action: {
        const target = args.length >= 3 ? { channel: args[1] ?? "", id: args[2] ?? "" } : at();
        return this.awaitView(i, () => handlers.onActionClicked?.({ person, at: target, index: Number(args[0]), trigger: { id: i.id } }));
      }
      case ACTION.settings:
        return this.awaitView(i, () => handlers.onSettingsClicked({ person, channel: { id: i.channelId }, sessionId: args[0] ?? "", trigger: { id: i.id } }));
      case ACTION.reply:
        return i.showModal({ id: cid(ACTION.reply, args[0] ?? ""), title: "Tell the session", field: { id: "text", label: "Your words" } });
      case ACTION.dashboard:
        return this.status(i);
      case ACTION.overviewPick:
        return this.overviewPicked(i);
      case ACTION.settingsModel:
      case ACTION.settingsEffort:
      case ACTION.settingsMode: {
        const key = `${i.user} ${args[0] ?? ""}`;
        const now = this.settings.get(key) ?? { model: null, effort: null, permissionMode: DEFAULT };
        const value = i.values[0] ?? DEFAULT;
        const picked = action === ACTION.settingsMode ? value : value === DEFAULT ? null : value;
        this.settings.set(key, { ...now, [action === ACTION.settingsModel ? "model" : action === ACTION.settingsEffort ? "effort" : "permissionMode"]: picked });
        return i.deferUpdate();
      }
      case ACTION.settingsSave: {
        const key = `${i.user} ${args[0] ?? ""}`;
        const settings = this.settings.get(key);
        this.settings.delete(key);
        await i.update({ content: "Saved.", rows: [] });
        if (settings !== undefined) handlers.onSettingsSaved({ person, sessionId: args[0] ?? "", settings });
        return;
      }
      case ACTION.allow:
      case ACTION.deny:
        await i.deferUpdate();
        return handlers.onRequestAnswer({ person, requestId: args[0] ?? "", at: at(), answer: { allow: action === ACTION.allow } });
      case ACTION.answer:
        await i.deferUpdate();
        return this.answer(person, at(), args[0] ?? "", Number(args[1]), (q) => q.options[Number(args[2])]?.label);
      case ACTION.choose:
        await i.deferUpdate();
        return this.answer(person, at(), args[0] ?? "", Number(args[1]), (q) => i.values.map((v) => q.options[Number(v)]?.label ?? "").join(", "), false);
      case ACTION.submit:
        await i.deferUpdate();
        return this.submit(person, at(), args[0] ?? "");
      case ACTION.clarify:
        await i.deferUpdate();
        this.picked.delete(args[0] ?? "");
        return handlers.onRequestAnswer({ person, requestId: args[0] ?? "", at: at(), answer: { clarify: true } });
      case ACTION.takeoverConfirm:
      case ACTION.takeoverCancel:
        await i.deferUpdate();
        return handlers.onTakeOverAnswered({ person, sessionId: args[0] ?? "", at: at(), confirm: action === ACTION.takeoverConfirm });
    }
  }

  /**
   * The message a click came from, as the core holds it: in a thread, with its thread. A click in an action view acts
   * on the build's status message the view came from, as Slack's dialog does.
   */
  private atOf(message: { id: string; channelId: string; from?: string }): MessageRef {
    const view = message.from === undefined ? undefined : this.actionViews.get(message.from);
    if (view !== undefined) return view;
    if (this.lives.has(message.channelId)) return { channel: LIVE, id: `${message.channelId}/${message.id}` };
    if (message.channelId === this.ownerChannel) return { channel: message.channelId, id: message.id };
    // A thread of the owner's channel: its id is its root's.
    return { channel: this.ownerChannel, id: `${message.channelId}/${message.id}` };
  }

  /** A question's pick: answers the request once every question is picked, as Slack's buttons do. */
  private answer(person: PersonRef, at: MessageRef, requestId: string, index: number, label: (q: Question) => string | undefined, complete = true): void {
    const questions = this.questions.get(requestId);
    const question = questions?.[index];
    const picked = question === undefined ? undefined : label(question);
    if (questions === undefined || question === undefined || picked === undefined) {
      this.options.log?.("a question's pick came for a question this run didn't post; it is answered in the web app");
      return;
    }
    const answers = { ...(this.picked.get(requestId) ?? {}), [question.question]: picked };
    this.picked.set(requestId, answers);
    if (complete && !questions.some((q) => q.multiSelect) && questions.every((q) => answers[q.question] !== undefined)) {
      this.picked.delete(requestId);
      this.handlers?.onRequestAnswer({ person, requestId, at, answer: { answers } });
    }
  }

  private submit(person: PersonRef, at: MessageRef, requestId: string): void {
    const questions = this.questions.get(requestId) ?? [];
    const answers = { ...(this.picked.get(requestId) ?? {}) };
    // A menu nobody touched is an empty pick.
    for (const q of questions) if (q.multiSelect) answers[q.question] ??= "";
    if (questions.length === 0 || !questions.every((q) => answers[q.question] !== undefined)) return;
    this.picked.delete(requestId);
    this.handlers?.onRequestAnswer({ person, requestId, at, answer: { answers } });
  }

  /**
   * A button under a direct message: its row becomes a line that the answer is being passed on before the supervisor
   * works on it (GH-1135), and `settle` writes what came of it there, or puts the buttons back.
   */
  private async dmClicked(i: DiscordInteraction, action: string, value: string): Promise<void> {
    const message = i.message;
    if (message === undefined) return i.deferUpdate();
    const place = `${message.channelId} ${message.id}`;
    if (this.pending.has(place)) return i.deferUpdate();
    this.pending.add(place);
    const rows = message.rows.filter((r) => !("buttons" in r && r.buttons.some((b) => "id" in b && b.id === i.customId)));
    const withLine = (line: string): DiscordPost => ({ content: truncate(`${message.content}\n*${line}*`, MAX_TEXT), rows });
    await i.update(withLine(PASSING_ON));
    const settle = async (done: string | null) => {
      this.pending.delete(place);
      await i.editReply(done === null ? { content: message.content, rows: message.rows } : withLine(done)).catch((e) => this.log("couldn't update a clicked answer", e));
    };
    this.handlers?.onDmButtonClicked({ person: { id: i.user }, action, value, at: this.atOf(message), settle });
  }

  /** `/ob-status` or Open status dashboard: the overview, or the note, only the person sees. */
  private async status(i: DiscordInteraction): Promise<void> {
    const reply = this.handlers?.onStatusAsked({ person: { id: i.user } });
    if (reply === undefined) return;
    if ("note" in reply) return i.reply({ content: reply.note });
    await i.reply(overviewPost(reply.overview, (at) => this.threadLink(at)));
    this.overviews.set(i.id, { interaction: i, overview: reply.overview, at: Date.now() });
  }

  private threadLink(at: MessageRef): string {
    return `https://discord.com/channels/${this.api.guildId}/${at.id}`;
  }

  /** A build picked on the dashboard: its status message, with its buttons, only the person sees. */
  private async overviewPicked(i: DiscordInteraction): Promise<void> {
    const shown = this.overviews.get(i.message?.from ?? "");
    const [g, b] = (i.values[0] ?? "").split(".").map(Number);
    const build = shown?.overview.groups[g ?? -1]?.builds[b ?? -1];
    if (build === undefined || build.card === null || build.row.thread === null) return i.reply({ content: "That build's status message isn't open any more; open the dashboard again." });
    await i.reply(workCardPost(build.card, build.row.thread));
  }

  /** Redraws each open dashboard that shows the status message `at`, with its new card; one older than Discord edits is forgotten. */
  private async redrawOverviews(at: MessageRef, card: WorkCard): Promise<void> {
    for (const [id, shown] of this.overviews) {
      if (Date.now() - shown.at > REPLY_LIFE_MS) {
        this.overviews.delete(id);
        continue;
      }
      const shows = (b: Overview["groups"][number]["builds"][number]) => b.card !== null && b.row.thread?.channel === at.channel && b.row.thread.id === at.id;
      if (!shown.overview.groups.some((g) => g.builds.some(shows))) continue;
      shown.overview = { ...shown.overview, groups: shown.overview.groups.map((g) => ({ ...g, builds: g.builds.map((b) => (shows(b) ? { ...b, card } : b)) })) };
      await shown.interaction.editReply(overviewPost(shown.overview, (m) => this.threadLink(m))).catch(() => this.overviews.delete(id));
    }
  }

  private log(what: string, error: unknown): void {
    this.options.log?.(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A message or channel that is gone, or one the bot can't reach, counts as done. */
const ignoreGone = (error: unknown): void => {
  if (!(error instanceof DiscordApiError) || error.kind === "other") throw error;
};

/** Discord's errors the core acts on, as the messenger's. */
const gone = (error: unknown): never => {
  if (error instanceof DiscordApiError && error.kind === "gone") throw new MessengerError("gone", error.message);
  if (error instanceof DiscordApiError && error.kind === "no_access") throw new MessengerError("not_member", error.message);
  throw error;
};

