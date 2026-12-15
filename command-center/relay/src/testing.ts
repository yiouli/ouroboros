import { LIVE } from "./messenger.js";
import type { ActionView, ActivityView, ChannelRef, ChatMessage, ConversationRef, DmButton, IncomingMessage, Messenger, MessengerHandlers, MessageRef, PersonRef, SettingsView, StatusLine, TakeOverOutcome, TakeOverWhere, ThreadRef, Trigger } from "./messenger.js";

/** Fakes for the command center's tests (`@pixie/command-center-relay/testing`). */

/** The order of the fake's message ids, which count up. */
const byId = (a: { at: MessageRef }, b: { at: MessageRef }): number => Number(a.at.id) - Number(b.at.id);

export const TEAM = "T1";
export const BOT = "UBOT";
export const ALICE = "UALICE"; // an owner


/** A messenger that records every call and lets a test play a person's clicks and messages. */
export class FakeMessenger implements Messenger {
  readonly calls: { method: keyof Messenger; args: unknown[] }[] = [];
  handlers: MessengerHandlers | undefined;
  posts: { thread: ConversationRef; at: MessageRef; message: ChatMessage }[] = [];
  statuses: { thread: ConversationRef; at: MessageRef; status: StatusLine }[] = [];
  incoming: IncomingMessage[] = [];
  private next = 1;

  private id(): string {
    return `${1_800_000_000 + this.next++}.000100`;
  }

  private record(method: keyof Messenger, ...args: unknown[]) {
    this.calls.push({ method, args });
  }

  async start(handlers: MessengerHandlers) {
    this.record("start");
    this.handlers = handlers;
    return { botUserId: BOT };
  }
  async stop() {
    this.record("stop");
  }
  /** Every message `delete` removed, by channel and id. */
  deleted: MessageRef[] = [];
  async delete(at: MessageRef) {
    this.record("delete", at);
    this.deleted.push(at);
    this.posts = this.posts.filter((p) => p.at.channel !== at.channel || p.at.id !== at.id);
  }
  /** A thread's root and the posts under it, with their text; the bot posted every one but those a test adds to `incoming`. */
  async replies(thread: ThreadRef) {
    this.record("replies", thread);
    const inThread = (at: MessageRef, root: string | undefined) => at.channel === thread.channel && (at.id === thread.root || root === thread.root);
    const bot = this.posts.filter((p) => inThread(p.at, p.thread.root)).map((p) => ({ at: p.at, byBot: true, text: "text" in p.message ? p.message.text : `[${p.message.kind}]` }));
    const people = this.incoming.filter((m) => inThread(m.at, m.thread.root)).map((m) => ({ at: m.at, byBot: false, text: m.text }));
    return [...bot, ...people].sort(byId);
  }
  /** Each live conversation opened, by its thread; a post to one lands in `posts` like any other. */
  lives: { thread: ThreadRef; live: { sessionId: string; name: string }; push: boolean }[] = [];
  async openLive(trigger: Trigger, live: { sessionId: string; name: string }, push: boolean) {
    this.record("openLive", trigger, live, push);
    const thread = { channel: LIVE, root: `V${this.next++}` };
    this.lives.push({ thread, live, push });
    return thread;
  }
  async endLive(thread: ThreadRef) {
    this.record("endLive", thread);
  }
  settingsOpened: { trigger: Trigger; view: SettingsView }[] = [];
  async openSettings(trigger: Trigger, view: SettingsView) {
    this.record("openSettings", trigger, view);
    this.settingsOpened.push({ trigger, view });
  }
  activityOpened: { trigger: Trigger; view: ActivityView }[] = [];
  async openActivity(trigger: Trigger, view: ActivityView) {
    this.record("openActivity", trigger, view);
    this.activityOpened.push({ trigger, view });
  }
  actionOpened: { trigger: Trigger; view: ActionView }[] = [];
  async openAction(trigger: Trigger, view: ActionView) {
    this.record("openAction", trigger, view);
    this.actionOpened.push({ trigger, view });
  }
  async unpin(at: MessageRef) {
    this.record("unpin", at);
  }
  /** The channels `archiveChannel` archived, by id. */
  archived: string[] = [];
  async archiveChannel(channel: ChannelRef) {
    this.record("archiveChannel", channel);
    this.archived.push(channel.id);
  }
  async linkTo(at: ThreadRef | MessageRef) {
    this.record("linkTo", at);
    return `https://chat.test/${at.channel}/${"root" in at ? at.root : at.id}`;
  }
  async post(thread: ConversationRef, message: ChatMessage) {
    this.record("post", thread, message);
    const at = { channel: thread.channel, id: this.id() };
    this.posts.push({ thread, at, message });
    return at;
  }
  async setStatus(thread: ConversationRef, status: StatusLine, at?: MessageRef, move = false) {
    this.record("setStatus", thread, status, at, move);
    if (at && move) this.statuses = this.statuses.filter((s) => s.at.id !== at.id);
    const existing = at && !move ? this.statuses.find((s) => s.at.id === at.id) : undefined;
    if (existing) {
      existing.status = status;
      return existing.at;
    }
    const next = { thread, at: { channel: thread.channel, id: this.id() }, status };
    this.statuses.push(next);
    return next.at;
  }
  async update(at: MessageRef, message: ChatMessage) {
    this.record("update", at, message);
    const post = this.posts.find((p) => p.at.id === at.id);
    if (post) post.message = message;
  }
  async markUndelivered(at: MessageRef, thread: ConversationRef, reason: string) {
    this.record("markUndelivered", at, thread, reason);
  }
  async markReceived(at: MessageRef) {
    this.record("markReceived", at);
  }
  /** Every take-over question asked, with its outcome once edited. */
  takeOvers: { to: ConversationRef; at: MessageRef; sessionId: string; where: TakeOverWhere; outcome: TakeOverOutcome | null }[] = [];
  async askTakeOver(to: ConversationRef, q: { sessionId: string; where: TakeOverWhere }) {
    this.record("askTakeOver", to, q);
    const at = { channel: to.channel, id: this.id() };
    this.takeOvers.push({ to, at, sessionId: q.sessionId, where: q.where, outcome: null });
    return at;
  }
  async updateTakeOver(at: MessageRef, outcome: TakeOverOutcome) {
    this.record("updateTakeOver", at, outcome);
    const asked = this.takeOvers.find((t) => t.at.id === at.id);
    if (asked) asked.outcome = outcome;
  }
  /** A person clicks Stop it and send (`confirm`) or Cancel on a take-over question. */
  answerTakeOver(person: PersonRef, at: MessageRef, confirm: boolean) {
    const sessionId = this.takeOvers.find((t) => t.at.id === at.id)?.sessionId ?? "";
    this.handlers?.onTakeOverAnswered({ person, sessionId, at, confirm });
  }
  async tellOnly(person: PersonRef, where: ChannelRef, text: string) {
    this.record("tellOnly", person, where, text);
  }
  /** The owner whose direct messages `ownerDm`, `postDm` and `dmHistory` are. */
  dmOwner = ALICE;
  threadStatuses: { thread: ThreadRef; status: string }[] = [];
  /** Set to make `dmHistory` fail with it. */
  dmHistoryError: Error | undefined;
  async ownerDm() {
    this.record("ownerDm");
    return { id: `D${this.dmOwner}` };
  }
  async postDm(text: string, thread?: string, buttons?: DmButton[], mention?: PersonRef) {
    this.record("postDm", text, thread, ...(buttons === undefined && mention === undefined ? [] : [buttons]), ...(mention === undefined ? [] : [mention]));
    const channel = `D${this.dmOwner}`;
    return this.post(thread === undefined ? { channel } : { channel, root: thread }, { kind: "markdown", text, ...(buttons === undefined ? {} : { buttons }), ...(mention === undefined ? {} : { mention }) });
  }
  async setThreadStatus(thread: ThreadRef, status: string) {
    this.record("setThreadStatus", thread, status);
    this.threadStatuses.push({ thread, status });
  }
  async dmHistory(since: number, roots: string[]) {
    this.record("dmHistory", since, roots);
    if (this.dmHistoryError) throw this.dmHistoryError;
    const channel = `D${this.dmOwner}`;
    const mine = this.incoming.filter((m) => m.thread.channel === channel && m.person.id === this.dmOwner && m.sentAt >= since);
    // A thread's replies are read when its root is asked for, or is a top-level message read here.
    const threads = new Set([...roots, ...mine.filter((m) => m.thread.root === undefined).map((m) => m.at.id)]);
    return mine.filter((m) => m.thread.root === undefined || threads.has(m.thread.root)).sort(byId);
  }
  /**
   * The owner's direct message, at the top level or under `root`, played to `onDirectMessage` unless `play` is false (as
   * for one sent while disconnected); with `sentAt`, its ts is that time.
   */
  directMessage(text: string, root?: string, opts: { play?: boolean; sentAt?: number } = {}): IncomingMessage {
    const channel = `D${this.dmOwner}`;
    const id = opts.sentAt === undefined ? this.id() : `${Math.floor(opts.sentAt / 1000)}.${String(this.next++).padStart(6, "0")}`;
    const message = { thread: root === undefined ? { channel } : { channel, root }, at: { channel, id }, person: { id: this.dmOwner }, text, sentAt: opts.sentAt ?? Date.now() };
    this.incoming.push(message);
    if (opts.play !== false) this.handlers?.onDirectMessage(message);
    return message;
  }
  /** A person's message in a conversation, as the messenger would report it; nothing is played to the handlers. */
  say(thread: ConversationRef, person: PersonRef, text: string, sentAt = Date.now()): IncomingMessage {
    const message = { thread, at: { channel: thread.channel, id: this.id() }, person, text, sentAt };
    this.incoming.push(message);
    return message;
  }
}
