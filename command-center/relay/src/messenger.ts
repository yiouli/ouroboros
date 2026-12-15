/**
 * How the command center talks to a chat tool (docs/discord-chat/design.md). Slack and Discord implement
 * it; everything else in the command center works through it alone. Text is Markdown, and every id it
 * hands out (messages, channels, people, clicks) is opaque: only the messenger that made one reads it.
 */
export interface Messenger {
  /** Connects, and says who the bot is: its user id and, when the tool gives one, its handle. */
  start(handlers: MessengerHandlers): Promise<{ botUserId: string; botHandle?: string }>;
  stop(): Promise<void>;
  /** Archives a channel; one already archived, gone or left counts as archived. Only the clean-up of session channels uses it. */
  archiveChannel(channel: ChannelRef): Promise<void>;
  linkTo(at: ThreadRef | MessageRef): Promise<string>;
  post(to: ConversationRef, message: ChatMessage): Promise<MessageRef>;
  /** Edits the status line at `at`; with `move`, deletes it and posts a new one at the bottom. */
  setStatus(to: ConversationRef, status: StatusLine, at?: MessageRef, move?: boolean): Promise<MessageRef>;
  update(at: MessageRef, message: ChatMessage): Promise<void>;
  /** Deletes a message the bot posted; one already gone, or in a channel the bot left, counts as deleted. */
  delete(at: MessageRef): Promise<void>;
  /** A thread's messages, the root first, each with whether the bot posted it and its text, the tool's markup made plain. */
  replies(thread: ThreadRef): Promise<{ at: MessageRef; byBot: boolean; text: string }[]>;
  /** Unpins a message; one no longer pinned, or in a channel the bot left, counts as unpinned. Only the clean-up of the dashboards the command center pinned uses it. */
  unpin(at: MessageRef): Promise<void>;
  /** Marks a person's message as not delivered: a reaction on it and the reason in its thread. */
  markUndelivered(at: MessageRef, to: ConversationRef, reason: string): Promise<void>;
  /** Marks a person's message as received by the session it went to: a check-mark reaction on it. */
  markReceived(at: MessageRef): Promise<void>;
  /** Asks to confirm stopping the process another program runs a session in, with Stop it and send and Cancel (design "Delivery"). */
  askTakeOver(to: ConversationRef, q: { sessionId: string; where: TakeOverWhere }): Promise<MessageRef>;
  /** Edits a take-over question to its outcome, with no buttons left. */
  updateTakeOver(at: MessageRef, outcome: TakeOverOutcome): Promise<void>;
  /** A note only `person` sees, in `where`. */
  tellOnly(person: PersonRef, where: ChannelRef, text: string): Promise<void>;
  /** Opens a session's Settings dialog for the click that carried `trigger` (design §11.8). */
  openSettings(trigger: Trigger, view: SettingsView): Promise<void>;
  /** Opens a build's Details dialog: its criteria, its tasks, then its activity, newest first. */
  openActivity(trigger: Trigger, view: ActivityView): Promise<void>;
  /** Opens the dialog of one action on a build's status message: its details and how to take it. */
  openAction(trigger: Trigger, view: ActionView): Promise<void>;
  /**
   * Opens a session's live conversation in a modal for the click that carried `trigger`, over the
   * dialog it came from when `push` (GH-1111). Posts, edits and marks at the returned thread show in the modal.
   */
  openLive(trigger: Trigger, live: { sessionId: string; name: string }, push: boolean): Promise<ThreadRef>;
  /** Shows a live conversation as ended, with nothing to send; one already closed counts as ended. */
  endLive(thread: ThreadRef): Promise<void>;
  /** The owner's direct-message channel with the bot, opened once and cached (supervisor design, "Messenger"). */
  ownerDm(): Promise<ChannelRef>;
  /** Posts Markdown in the owner's direct messages: at the top level, or in the thread whose root is `thread`; `mention` is notified. */
  postDm(text: string, thread?: string, buttons?: DmButton[], mention?: PersonRef): Promise<MessageRef>;
  /** Shows that the bot is working in a thread, such as "is checking GH-717…"; "" clears it. A tool without such a line does what it can or nothing. */
  setThreadStatus(thread: ThreadRef, status: string): Promise<void>;
  /** The owner's direct messages sent after `since` (milliseconds since the epoch), top level and replies under each of `roots`, oldest first. A message sent at `since` may come again. */
  dmHistory(since: number, roots: string[]): Promise<IncomingMessage[]>;
  /** The chat tool's own sign-in on this machine, when the owner renews it from the chat; absent for a tool without one. */
  login?: ChatLogin;
}

/**
 * A sign-in the chat tool needs on this machine beyond the bot's token (Slack: the Slack CLI's, which pushes the app's
 * settings). The command center checks it at each connection, and the owner renews it through the supervisor.
 */
export interface ChatLogin {
  /** Does what waits on the sign-in, and tells the owner once when the sign-in lapsed. */
  check(): Promise<void>;
  /** Whether a direct message in `thread` answers the sign-in's own question. */
  takes(thread: string | undefined): boolean;
  /** Takes the owner's answer to the sign-in's question. */
  reply(text: string): Promise<void>;
  /** Starts a new sign-in and returns what to tell the owner. */
  ticket(): Promise<string>;
  /** Finishes a sign-in with the code the owner was shown, and returns what to tell the owner. */
  code(text: string): Promise<string>;
}

/**
 * A messenger's errors the command center acts on, whatever the chat tool: a message that is gone
 * (a status line is posted again), and a conversation the bot can't post in.
 */
export class MessengerError extends Error {
  readonly kind: "gone" | "not_member";
  constructor(kind: "gone" | "not_member", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** Where the process a take-over would stop runs. */
export type TakeOverWhere = "terminal" | "background";
/** How a take-over question ended; `expired`: nothing waits on it any more, as after a restart. */
export type TakeOverOutcome = "taken_over" | "cancelled" | "failed" | "expired";

export interface MessengerHandlers {
  onConnected(): void;
  onDisconnected(): void;
  /** Every message the owner sends in the direct messages with the bot, or in a live conversation; `message.thread` names its thread. */
  onDirectMessage(message: IncomingMessage): void;
  /** `answers`: question text → the chosen label, or labels comma-joined for a multi-select. */
  /** A Settings button on a status line, from the thread's channel. */
  onSettingsClicked(e: { person: PersonRef; channel: ChannelRef; sessionId: string; trigger: Trigger }): void;
  /** A saved Settings dialog; null fields are the operator's default. */
  onSettingsSaved(e: { person: PersonRef; sessionId: string; settings: SessionSettings }): void;
  /** `at`: the clicked message. */
  onRequestAnswer(e: { person: PersonRef; requestId: string; at: MessageRef; answer: RequestAnswer }): void;
  /** A button under a direct message was clicked (GH-1017). Its row already says the answer is being passed on: `settle` puts `done` there, or the buttons back when null (GH-1135). */
  onDmButtonClicked(e: { person: PersonRef; action: string; value: string; at: MessageRef; settle: (done: string | null) => Promise<void> }): void;
  /** Stop it and send (`confirm`) or Cancel on a take-over question; the command center checks the person is an owner. */
  onTakeOverAnswered(e: { person: PersonRef; sessionId: string; at: MessageRef; confirm: boolean }): void;
  /** `/ob-status` was typed, anywhere, or Open status dashboard clicked: the overview opens in a modal, or the note goes back to the person alone. */
  onStatusAsked(e: { person: PersonRef }): StatusReply;
  /** Dive in on a build's status message, an overview row, a reply or a dialog: the owner wants the session's live conversation; `push` when the click came from a dialog. */
  onDiveClicked?(e: { person: PersonRef; sessionId: string; at: MessageRef; trigger: Trigger; push: boolean }): void;
  /** The owner closed a live conversation, or the chat no longer shows it. */
  onLiveClosed?(e: { sessionId: string; thread: ThreadRef }): void;
  /** Details on a build's status message: the owner wants the build's criteria, tasks and timeline. */
  onActivityClicked?(e: { person: PersonRef; workKey: string; trigger: Trigger }): void;
  /** Open on an action of a build's status message; `at` is the status message, `index` the action's place on it. */
  onActionClicked?(e: { person: PersonRef; at: MessageRef; index: number; trigger: Trigger }): void;
  /** Words the owner typed in an action's dialog and sent, for the build `workKey`, whose status message is `at`. */
  onActionReplied?(e: { person: PersonRef; at: MessageRef; workKey: string; openedAt?: string; text: string }): void;
}

export type ChannelRef = { id: string };
export type PersonRef = { id: string };
export type MessageRef = { channel: string; id: string };
/** A button under a direct message; a click reaches `onDmButtonClicked` with its `action` and `value` (GH-1017). With `dive`, it is Dive in: a click reaches `onDiveClicked` with `value` as the session. */
export type DmButton = { action: string; label: string; value: string; style?: "primary" | "danger"; dive?: true };
export type ThreadRef = { channel: string; root: string };
/** A channel, or a thread in it when `root` is set; a ThreadRef is one. */
export type ConversationRef = { channel: string; root?: string };
/** The channel of a live conversation's thread and messages; the thread's root is the modal's view id (GH-1111). */
export const LIVE = "live";
/** `clarify`: the owner wants to talk the questions through first, as Claude Code's Chat about this. */
export type RequestAnswer = { allow: boolean } | { answers: Record<string, string> } | { clarify: true };

export interface IncomingMessage {
  thread: ConversationRef;
  at: MessageRef;
  person: PersonRef;
  text: string;
  sentAt: number;
}

export type SessionStatus = "working" | "needs_approval" | "waiting_for_input" | "usage_limit" | "interrupted" | "idle";

/** The click a dialog answers; `inDialog` when the click came from a dialog, so a dialog it opens goes on top. */
export type Trigger = { id: string; inDialog?: true };
/** What a typed `/ob-status` gets back: the overview, shown in a modal, or a note only the caller sees. */
export type StatusReply = { overview: Overview } | { note: string };

/** A session's model, effort level and permission mode; null is the operator's default. */
export type SessionSettings = { model: string | null; effort: string | null; permissionMode: string | null };

/** `settings.editable`: false for a session a terminal holds, which the chat can't change. */
export type StatusLine = {
  /** The last five say why a message for the session waits (CC-40). */
  status: SessionStatus | "disconnected" | "queued" | "restarting" | "renaming" | "taking_over" | "awaiting_takeover";
  since: number;
  /** When the account's usage limit resets, for a `usage_limit` line; null when Claude Code named no time (GH-670). */
  resetsAt?: number | null;
  settings?: (SessionSettings & { editable: boolean; sessionId: string }) | null;
};

/** What the Settings dialog shows; `models` are the aliases its menu offers. */
export interface SettingsView { sessionId: string; current: SessionSettings; models: string[] }

export interface Question {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/** Where text the session got from outside its channel came from: the command center's supervisor writes as itself, never as the owner. */
export type ElsewhereFrom = "terminal" | "web" | "supervisor" | "you";

/** One message of a catch-up: a reply, or text typed to the session elsewhere. */
export type CatchUpMessage = { kind: "reply"; text: string } | { kind: "elsewhere"; text: string; from: ElsewhereFrom };

/** A piece of work's state, as its status mark shows it (status-card design). */
export type WorkState = "in_progress" | "waiting_on_you" | "error" | "delivered" | "abandoned";

/** Where Dive in leads: the session's live conversation. */
export type DiveTarget = { sessionId: string };

/** A build's status message: what the owner reads at a glance, edited in place as the build moves. */
export interface WorkCard {
  /** The build, as the Details button names it. */
  workKey: string;
  state: WorkState;
  /** The ticket, else the title. */
  name: string;
  /** The title, when `name` is the ticket. */
  title: string | null;
  /** The ticket's page, when there is one. */
  link: string | null;
  /** The stage as people read it, such as "Building". */
  stage: string;
  /** The stages and tasks done, of those done and still expected. */
  progress: { done: number; total: number };
  /** What the owner needs to do, each opened in its dialog by its place here. */
  actions: CardAction[];
  pullRequests: { label: string; url: string; state: string }[];
  latest: { text: string; at: number } | null;
  dive: DiveTarget | null;
}

/** What stops a build on the owner: a blocker it recorded, a session's pending prompt or question, or a session the supervisor couldn't get going. */
export type CardAction = {
  kind: "need" | "request" | "cannot_resume";
  title: string;
  item: BlockerItem;
  /** A blocker's `opened_at`, which names it to the words typed in its dialog. */
  openedAt?: string;
};

/** One action's dialog: `at` is the build's status message, whose thread the dialog's clicks and words reply in. */
export interface ActionView {
  at: MessageRef;
  workKey: string;
  name: string;
  action: CardAction;
  dive: DiveTarget | null;
}

/** A build's Details: its criteria and tasks with their status, then the activity the owner hears of only when they ask, newest first. */
export interface ActivityView {
  name: string;
  criteria: { text: string; status: string }[];
  tasks: { title: string; state: string }[];
  items: { at: number; text: string; link: string | null }[];
}

/** One open blocker in a blockers reply: what the owner does, why, and the question's options as buttons. */
export interface BlockerItem {
  actions: string;
  why: string | null;
  question: { text: string; options: DmButton[] } | null;
  /** The owner answered it with `words`: `delivered` once the session has them. Its buttons are gone meanwhile. */
  answered?: { words: string; delivered: boolean };
}

/** One row of the work overview. */
export interface OverviewRow {
  state: WorkState;
  name: string;
  title: string | null;
  link: string | null;
  /** The stage, and task progress when the record has tasks, such as "Building 3/5 tasks". */
  progress: string;
  movedAt: number;
  /** The build's status message, whose thread Open thread opens; null before one is posted. */
  thread: MessageRef | null;
}

/** The overview of all work: counts, then builds grouped by project, each with its status message's card when it has one; `more` builds were left out. */
export interface Overview {
  at: number;
  counts: { needsYou: number; inProgress: number; delivered: number };
  groups: { project: string; builds: { row: OverviewRow; card: WorkCard | null }[] }[];
  more: number;
}

/** Who answered a request: a person in the chat, or someone in the web app. */
export type Answerer = PersonRef | "web";

export type ChatMessage =
  /** Markdown. */
  | { kind: "reply"; text: string }
  /** The supervisor's Markdown, with `buttons` below it and `mention` notified. */
  | { kind: "markdown"; text: string; buttons?: DmButton[]; mention?: PersonRef }
  | { kind: "elsewhere"; text: string; from: ElsewhereFrom }
  /** The messages a conversation missed, in one post, after a count of the older ones left out (design §11.3). */
  | { kind: "catchUp"; omitted: number; messages: CatchUpMessage[] }
  /** `detail` is Markdown, such as a command in a code block. `closed`: nobody can answer it any more, and why. */
  | { kind: "permission"; requestId: string; tool: string; detail: string; answered?: { allow: boolean; by: Answerer }; closed?: { reason: string } }
  /** `answered.clarify`: the owner picked Chat about this, which answers none of the questions. */
  | { kind: "question"; requestId: string; questions: Question[]; answered?: { answers: Record<string, string>; by: Answerer; clarify?: true }; closed?: { reason: string } }
  | { kind: "notice"; text: string }
  | { kind: "workCard"; card: WorkCard }
  /** The reply under a build's status message when its session stopped on blockers; `mention` is the person notified. `closed` replaces the buttons once the session works again. */
  | { kind: "blockers"; mention: string; name: string; blockers: BlockerItem[]; closed?: string }
  /** The Open status dashboard button alone; a click opens the live overview in a modal, as `/ob-status` does. */
  | { kind: "dashboard" };
