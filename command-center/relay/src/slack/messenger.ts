import type {
  ActionView,
  Answerer,
  ChatLogin,
  ActivityView,
  BlockerItem,
  DiveTarget,
  Overview,
  WorkCard,
  WorkState,
  ChannelRef,
  CatchUpMessage,
  ChatMessage,
  DmButton,
  ConversationRef,
  IncomingMessage,
  Messenger,
  MessengerHandlers,
  MessageRef,
  PersonRef,
  Question,
  StatusLine,
  SessionSettings,
  StatusReply,
  SettingsView,
  TakeOverOutcome,
  TakeOverWhere,
  ThreadRef,
  Trigger,
} from "../messenger.js";
import { STATUS_COMMAND } from "../launch/manifest.js";
import { LIVE, MessengerError } from "../messenger.js";
import { compareTs, escapeMrkdwn, markdownToMrkdwn, slackToPlain, tsOf } from "./format.js";

/** Slack's errors for a message that is gone, and a channel the bot can't post in. */
const GONE = new Set(["message_not_found", "cant_update_message", "not_found"]);
const NOT_MEMBER = new Set(["not_in_channel", "channel_not_found", "is_archived"]);
/** Slack's errors for a reply whose thread's top-level message is gone. */
const THREAD_GONE = new Set(["thread_not_found", "message_not_found", "invalid_thread_ts"]);

/** Slack's error code for a failed Web API call, or "". */
const slackCode = (error: any): string => String(error?.data?.error ?? "");

/** Slack's limit on a message's blocks. */
export const MAX_BLOCKS = 50;
/** Slack's limit on a section's text; replies are split to stay under it. */
export const MAX_TEXT = 3000;
const AWAY_CHARS = 150;

/** The action id prefix of a direct message's buttons; the rest is the button's action. */
export const DM_BUTTON = "cc_dm_";

export const ACTION = {
  allow: "cc_allow",
  deny: "cc_deny",
  answer: "cc_answer",
  choose: "cc_choose",
  submit: "cc_submit",
  clarify: "cc_clarify",
  settings: "cc_settings",
  settingsModel: "cc_settings_model",
  settingsEffort: "cc_settings_effort",
  settingsMode: "cc_settings_mode",
  takeoverConfirm: "cc_takeover_confirm",
  takeoverCancel: "cc_takeover_cancel",
  dive: "cc_dive",
  /** A link button: Slack opens its address itself, and the click reaches the bot with nothing to do. */
  openThread: "cc_open_thread",
  liveText: "cc_live_text",
  activity: "cc_activity",
  action: "cc_action_open",
  actionReply: "cc_action_reply",
  dashboard: "cc_dashboard",
} as const;

/** The take-over question's warning (design "Session channels", Another process runs it). */
export const takeOverText = (where: TakeOverWhere): string =>
  `This session is running ${where === "terminal" ? "in a terminal" : "in the background"}. Sending your message here stops the work in progress there and resumes the session in the command center. Some work might be lost.`;

const TAKE_OVER_OUTCOME: Record<TakeOverOutcome, string> = {
  taken_over: "Stopped the session where it was running; it continues here.",
  cancelled: "Not sent: the session keeps running where it is.",
  failed: "The session couldn't be taken over.",
  expired: "This question has expired.",
};

/** A message as the Slack messenger reads it from history or pins. */
export interface SlackMessage {
  ts: string;
  user?: string;
  botId?: string;
  text: string;
  threadTs?: string;
  metadata?: { event_type: string; event_payload: Record<string, string> };
  /** How many replies a message's thread has. */
  replyCount?: number;
  /** The ts of the newest reply in a message's thread. */
  latestReply?: string;
  /** Slack's kind for a message that isn't a plain post, such as `channel_join`. */
  subtype?: string;
}

/** The slice of the Slack Web API the messenger calls. `WebMessengerApi` wraps the real client. */
export interface MessengerApi {
  /** `url` is the workspace's address, such as https://acme.slack.com/, for channel links. */
  authTest(): Promise<{ userId: string; handle?: string; url?: string }>;
  conversationsArchive(channel: string): Promise<void>;
  postMessage(args: { channel: string; text: string; thread_ts?: string; blocks?: unknown[]; metadata?: SlackMessage["metadata"] }): Promise<{ ts: string }>;
  update(args: { channel: string; ts: string; text: string; blocks?: unknown[] }): Promise<void>;
  delete(channel: string, ts: string): Promise<void>;
  pinsRemove(channel: string, ts: string): Promise<void>;
  history(channel: string, oldestSec: number): Promise<SlackMessage[]>;
  replies(channel: string, root: string, oldestSec: number): Promise<SlackMessage[]>;
  reactionsAdd(channel: string, ts: string, name: string): Promise<void>;
  openDm(user: string): Promise<string>;
  permalink(channel: string, ts: string): Promise<string>;
  postEphemeral(channel: string, user: string, text: string): Promise<void>;
  viewsOpen(triggerId: string, view: unknown): Promise<{ id: string; hash: string }>;
  /** Stacks a modal over the one the click came from; Slack returns to it when this one closes. */
  viewsPush(triggerId: string, view: unknown): Promise<{ id: string; hash: string }>;
  viewsUpdate(viewId: string, view: unknown, hash?: string): Promise<void>;
  /** assistant.threads.setStatus; "" clears the status. */
  assistantSetStatus(channel: string, threadTs: string, status: string): Promise<void>;
}

/** Who the owner is, for their direct messages, and where the messenger logs what it skips. */
export interface SlackMessengerOptions {
  /** The owner's Slack user id. Without it, every person's direct message goes to `onDirectMessage` and `ownerDm` fails. */
  owner?: string;
  log?: (msg: string) => void;
}


/** Raw Socket Mode envelopes: `events_api` and `interactive` bodies as Slack sends them. */
export interface MessengerTransport {
  /** `envelope` may return the acknowledgement's payload, such as a view submission's answer. */
  start(on: { envelope(type: string, body: any): Promise<unknown>; acked?(type: string, body: any): void; connected(): void; disconnected(): void }): Promise<void>;
  stop(): Promise<void>;
}

/** The emoji of the states a dashboard row also marks, shared so rows and status lines match. */
const STATUS_EMOJI = { working: ":hourglass_flowing_sand:", waiting_for_input: ":speech_balloon:", usage_limit: ":no_entry_sign:" } as const;

const STATUS_TEXT: Record<StatusLine["status"], string> = {
  working: `${STATUS_EMOJI.working} Working`,
  needs_approval: ":raised_hand: Needs approval",
  waiting_for_input: `${STATUS_EMOJI.waiting_for_input} Waiting for input`,
  usage_limit: `${STATUS_EMOJI.usage_limit} Usage limit: the Claude Code account on this machine hit its limit`,
  interrupted: ":warning: Interrupted: the last turn was cut off",
  idle: ":white_circle: Idle",
  disconnected: ":red_circle: Disconnected: the command center is not running",
  queued: ":clock3: Queued: every session slot is busy",
  restarting: ":clock3: Waiting: the session restarts with its new settings when this turn ends",
  renaming: ":clock3: Waiting: the session is being renamed",
  taking_over: ":clock3: Taking the session over from the other process that runs it",
  awaiting_takeover: ":clock3: Waiting for your answer: the session is mid-turn in another process",
};

/** The message a click came from; its id is empty when Slack doesn't say. */
const clickedMessage = (body: any): MessageRef => {
  // A click in an action's dialog acts on the build's status message the dialog came from.
  if (body.view?.callback_id === ACTION_DIALOG) return dialogOf(body.view).at;
  // A click on the dashboard acts on the status message whose card holds the clicked block.
  if (body.view?.callback_id === OVERVIEW_VIEW) return cardMessageOf(String(body.actions?.[0]?.block_id ?? ""));
  return { channel: String(body.channel?.id ?? body.container?.channel_id ?? ""), id: String(body.message?.ts ?? body.container?.message_ts ?? "") };
};

/** The dashboard's callback id; each build's blocks on it carry the build's status message as `<channel>/<ts>~<n>`. */
const OVERVIEW_VIEW = "cc_overview";
const cardMessageOf = (blockId: string): MessageRef => {
  const [channel = "", id = ""] = (blockId.split("~")[0] ?? "").split("/");
  return { channel, id };
};

/** An action dialog's callback id; its private metadata is the build and its status message. */
const ACTION_DIALOG = "cc_action";
/** The fields of a view Slack takes back in views.update; the rest, such as its id, hash and state, it sets itself. */
const VIEW_FIELDS = ["type", "callback_id", "title", "submit", "close", "private_metadata", "clear_on_close", "notify_on_close"];
/** The build and status message an action dialog came from, read from its private metadata. */
const dialogOf = (view: any): { at: MessageRef; workKey: string; openedAt?: string } => {
  try {
    const saved = JSON.parse(String(view.private_metadata ?? "{}"));
    return { at: { channel: String(saved.channel ?? ""), id: String(saved.id ?? "") }, workKey: String(saved.workKey ?? ""), ...(typeof saved.openedAt === "string" ? { openedAt: saved.openedAt } : {}) };
  } catch {
    return { at: { channel: "", id: "" }, workKey: "" };
  }
};

/** A live conversation's view id, and its message's number, from the message's id `<view id>:<n>`. */
const viewOf = (at: MessageRef) => at.id.split(":")[0] ?? "";
const entryOf = (at: MessageRef) => at.id.split(":")[1] ?? "";

/** A Slack date token that each reader sees in their own time zone. */
const when = (ms: number) => `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} {time}|${new Date(ms).toISOString()}>`;
/** A Slack date token each reader's client counts from their own clock, such as "5 minutes ago" (design B.33). */
const ago = (ms: number) => `<!date^${Math.floor(ms / 1000)}^{ago}|${new Date(ms).toISOString()}>`;
const sentAt = (slackTs: string) => Math.round(Number(slackTs) * 1000);

/** `thread_ts` for a thread, nothing for a channel's top level. */
const inThread = (to: ConversationRef) => (to.root === undefined ? {} : { thread_ts: to.root });

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Splits mrkdwn into chunks Slack takes, at a line break when one is near. */
export function splitText(text: string, max = MAX_TEXT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  chunks.push(rest);
  return chunks;
}

/** Dive in: a button that opens the session's live conversation. */
const diveButton = (dive: DiveTarget): Record<string, unknown> => ({ type: "button", action_id: ACTION.dive, text: { type: "plain_text", text: "Dive in" }, value: dive.sessionId });

/** The Settings dialog's callback id; its private metadata is the session id. */
const SETTINGS = "cc_session_settings";
/** The menu value for the operator's own default. */
const DEFAULT = "default";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Every permission mode Slack offers; bypassing permissions is never one (design B.17). */
const SLACK_MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk"];
const MODE_LABELS: Record<string, string> = {
  default: "Default",
  acceptEdits: "Accept edits",
  plan: "Plan",
  auto: "Auto",
  dontAsk: "Don't ask",
  bypassPermissions: "Bypass permissions",
};

function statusBlocks(status: StatusLine): unknown[] {
  const blocks: unknown[] = [{ type: "context", elements: [{ type: "mrkdwn", text: statusText(status) }] }];
  const s = status.settings;
  if (s === undefined || s === null) return blocks;
  const effort = s.editable ? (s.effort ?? DEFAULT) : "the terminal's own";
  const line = `Model ${escapeMrkdwn(s.model ?? DEFAULT)} · Effort ${escapeMrkdwn(effort)} · Mode ${escapeMrkdwn(s.permissionMode ?? DEFAULT)}`;
  if (!s.editable) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
    return blocks;
  }
  blocks.push({ type: "section", text: { type: "mrkdwn", text: line }, accessory: { type: "button", action_id: ACTION.settings, text: { type: "plain_text", text: "Settings" }, value: s.sessionId } });
  return blocks;
}

/** One menu of the Settings dialog, its current value selected. */
function settingsMenu(label: string, actionId: string, values: string[], current: string, text: (v: string) => string = (v) => v): unknown {
  const option = (v: string) => ({ text: { type: "plain_text", text: v === DEFAULT ? "Default" : text(v) }, value: v });
  const options = values.map(option);
  return { type: "input", block_id: actionId, label: { type: "plain_text", text: label }, element: { type: "static_select", action_id: actionId, options, initial_option: option(current) } };
}

/** The Settings dialog (design §8): model, effort and mode menus, never offering bypass unless it is current. */
export function renderSettings(view: SettingsView): unknown {
  const { current } = view;
  const mode = current.permissionMode ?? DEFAULT;
  const modes = mode === "bypassPermissions" ? [...SLACK_MODES, mode] : SLACK_MODES;
  const model = current.model ?? DEFAULT;
  const models = [DEFAULT, ...view.models, ...(view.models.includes(model) || model === DEFAULT ? [] : [model])];
  return {
    type: "modal",
    callback_id: SETTINGS,
    private_metadata: view.sessionId,
    title: { type: "plain_text", text: "Session settings" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      settingsMenu("Model", ACTION.settingsModel, models, model),
      settingsMenu("Effort", ACTION.settingsEffort, [DEFAULT, ...EFFORTS], current.effort ?? DEFAULT),
      settingsMenu("Permission mode", ACTION.settingsMode, modes, mode, (v) => MODE_LABELS[v] ?? v),
    ],
  };
}

/** The longest message a live conversation's box takes, and the longest quote of it a section holds. */
const MAX_OPENING = 3000;
const MAX_QUOTE = 2950;

/** A message as a mrkdwn quote: escaped, each line led by `> `, then cut to fit a section. */
const quoted = (text: string) => truncate(escapeMrkdwn(text).split("\n").map((line) => `> ${line}`).join("\n"), MAX_QUOTE);

/**
 * A saved Settings dialog's values. The default model and effort are null, the session's own; the
 * default permission mode is Claude Code's mode named `default`, so a session can be switched back to it.
 */
function savedSettings(values: Record<string, any>): SessionSettings {
  const picked = (id: string): string | null => {
    const value = values[id]?.[id]?.selected_option?.value;
    return typeof value === "string" && value !== DEFAULT ? value : null;
  };
  const mode = values[ACTION.settingsMode]?.[ACTION.settingsMode]?.selected_option?.value;
  return { model: picked(ACTION.settingsModel), effort: picked(ACTION.settingsEffort), permissionMode: typeof mode === "string" ? mode : null };
}

/** A thread's root: its title as a header. */
const threadTitle = (title: string) => [{ type: "header", text: { type: "plain_text", text: truncate(title, 150) } }];

/** A status line's text; the launcher renders the disconnected one after the service exits. */
export const statusText = (s: StatusLine) =>
  s.status === "usage_limit" && s.resetsAt != null
    ? `${STATUS_TEXT[s.status]} · resets ${when(s.resetsAt)}`
    : `${STATUS_TEXT[s.status]} · since ${when(s.since)}`;

/** A chat message as text and blocks; a long reply is several posts, so this returns each. */
/** One Slack message as `renderMessage` gives it. */
type Rendered = { text: string; blocks?: unknown[] };

/** The label over text the session got from outside its channel. */
const ELSEWHERE_LABEL = { terminal: "Typed in the terminal", web: "Sent from the web app", supervisor: "Supervisor", you: "You" } as const;
/** The same, inside a catch-up. */
const CATCH_UP_FROM = { terminal: "From the terminal", web: "From the web app", supervisor: "Supervisor", you: "You" } as const;

/** Who answered a request, as a mention or the web app. */
const answerer = (by: Answerer): string => (by === "web" ? "the web app" : `<@${by.id}>`);

/** The workspace address links use until Slack names the workspace at connect. */
const SLACK_HOME = "https://slack.com/";

/** `workspace` is the workspace's address, such as https://acme.slack.com/, for the overview's thread links. */
export function renderMessage(message: ChatMessage, workspace = SLACK_HOME): Rendered[] {
  switch (message.kind) {
    case "reply":
      return splitText(markdownToMrkdwn(message.text)).map((text) => ({ text }));
    case "markdown": {
      const mention = message.mention === undefined ? "" : `<@${message.mention.id}> `;
      const parts = splitText(`${mention}${markdownToMrkdwn(message.text)}`).map((text): Rendered => ({ text }));
      const buttons = message.buttons ?? [];
      if (buttons.length === 0) return parts;
      // The buttons go under the last part, which then needs its text as a block too.
      const last = parts.at(-1) ?? { text: "" };
      const elements = buttons.map((b) => ({
        type: "button",
        action_id: b.dive === true ? ACTION.dive : `${DM_BUTTON}${b.action}`,
        text: { type: "plain_text", text: truncate(b.label, 75) },
        value: b.value,
        ...(b.style === undefined ? {} : { style: b.style }),
      }));
      return [
        ...parts.slice(0, -1),
        { text: last.text, blocks: [{ type: "section", text: { type: "mrkdwn", text: last.text } }, { type: "actions", elements }] },
      ];
    }
    case "notice":
      return [{ text: message.text, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(message.text) }] }] }];
    case "elsewhere": {
      // A quote under a bold label, so typed text never reads as one of the agent's replies.
      const from = ELSEWHERE_LABEL[message.from];
      const icon = message.from === "supervisor" ? ":robot_face:" : ":bust_in_silhouette:";
      const quoted = markdownToMrkdwn(message.text).split("\n").map((line) => `> ${line}`).join("\n");
      return splitText(quoted, MAX_TEXT - 80).map((chunk) => {
        const text = chunk.startsWith("> ") ? chunk : `> ${chunk}`;
        // The plain text is what notifications show, so it carries the label and no quote marks.
        return {
          text: `${from}: ${text.replace(/^> /gm, "")}`,
          blocks: [{ type: "section", text: { type: "mrkdwn", text: `${icon} *${from}*\n${text}` } }],
        };
      });
    }
    case "catchUp":
      return [catchUpMessage(message.omitted, message.messages)];
    case "permission":
    case "question":
      if (message.closed !== undefined) return [closedRequest(message.closed.reason)];
      return message.kind === "permission" ? permissionMessage(message) : [{ text: message.questions.map((q) => q.question).join(" "), blocks: questionBlocks(message) }];
    case "workCard":
      return [workCardMessage(message.card)];
    case "blockers":
      return [blockersMessage(message)];
    case "dashboard":
      return [{ text: "Open status dashboard", blocks: [{ type: "actions", elements: [{ type: "button", action_id: ACTION.dashboard, text: { type: "plain_text", text: "Open status dashboard" } }] }] }];
  }
}

const LIVE_VIEW = "cc_live";
/** A live conversation shows this many of its newest messages (GH-1111). */
const LIVE_MESSAGES = 20;
const LIVE_ENDED = "This live conversation ended. Click Dive in to open it again.";
/** Slack's errors for a view it no longer shows. */
const VIEW_GONE = new Set(["not_found", "view_not_found"]);

/** One message in a live conversation: its blocks, and the owner's own text when it is theirs, so a mark can redraw it. */
type LiveEntry = { id: string; blocks: unknown[]; mine?: string };
/** A live conversation's modal as the messenger draws it; redraws run one at a time, in `drawing`. */
type Live = { sessionId: string; name: string; entries: LiveEntry[]; status: unknown[]; next: number; box: number; drawing: Promise<void> };

/** A message's blocks in a live conversation, each block id unique in the view and naming its entry, as `e<n>~<own id>`. */
const liveBlocks = (entry: string, parts: Rendered[]): unknown[] =>
  parts
    .flatMap((p) => p.blocks ?? [{ type: "section", text: { type: "mrkdwn", text: p.text } }])
    .map((b: any, i) => ({ ...b, block_id: `${entry}~${b.block_id ?? i}` }));

/** The owner's message in a live conversation, with its mark once the session took it or didn't. */
const mineBlocks = (text: string, mark?: string): Rendered[] => [
  {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: truncate(`:bust_in_silhouette: *You*\n${quoted(text)}`, MAX_TEXT) } },
      ...(mark === undefined ? [] : [{ type: "context", elements: [{ type: "mrkdwn", text: mark }] }]),
    ],
  },
];

/** A live conversation's modal: the session's name, its newest messages within Slack's block limit, its status line, and the box. */
function renderLive(live: Live): unknown {
  const box = {
    type: "input",
    block_id: `box${live.box}`,
    label: { type: "plain_text", text: "Message" },
    element: { type: "plain_text_input", action_id: ACTION.liveText, multiline: true, max_length: MAX_OPENING },
  };
  const head = { type: "header", block_id: "head", text: { type: "plain_text", text: truncate(live.name, 150) } };
  let room = MAX_MODAL_BLOCKS - 2 - live.status.length;
  const shown: unknown[][] = [];
  for (const entry of live.entries.slice(-LIVE_MESSAGES).reverse()) {
    if (entry.blocks.length > room) break;
    room -= entry.blocks.length;
    shown.unshift(entry.blocks);
  }
  return {
    type: "modal",
    callback_id: LIVE_VIEW,
    notify_on_close: true,
    title: { type: "plain_text", text: "Live conversation" },
    submit: { type: "plain_text", text: "Send" },
    close: { type: "plain_text", text: "Close" },
    blocks: [head, ...shown.flat(), ...live.status, box],
  };
}

/** The message a click came from, in a live conversation the entry its block names. */
const clickedAt = (body: any): MessageRef => {
  if (body.view?.callback_id !== LIVE_VIEW) return clickedMessage(body);
  const entry = String(body.actions?.[0]?.block_id ?? "").split("~")[0] ?? "";
  return { channel: LIVE, id: `${String(body.view.id)}:${entry.slice(1)}` };
};

/** The blocks and inputs of the message a click came from, by their own block ids: in a live conversation, the clicked entry's alone. */
function clickedBlocks(body: any): { blocks: any[]; values: Record<string, any> } {
  if (body.view?.callback_id !== LIVE_VIEW) return { blocks: body.message?.blocks ?? [], values: body.state?.values ?? {} };
  const prefix = `${String(body.actions?.[0]?.block_id ?? "").split("~")[0]}~`;
  const own = (id: unknown) => (String(id).startsWith(prefix) ? String(id).slice(prefix.length) : undefined);
  return {
    blocks: (body.view.blocks ?? []).filter((b: any) => own(b.block_id) !== undefined).map((b: any) => ({ ...b, block_id: own(b.block_id) })),
    values: Object.fromEntries(Object.entries<any>(body.view.state?.values ?? {}).flatMap(([id, v]) => (own(id) === undefined ? [] : [[own(id), v]]))),
  };
}

/** Each work state's mark and word, read at a glance (quiet-slack design). */
const WORK_STATE: Record<WorkState, { mark: string; word: string }> = {
  in_progress: { mark: ":large_green_circle:", word: "In Progress" },
  waiting_on_you: { mark: ":red_circle:", word: "Blocked" },
  error: { mark: ":warning:", word: "Error" },
  delivered: { mark: ":white_check_mark:", word: "Delivered" },
  abandoned: { mark: ":white_circle:", word: "Abandoned" },
};

/** A work's name as a link to its ticket when it has one, then its title. */
const workName = (w: { name: string; title: string | null; link: string | null }): string => {
  const name = escapeMrkdwn(truncate(w.name, 150));
  const linked = w.link === null ? `*${name}*` : `<${w.link}|${name}>`;
  return w.title === null ? linked : `${linked} · ${escapeMrkdwn(truncate(w.title, 150))}`;
};

/** The most actions a status message lists; each takes one of Slack's 50 blocks. */
const MAX_CARD_ACTIONS = 10;
/** The progress bar's length. */
const BAR = 10;

function workCardMessage(card: WorkCard): Rendered {
  const { mark, word } = WORK_STATE[card.state];
  const { done, total } = card.progress;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const filled = Math.round((percent / 100) * BAR);
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: `${mark} *${word}*   ${workName(card)}` } }];
  if (card.actions.some((a) => a.item.answered === undefined)) blocks.push({ type: "section", text: { type: "mrkdwn", text: "*Waiting on you*" } });
  card.actions.slice(0, MAX_CARD_ACTIONS).forEach((a, i) => {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(`• ${markdownToMrkdwn(a.title)}`, MAX_TEXT) }, accessory: { type: "button", action_id: ACTION.action, text: { type: "plain_text", text: "Open" }, value: String(i) } });
    if (a.item.answered !== undefined) blocks.push(answeredLine(a.item.answered));
  });
  const more = card.actions.length - MAX_CARD_ACTIONS;
  if (more > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `and ${more} more` }] });
  blocks.push({ type: "section", text: { type: "mrkdwn", text: `${"▰".repeat(filled)}${"▱".repeat(BAR - filled)}  *${percent}%*  ${escapeMrkdwn(card.stage)}` } });
  if (card.pullRequests.length > 0) {
    const prs = card.pullRequests.map((p) => `<${p.url}|${escapeMrkdwn(p.label)}> ${escapeMrkdwn(p.state)}`).join("\n");
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(`*Pull requests*\n${prs}`, MAX_TEXT) } });
  }
  if (card.latest !== null) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Latest: ${escapeMrkdwn(truncate(card.latest.text, 500))} · ${when(card.latest.at)}` }] });
  const details = { type: "button", action_id: ACTION.activity, text: { type: "plain_text", text: "Details" }, value: card.workKey };
  blocks.push({ type: "actions", elements: card.dive === null ? [details] : [diveButton(card.dive), details] });
  const title = card.title === null ? card.name : `${card.name} ${card.title}`;
  return { text: `${word}: ${title}, ${percent}% done`, blocks };
}

/** A blocker question's options as buttons; a click on a message or in an action's dialog reaches `onDmButtonClicked`. */
const optionButtons = (options: DmButton[]): unknown => ({
  type: "actions",
  elements: options.slice(0, 25).map((o) => ({ type: "button", action_id: `${DM_BUTTON}${o.action}`, text: { type: "plain_text", text: truncate(o.label, 75) }, value: o.value, ...(o.style === undefined ? {} : { style: o.style }) })),
});

/** The line an answered blocker shows in place of its buttons. */
const answeredLine = (a: NonNullable<BlockerItem["answered"]>): unknown => ({
  type: "context",
  elements: [{ type: "mrkdwn", text: truncate(`_Answered: “${escapeMrkdwn(a.words)}”. ${a.delivered ? "Waiting for the session." : "Passing it on…"}_`, MAX_TEXT) }],
});

/** One action's dialog: what to do and why, then how to do it here: the question's options, Dive in for a session's prompt, or words to send the session. */
export function renderAction(view: ActionView): unknown {
  const { kind, item } = view.action;
  const blocks: unknown[] = [
    { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(truncate(view.name, 2000)) }] },
    { type: "section", text: { type: "mrkdwn", text: truncate(markdownToMrkdwn(item.actions), MAX_TEXT) } },
  ];
  if (item.why !== null) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: truncate(markdownToMrkdwn(item.why), MAX_TEXT) }] });
  if (item.question !== null) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(markdownToMrkdwn(item.question.text), MAX_TEXT) } });
    if (item.answered === undefined && item.question.options.length > 0) blocks.push(optionButtons(item.question.options));
  }
  if (item.answered !== undefined) blocks.push(answeredLine(item.answered));
  if (kind === "request" && view.dive !== null) blocks.push({ type: "actions", elements: [diveButton(view.dive)] });
  const reply = kind === "need" && item.answered === undefined;
  if (reply)
    blocks.push({ type: "input", block_id: ACTION.actionReply, label: { type: "plain_text", text: "Tell the session" }, element: { type: "plain_text_input", action_id: ACTION.actionReply, multiline: true } });
  return {
    type: "modal",
    callback_id: ACTION_DIALOG,
    private_metadata: JSON.stringify({ ...view.at, workKey: view.workKey, ...(view.action.openedAt === undefined ? {} : { openedAt: view.action.openedAt }) }),
    title: { type: "plain_text", text: "Action needed" },
    close: { type: "plain_text", text: "Close" },
    ...(reply ? { submit: { type: "plain_text", text: "Send" } } : {}),
    blocks,
  };
}

/** The most blockers one reply lists; Slack caps a message at 50 blocks and each takes up to four. */
const MAX_BLOCKERS = 10;

/** Each criterion's and task's status as a mark. */
const STATUS_MARK: Record<string, string> = {
  passed: ":white_check_mark:",
  done: ":white_check_mark:",
  failed: ":x:",
  skipped_by_owner: ":fast_forward:",
  building: ":hammer_and_wrench:",
  verifying: ":mag:",
  pending: ":white_circle:",
};

/** A titled list of things with their status, as sections within Slack's limit on a section's text. */
const statusList = (title: string, rows: { text: string; status: string }[]): unknown[] => {
  const lines = rows.map((r) => `${STATUS_MARK[r.status] ?? ""} ${escapeMrkdwn(r.text)} _${r.status.replaceAll("_", " ")}_`);
  return splitText(`*${title}*\n${lines.length === 0 ? "None yet." : lines.join("\n")}`, MAX_TEXT).map((text) => ({ type: "section", text: { type: "mrkdwn", text } }));
};

/** A build's Details dialog: its criteria and tasks with their status, then its activity, newest first, within Slack's 100 blocks. */
export function renderActivity(view: ActivityView): unknown {
  const items = [...view.items].sort((a, b) => b.at - a.at);
  const blocks: unknown[] = [
    { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(truncate(view.name, 2000)) }] },
    ...statusList("Completion criteria", view.criteria),
    ...statusList("Tasks", view.tasks.map((t) => ({ text: t.title, status: t.state }))),
    { type: "section", text: { type: "mrkdwn", text: "*Activity*" } },
  ];
  const room = MAX_MODAL_BLOCKS - blocks.length;
  const shown = items.slice(0, items.length > room ? room - 1 : items.length);
  for (const item of shown) {
    const link = item.link === null ? "" : `\n<${item.link}|Open>`;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(`${when(item.at)}\n${escapeMrkdwn(item.text)}${link}`, MAX_TEXT) } });
  }
  if (items.length === 0) blocks.push({ type: "section", text: { type: "mrkdwn", text: "Nothing yet." } });
  const earlier = items.length - shown.length;
  if (earlier > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `and ${earlier} earlier` }] });
  return { type: "modal", title: { type: "plain_text", text: "Details" }, close: { type: "plain_text", text: "Close" }, blocks };
}

/** Slack's cap on a dialog's blocks. */
const MAX_MODAL_BLOCKS = 100;

function blockersMessage(message: Extract<ChatMessage, { kind: "blockers" }>): Rendered {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: `<@${message.mention}> *${escapeMrkdwn(message.name)}* stopped and needs you:` } }];
  // A blocker's actions are often a numbered list, so a lone blocker gets no number of its own.
  const several = message.blockers.length > 1;
  message.blockers.slice(0, MAX_BLOCKERS).forEach((b, i) => {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(several ? `*Blocker ${i + 1}*\n${markdownToMrkdwn(b.actions)}` : markdownToMrkdwn(b.actions), MAX_TEXT) } });
    if (b.why !== null) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: truncate(markdownToMrkdwn(b.why), MAX_TEXT) }] });
    if (b.question !== null) blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(markdownToMrkdwn(b.question.text), MAX_TEXT) } });
    if (message.closed === undefined && b.answered !== undefined) blocks.push(answeredLine(b.answered));
    else if (message.closed === undefined && b.question !== null && b.question.options.length > 0)
      blocks.push(optionButtons(b.question.options));
  });
  const left = message.blockers.length - MAX_BLOCKERS;
  if (left > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `and ${left} more` }] });
  if (message.closed !== undefined) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `_${escapeMrkdwn(message.closed)}_` }] });
  return { text: `${message.name} stopped and needs you`, blocks };
}

/**
 * Open thread: a link to the thread under a build's status message. Slack's link to a root opens its
 * thread only with the thread's own parameters, as `linkTo` adds them.
 */
const threadButton = (at: MessageRef, workspace: string): Record<string, unknown> => ({
  type: "button",
  action_id: ACTION.openThread,
  text: { type: "plain_text", text: "Open thread" },
  url: `${workspace}archives/${at.channel}/p${at.id.replace(".", "")}?thread_ts=${at.id}&cid=${at.channel}`,
});

/** A build on the dashboard: its status message's blocks, with Open thread beside its buttons, else its one-line row. */
function overviewBuild(b: Overview["groups"][number]["builds"][number], workspace: string): unknown[] {
  const { row, card } = b;
  if (card === null || row.thread === null) {
    const line: Record<string, unknown> = { type: "section", text: { type: "mrkdwn", text: `${WORK_STATE[row.state].mark} ${workName(row)}\n${escapeMrkdwn(row.progress)} · moved ${ago(row.movedAt)}` } };
    if (row.thread !== null) line["accessory"] = threadButton(row.thread, workspace);
    return [line];
  }
  const at = row.thread;
  const blocks = (workCardMessage(card).blocks ?? []) as any[];
  const last = blocks.length - 1;
  return blocks.map((block, i) => ({
    ...block,
    block_id: `${at.channel}/${at.id}~${i}`,
    ...(i === last ? { elements: [...block.elements, threadButton(at, workspace)] } : {}),
  }));
}

/** The dashboard: the time and counts, then each project's builds in progress as their status messages, within Slack's 100 blocks. */
function renderOverview(o: Overview, workspace: string): unknown {
  const counts = `${WORK_STATE.waiting_on_you.mark} *${o.counts.needsYou}* need you     ${WORK_STATE.in_progress.mark} *${o.counts.inProgress}* in progress     ${WORK_STATE.delivered.mark} *${o.counts.delivered}* delivered in the last 24 hours`;
  const blocks: unknown[] = [
    { type: "context", elements: [{ type: "mrkdwn", text: when(o.at) }] },
    { type: "section", text: { type: "mrkdwn", text: counts } },
  ];
  let shown = 0;
  let builds = 0;
  for (const g of o.groups) builds += g.builds.length;
  // Each project starts with its name and each build with a divider; the "more" line keeps one of Slack's 100 blocks.
  fill: for (const g of o.groups)
    for (const [i, b] of g.builds.entries()) {
      const head = i === 0 ? [{ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*${escapeMrkdwn(g.project)}*` } }] : [{ type: "divider" }];
      const drawn = [...head, ...overviewBuild(b, workspace)];
      if (blocks.length + drawn.length > MAX_MODAL_BLOCKS - 1) break fill;
      blocks.push(...drawn);
      shown++;
    }
  const more = o.more + builds - shown;
  if (more > 0) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `and ${more} more` }] });
  return { type: "modal", callback_id: OVERVIEW_VIEW, notify_on_close: true, title: { type: "plain_text", text: "Work overview" }, close: { type: "plain_text", text: "Close" }, blocks };
}

/** One Slack message's limit on its blocks' JSON, kept under the 40,000 characters Slack takes. */
const CATCH_UP_CHARS = 36_000;
/** Blocks for the messages, with one left for the count line. */
const CATCH_UP_BLOCKS = MAX_BLOCKS - 2;

/**
 * A catch-up as one message: the count of older messages left out, then each message in order,
 * typed ones quoted. The oldest are dropped into the count until it fits one Slack message (design §8).
 */
function catchUpMessage(omitted: number, messages: readonly CatchUpMessage[]): Rendered {
  const sections = messages.map((m) => {
    const text =
      m.kind === "reply"
        ? markdownToMrkdwn(m.text)
        : `*${CATCH_UP_FROM[m.from]}:*\n${markdownToMrkdwn(m.text).split("\n").map((line) => `> ${line}`).join("\n")}`;
    return { type: "section", text: { type: "mrkdwn", text: truncate(text, MAX_TEXT) } };
  });
  let kept = sections.slice(-CATCH_UP_BLOCKS);
  while (kept.length > 1 && JSON.stringify(kept).length > CATCH_UP_CHARS) kept = kept.slice(1);
  const left = omitted + sections.length - kept.length;
  const head = left > 0 ? `Recap of the session so far, ${left} older ${left === 1 ? "message" : "messages"} omitted` : "Recap of the session so far";
  return { text: head, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: head }] }, ...kept] };
}

/** A request nobody can answer any more: why, with no buttons (design §8). */
function closedRequest(reason: string): Rendered {
  return { text: reason, blocks: [{ type: "section", text: { type: "mrkdwn", text: `:no_entry_sign: ${escapeMrkdwn(reason)}` } }] };
}

function permissionMessage(message: Extract<ChatMessage, { kind: "permission" }>): Rendered[] {
  const ask = `:raised_hand: *${escapeMrkdwn(message.tool)}* needs approval\n${truncate(escapeMrkdwn(message.detail), MAX_TEXT - 200)}`;
  const tail = message.answered
    ? { type: "context", elements: [{ type: "mrkdwn", text: `${message.answered.allow ? ":white_check_mark: Allowed" : ":no_entry: Denied"} by ${answerer(message.answered.by)}` }] }
    : {
        type: "actions",
        elements: [
          { type: "button", action_id: ACTION.allow, style: "primary", text: { type: "plain_text", text: "Allow" }, value: message.requestId },
          { type: "button", action_id: ACTION.deny, style: "danger", text: { type: "plain_text", text: "Deny" }, value: message.requestId },
        ],
      };
  return [{ text: `${message.tool} needs approval`, blocks: [{ type: "section", text: { type: "mrkdwn", text: ask } }, tail] }];
}

function questionBlocks(message: Extract<ChatMessage, { kind: "question" }>): unknown[] {
  const blocks: unknown[] = [];
  message.questions.forEach((q, index) => {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `:question: *${escapeMrkdwn(q.header)}* · ${escapeMrkdwn(q.question)}` } });
    const answered = message.answered?.answers[q.question];
    if (message.answered?.clarify === true) return;
    if (message.answered) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `:white_check_mark: ${escapeMrkdwn(answered ?? "no answer")} (${answerer(message.answered.by)})` }] });
      return;
    }
    // The question's own text rides in each value, since the rendered text comes back escaped.
    const value = (label: string) => JSON.stringify({ r: message.requestId, q: index, l: label, t: q.question });
    if (q.multiSelect) {
      blocks.push({
        type: "actions",
        block_id: `q${index}`,
        elements: [
          {
            type: "checkboxes",
            action_id: ACTION.choose,
            options: q.options.map((o) => ({ text: { type: "mrkdwn", text: escapeMrkdwn(o.label) }, description: { type: "mrkdwn", text: escapeMrkdwn(truncate(o.description, 75)) || " " }, value: value(o.label) })),
          },
        ],
      });
    } else {
      blocks.push({
        type: "actions",
        block_id: `q${index}`,
        // Slack refuses two elements with one action id in a block (GH-437).
        elements: q.options.map((o, i) => ({ type: "button", action_id: `${ACTION.answer}_${i}`, text: { type: "plain_text", text: truncate(o.label, 75) }, value: value(o.label) })),
      });
    }
  });
  if (message.answered?.clarify === true) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `:speech_balloon: Chat about this (${answerer(message.answered.by)})` }] });
  } else if (!message.answered) {
    // Claude Code's terminal offers Chat about this under every question too (GH-415).
    const chat = { type: "button", action_id: ACTION.clarify, text: { type: "plain_text", text: "Chat about this" }, value: message.requestId };
    const submit = { type: "button", action_id: ACTION.submit, style: "primary", text: { type: "plain_text", text: "Submit" }, value: message.requestId };
    blocks.push({ type: "actions", elements: message.questions.some((q) => q.multiSelect) ? [submit, chat] : [chat] });
  }
  return blocks;
}

/** The Slack messenger (design §8). It never logs a token, nor message text. */
export class SlackMessenger implements Messenger {
  private botUserId = "";
  private handlers: MessengerHandlers | undefined;
  /** Answers picked so far for each question request, by question text. */
  /** Redraws waiting for a submitted search's acknowledgement, by view id. */
  private readonly afterAcks = new Map<string, () => void>();
  private readonly picked = new Map<string, { questions: Question[]; answers: Record<string, string> }>();
  private readonly api: MessengerApi;
  private readonly transport: MessengerTransport;
  private workspaceUrl = SLACK_HOME;
  private readonly options: SlackMessengerOptions;
  private dm: Promise<ChannelRef> | undefined;
  private scopeLogged = false;
  /** The open live conversations, by view id. */
  private readonly lives = new Map<string, Live>();
  /** Each open dashboard's view id, and what it shows. */
  private readonly overviews = new Map<string, Overview>();
  /** The messages and dialogs whose clicked buttons wait for the supervisor, so a second click is dropped. */
  private readonly pending = new Set<string>();
  login?: ChatLogin;

  constructor(api: MessengerApi, transport: MessengerTransport, options: SlackMessengerOptions = {}) {
    this.api = api;
    this.transport = transport;
    this.options = options;
  }

  async start(handlers: MessengerHandlers): Promise<{ botUserId: string; botHandle?: string }> {
    this.handlers = handlers;
    const me = await this.api.authTest();
    this.botUserId = me.userId;
    this.workspaceUrl = me.url ?? SLACK_HOME;
    await this.transport.start({
      envelope: (type, body) => this.onEnvelope(type, body),
      acked: (_type, body) => this.afterAck(body),
      connected: () => handlers.onConnected(),
      disconnected: () => handlers.onDisconnected(),
    });
    return { botUserId: this.botUserId, ...(me.handle ? { botHandle: me.handle } : {}) };
  }

  async stop(): Promise<void> {
    await this.transport.stop();
  }

  async unpin(at: MessageRef): Promise<void> {
    await this.api.pinsRemove(at.channel, at.id).catch((error) => {
      if (!(slackCode(error) === "no_pin" || GONE.has(slackCode(error)) || NOT_MEMBER.has(slackCode(error)))) throw error;
    });
  }

  async archiveChannel(channel: ChannelRef): Promise<void> {
    await this.api.conversationsArchive(channel.id).catch((error) => {
      if (!["already_archived", "channel_not_found", "not_in_channel"].includes(slackCode(error))) throw error;
    });
  }

  async linkTo(at: ThreadRef | MessageRef): Promise<string> {
    if (!("root" in at)) return this.api.permalink(at.channel, at.id);
    const link = await this.api.permalink(at.channel, at.root);
    // Slack's link to a root without replies opens only the conversation; its thread view needs
    // the thread's own parameters, which Slack adds itself once the root has a reply.
    if (link.includes("thread_ts=")) return link;
    const url = new URL(link);
    url.searchParams.set("thread_ts", at.root);
    url.searchParams.set("cid", at.channel);
    return url.toString();
  }

  async post(thread: ConversationRef, message: ChatMessage): Promise<MessageRef> {
    if (thread.channel === LIVE) return this.livePost(thread.root ?? "", renderMessage(message, this.workspaceUrl));
    let last: MessageRef | undefined;
    for (const part of renderMessage(message, this.workspaceUrl)) {
      const { ts: id } = await this.api.postMessage({ channel: thread.channel, ...inThread(thread), ...part });
      last = { channel: thread.channel, id };
    }
    // renderMessage always returns at least one part.
    return last ?? { channel: thread.channel, id: thread.root ?? "" };
  }

  async setStatus(thread: ConversationRef, status: StatusLine, at?: MessageRef, move = false): Promise<MessageRef> {
    if (thread.channel === LIVE) {
      const root = thread.root ?? "";
      const live = this.lives.get(root);
      if (live !== undefined) {
        live.status = statusBlocks(status).map((b: any, i) => ({ ...b, block_id: `status~${i}` }));
        await this.draw(root);
      }
      return { channel: LIVE, id: `${root}:status` };
    }
    const text = statusText(status);
    const blocks = statusBlocks(status);
    if (at && !move) {
      await this.api.update({ channel: at.channel, ts: at.id, text, blocks });
      return at;
    }
    if (at) await this.api.delete(at.channel, at.id).catch(() => {});
    const { ts: id } = await this.api.postMessage({ channel: thread.channel, ...inThread(thread), text, blocks });
    return { channel: thread.channel, id };
  }

  async update(at: MessageRef, message: ChatMessage): Promise<void> {
    if (at.channel === LIVE) return this.liveEdit(at, (entry) => (entry.blocks = liveBlocks(`e${entryOf(at)}`, renderMessage(message, this.workspaceUrl))));
    const [first] = renderMessage(message, this.workspaceUrl);
    if (first) await this.api.update({ channel: at.channel, ts: at.id, ...first });
    if (message.kind === "workCard") await this.redrawOverviews(at, message.card);
  }

  async delete(at: MessageRef): Promise<void> {
    if (at.channel === LIVE) {
      const live = this.lives.get(viewOf(at));
      if (live === undefined) return;
      live.entries = live.entries.filter((e) => e.id !== at.id);
      return this.draw(viewOf(at));
    }
    try {
      await this.api.delete(at.channel, at.id);
    } catch (error) {
      if (!GONE.has(slackCode(error)) && !NOT_MEMBER.has(slackCode(error))) throw error;
    }
  }

  async replies(thread: ThreadRef): Promise<{ at: MessageRef; byBot: boolean; text: string }[]> {
    let messages: SlackMessage[];
    try {
      messages = await this.api.replies(thread.channel, thread.root, 0);
    } catch (error) {
      // A thread whose root is gone has nothing left to read.
      if (GONE.has(slackCode(error)) || slackCode(error) === "thread_not_found") return [];
      throw error;
    }
    return messages.map((m) => ({ at: { channel: thread.channel, id: m.ts }, byBot: m.botId !== undefined || m.user === this.botUserId, text: slackToPlain(m.text, this.botUserId) }));
  }

  async markUndelivered(at: MessageRef, thread: ConversationRef, reason: string): Promise<void> {
    if (at.channel === LIVE) return this.liveMark(at, `:x: Not delivered: ${escapeMrkdwn(reason)}`);
    await this.api.reactionsAdd(at.channel, at.id, "x");
    await this.api.postMessage({ channel: thread.channel, ...inThread(thread), text: `:x: Not delivered: ${reason}` });
  }

  async markReceived(at: MessageRef): Promise<void> {
    if (at.channel === LIVE) return this.liveMark(at, ":white_check_mark: Received");
    await this.api.reactionsAdd(at.channel, at.id, "white_check_mark");
  }

  async askTakeOver(to: ConversationRef, q: { sessionId: string; where: TakeOverWhere }): Promise<MessageRef> {
    const text = takeOverText(q.where);
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: [
          { type: "button", action_id: ACTION.takeoverConfirm, style: "danger", text: { type: "plain_text", text: "Stop it and send" }, value: q.sessionId },
          { type: "button", action_id: ACTION.takeoverCancel, text: { type: "plain_text", text: "Cancel" }, value: q.sessionId },
        ],
      },
    ];
    if (to.channel === LIVE) return this.livePost(to.root ?? "", [{ text, blocks }]);
    const { ts } = await this.api.postMessage({ channel: to.channel, ...inThread(to), text, blocks });
    return { channel: to.channel, id: ts };
  }

  async updateTakeOver(at: MessageRef, outcome: TakeOverOutcome): Promise<void> {
    const text = TAKE_OVER_OUTCOME[outcome];
    const blocks = [{ type: "section", text: { type: "mrkdwn", text } }];
    if (at.channel === LIVE) return this.liveEdit(at, (entry) => (entry.blocks = liveBlocks(`e${entryOf(at)}`, [{ text, blocks }])));
    await this.api.update({ channel: at.channel, ts: at.id, text, blocks });
  }

  async openLive(trigger: Trigger, live: { sessionId: string; name: string }, push: boolean): Promise<ThreadRef> {
    const state: Live = { ...live, entries: [], status: [], next: 0, box: 0, drawing: Promise.resolve() };
    const view = renderLive(state);
    const { id } = push ? await this.api.viewsPush(trigger.id, view) : await this.api.viewsOpen(trigger.id, view);
    this.lives.set(id, state);
    return { channel: LIVE, root: id };
  }

  async endLive(thread: ThreadRef): Promise<void> {
    this.lives.delete(thread.root);
    const ended = { type: "modal", callback_id: LIVE_VIEW, title: { type: "plain_text", text: "Live conversation" }, close: { type: "plain_text", text: "Close" }, blocks: [{ type: "section", text: { type: "mrkdwn", text: LIVE_ENDED } }] };
    await this.api.viewsUpdate(thread.root, ended).catch((error) => {
      if (!VIEW_GONE.has(slackCode(error))) throw error;
    });
  }

  /** Adds a message to a live conversation and redraws it; one the owner closed takes nothing. */
  private async livePost(root: string, parts: Rendered[], mine?: string): Promise<MessageRef> {
    const live = this.lives.get(root);
    if (live === undefined) return { channel: LIVE, id: `${root}:closed` };
    const n = live.next++;
    const id = `${root}:${n}`;
    live.entries = [...live.entries, { id, blocks: liveBlocks(`e${n}`, parts), ...(mine === undefined ? {} : { mine }) }].slice(-LIVE_MESSAGES);
    await this.draw(root);
    return { channel: LIVE, id };
  }

  /** Changes one message of a live conversation and redraws it; a message no longer shown changes nothing. */
  private async liveEdit(at: MessageRef, change: (entry: LiveEntry) => void): Promise<void> {
    const entry = this.lives.get(viewOf(at))?.entries.find((e) => e.id === at.id);
    if (entry === undefined) return;
    change(entry);
    await this.draw(viewOf(at));
  }

  /** Marks the owner's message in a live conversation. */
  private liveMark(at: MessageRef, mark: string): Promise<void> {
    return this.liveEdit(at, (entry) => {
      if (entry.mine !== undefined) entry.blocks = liveBlocks(`e${entryOf(at)}`, mineBlocks(entry.mine, mark));
    });
  }

  /** Redraws a live conversation after the redraws before it; a view Slack no longer shows is closed. */
  private draw(root: string): Promise<void> {
    const live = this.lives.get(root);
    if (live === undefined) return Promise.resolve();
    const next = live.drawing.then(async () => {
      if (this.lives.get(root) !== live) return;
      try {
        await this.api.viewsUpdate(root, renderLive(live));
      } catch (error) {
        if (!VIEW_GONE.has(slackCode(error))) throw error;
        this.closeLive(root);
      }
    });
    live.drawing = next.catch(() => {});
    return next;
  }

  private closeLive(root: string): void {
    const live = this.lives.get(root);
    if (live === undefined) return;
    this.lives.delete(root);
    this.handlers?.onLiveClosed?.({ sessionId: live.sessionId, thread: { channel: LIVE, root } });
  }

  /** `/ob-status` or this machine's `/ob-status-<machine>`: the overview in a modal, opened before the acknowledgement since Slack takes it only within 3 seconds; else the note. */
  private async onStatusCommand(handlers: MessengerHandlers, body: any): Promise<unknown> {
    const reply: StatusReply = handlers.onStatusAsked({ person: { id: String(body.user_id ?? "") } });
    if ("note" in reply) return { response_type: "ephemeral", text: reply.note };
    await this.openOverview(reply.overview, String(body.trigger_id ?? ""));
    return undefined;
  }

  /** Open status dashboard, under the morning summary or a supervisor's answer: what `/ob-status` shows, with its note sent to the clicker alone. */
  private async onDashboardClicked(handlers: MessengerHandlers, person: PersonRef, channel: ChannelRef, triggerId: string): Promise<void> {
    const reply: StatusReply = handlers.onStatusAsked({ person });
    if ("note" in reply) await this.tellOnly(person, channel, reply.note);
    else await this.openOverview(reply.overview, triggerId);
  }

  /** The dashboard in a modal, kept to redraw while it is open. */
  private async openOverview(overview: Overview, triggerId: string): Promise<void> {
    const { id } = await this.api.viewsOpen(triggerId, renderOverview(overview, this.workspaceUrl));
    this.overviews.set(id, overview);
  }

  /** Redraws each open dashboard that shows the status message `at`, with its new card; a dashboard Slack no longer shows is forgotten. */
  private async redrawOverviews(at: MessageRef, card: WorkCard): Promise<void> {
    for (const [id, overview] of this.overviews) {
      const shows = (b: Overview["groups"][number]["builds"][number]) => b.card !== null && b.row.thread?.channel === at.channel && b.row.thread.id === at.id;
      if (!overview.groups.some((g) => g.builds.some(shows))) continue;
      const next = { ...overview, groups: overview.groups.map((g) => ({ ...g, builds: g.builds.map((b) => (shows(b) ? { ...b, card } : b)) })) };
      this.overviews.set(id, next);
      try {
        await this.api.viewsUpdate(id, renderOverview(next, this.workspaceUrl));
      } catch (error) {
        if (!VIEW_GONE.has(slackCode(error))) throw error;
        this.overviews.delete(id);
      }
    }
  }

  /** Send in a live conversation: the owner's message shows at once with a new, empty box, and goes on once Slack has the acknowledgement. */
  private onLiveSent(handlers: MessengerHandlers, body: any): unknown {
    const root = String(body.view?.id ?? "");
    const live = this.lives.get(root);
    const values: Record<string, any> = body.view?.state?.values ?? {};
    const boxId = live === undefined ? (Object.keys(values)[0] ?? "box0") : `box${live.box}`;
    if (live === undefined) return { response_action: "errors", errors: { [boxId]: LIVE_ENDED } };
    const typed = values[boxId]?.[ACTION.liveText]?.value;
    const text = typeof typed === "string" ? typed.trim() : "";
    if (text === "") return { response_action: "errors", errors: { [boxId]: "Type a message." } };
    const person = String(body.user?.id ?? "");
    if (this.options.owner !== undefined && person !== this.options.owner) return undefined;
    const n = live.next++;
    const id = `${root}:${n}`;
    live.entries = [...live.entries, { id, blocks: liveBlocks(`e${n}`, mineBlocks(text)), mine: text }].slice(-LIVE_MESSAGES);
    live.box++;
    const message: IncomingMessage = { thread: { channel: LIVE, root }, at: { channel: LIVE, id }, person: { id: person }, text, sentAt: Date.now() };
    this.afterAcks.set(root, () => handlers.onDirectMessage(message));
    return { response_action: "update", view: renderLive(live) };
  }

  async openSettings(trigger: Trigger, view: SettingsView): Promise<void> {
    await this.openOrPush(trigger, renderSettings(view));
  }

  async openActivity(trigger: Trigger, view: ActivityView): Promise<void> {
    await this.openOrPush(trigger, renderActivity(view));
  }

  private async openOrPush(trigger: Trigger, view: unknown): Promise<void> {
    if (trigger.inDialog === true) await this.api.viewsPush(trigger.id, view);
    else await this.api.viewsOpen(trigger.id, view);
  }

  /**
   * Swaps the clicked button's row for a line that the answer is being passed on, before the supervisor
   * works on it (GH-1135); the settle it returns writes what came of it there. Null for a place already pending.
   */
  private swapButtons(body: any, actionId: string): ((done: string | null) => Promise<void>) | null {
    const dialog = body.view?.callback_id === ACTION_DIALOG;
    const at = clickedMessage(body);
    const place = dialog ? `view ${String(body.view.id)}` : `${at.channel} ${at.id}`;
    if (this.pending.has(place)) return null;
    const blocks: any[] = (dialog ? body.view.blocks : body.message?.blocks) ?? [];
    const holds = (b: any) => b.type === "actions" && (b.elements ?? []).some((e: any) => e.action_id === actionId);
    if (!blocks.some(holds)) return async () => {};
    this.pending.add(place);
    const withLine = (text: string) => blocks.map((b) => (holds(b) ? { type: "context", elements: [{ type: "mrkdwn", text }] } : b));
    const write = (shown: any[], hash?: string) =>
      (dialog
        ? this.api.viewsUpdate(String(body.view.id), { ...Object.fromEntries(VIEW_FIELDS.filter((k) => k in body.view).map((k) => [k, body.view[k]])), blocks: shown }, hash)
        : this.api.update({ channel: at.channel, ts: at.id, text: String(body.message?.text ?? ""), blocks: shown })
      ).catch((error) => this.options.log?.(`couldn't update a clicked answer: ${error instanceof Error ? error.message : String(error)}`));
    const swapped = write(withLine("_Passing it on…_"), dialog ? String(body.view.hash) : undefined);
    return async (done) => {
      await swapped;
      this.pending.delete(place);
      await write(done === null ? blocks : withLine(done));
    };
  }

  async openAction(trigger: Trigger, view: ActionView): Promise<void> {
    await this.openOrPush(trigger, renderAction(view));
  }

  ownerDm(): Promise<ChannelRef> {
    const owner = this.options.owner;
    if (owner === undefined) return Promise.reject(new Error("the messenger has no owner to open direct messages with"));
    this.dm ??= this.api.openDm(owner).then(
      (id) => ({ id }),
      (error: unknown) => {
        // A failed open is tried again on the next call.
        this.dm = undefined;
        throw error;
      },
    );
    return this.dm;
  }

  async postDm(text: string, thread?: string, buttons?: DmButton[], mention?: PersonRef): Promise<MessageRef> {
    const channel = (await this.ownerDm()).id;
    const message: ChatMessage = { kind: "markdown", text, ...(buttons === undefined ? {} : { buttons }), ...(mention === undefined ? {} : { mention }) };
    if (thread === undefined) return this.post({ channel }, message);
    try {
      return await this.post({ channel, root: thread }, message);
    } catch (error) {
      // A reply under a root that is gone: the supervisor posts a new root (GH-961).
      const code = slackCode(error);
      if (THREAD_GONE.has(code)) throw new MessengerError("gone", code);
      throw error;
    }
  }

  setThreadStatus(thread: ThreadRef, status: string): Promise<void> {
    return this.assistantCall(() => this.api.assistantSetStatus(thread.channel, thread.root, status));
  }

  /**
   * An app started from kept tokens before `slack run` updated it lacks assistant:write: the status line is left
   * out, said once in the log, since the messages themselves need only chat:write and im:history.
   */
  private async assistantCall(call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (error) {
      if (slackCode(error) !== "missing_scope") throw error;
      if (this.scopeLogged) return;
      this.scopeLogged = true;
      this.options.log?.("Slack app lacks the assistant:write scope until the next start applies its settings; carrying on without thread status lines");
    }
  }

  async dmHistory(sinceMs: number, roots: string[]): Promise<IncomingMessage[]> {
    const channel = (await this.ownerDm()).id;
    const since = tsOf(sinceMs);
    const oldest = Number(since);
    const found = new Map<string, IncomingMessage>();
    const take = (m: SlackMessage, thread: ConversationRef) => {
      if (compareTs(m.ts, since) > 0 && this.fromOwner(m)) found.set(m.ts, this.incoming(thread, m.ts, m.user ?? "", m.text));
    };
    // One history read reaches back to the oldest root, so each root's newest reply is known and only threads
    // with a reply after `since` are read: conversations.replies allows about 50 calls a minute.
    const top = await this.api.history(channel, Math.min(oldest, ...roots.map(Number)));
    for (const m of top) take(m, { channel });
    const seen = new Map(top.map((m) => [m.ts, m]));
    const threads = new Set<string>();
    for (const root of roots) {
      const m = seen.get(root);
      // A root history didn't return, such as one past its first page, is read to be safe.
      if (m === undefined || (m.latestReply !== undefined && compareTs(m.latestReply, since) > 0)) threads.add(root);
    }
    for (const m of top)
      if ((m.replyCount ?? 0) > 0 && (m.latestReply === undefined || compareTs(m.latestReply, since) > 0)) threads.add(m.ts);
    for (const root of threads) {
      let replies: SlackMessage[];
      try {
        replies = await this.api.replies(channel, root, oldest);
      } catch (error) {
        // A root that was deleted has no replies to read.
        if (GONE.has(slackCode(error)) || slackCode(error) === "thread_not_found") continue;
        throw error;
      }
      for (const r of replies) if (r.ts !== root) take(r, { channel, root });
    }
    return [...found.values()].sort((a, b) => compareTs(a.at.id, b.at.id));
  }

  /** A person's own post, by the owner when the messenger knows who that is. */
  private fromOwner(m: SlackMessage): boolean {
    return this.byPerson(m) && (this.options.owner === undefined || m.user === this.options.owner);
  }

  /** Whether `channel` is the owner's direct messages with this bot and `person` is the owner; false when they can't be opened. */
  tellOnly(person: PersonRef, where: ChannelRef, text: string): Promise<void> {
    return this.api.postEphemeral(where.id, person.id, text);
  }

  /** A person's own post: not the bot's, and not a join, an edit or another notice Slack writes for them. */
  private byPerson(m: SlackMessage): boolean {
    const notice = m.subtype !== undefined && m.subtype !== "thread_broadcast";
    return m.user !== undefined && m.user !== this.botUserId && m.botId === undefined && !notice;
  }

  private incoming(thread: ConversationRef, at: string, person: string, text: string): IncomingMessage {
    // The session gets what the person wrote, not Slack's markup for it.
    return { thread, at: { channel: thread.channel, id: at }, person: { id: person }, text: slackToPlain(text, this.botUserId), sentAt: sentAt(at) };
  }

  private async onEnvelope(type: string, body: any): Promise<unknown> {
    const handlers = this.handlers;
    if (!handlers) return;
    if (type === "slash_commands" && String(body?.command ?? "").startsWith(STATUS_COMMAND)) return this.onStatusCommand(handlers, body);
    if (type === "interactive" && body?.view?.callback_id === LIVE_VIEW && body?.type === "view_submission") return this.onLiveSent(handlers, body);
    if (type === "interactive" && body?.view?.callback_id === LIVE_VIEW && body?.type === "view_closed") {
      this.closeLive(String(body.view.id ?? ""));
      return undefined;
    }
    if (type === "interactive" && body?.view?.callback_id === OVERVIEW_VIEW && body?.type === "view_closed") {
      this.overviews.delete(String(body.view.id ?? ""));
      return undefined;
    }
    if (type === "interactive" && body?.type === "view_submission" && body?.view?.callback_id === SETTINGS) {
      handlers.onSettingsSaved({ person: { id: String(body.user?.id ?? "") }, sessionId: String(body.view.private_metadata ?? ""), settings: savedSettings(body.view.state?.values ?? {}) });
      return undefined;
    }
    if (type === "interactive" && body?.type === "view_submission" && body?.view?.callback_id === ACTION_DIALOG) {
      const typed = body.view.state?.values?.[ACTION.actionReply]?.[ACTION.actionReply]?.value;
      const text = typeof typed === "string" ? typed.trim() : "";
      if (text === "") return { response_action: "errors", errors: { [ACTION.actionReply]: "Enter what to tell the session." } };
      handlers.onActionReplied?.({ person: { id: String(body.user?.id ?? "") }, ...dialogOf(body.view), text });
      return undefined;
    }
    if (type === "events_api") {
      const event = body?.event;
      // The owner opening the bot's direct messages: the agent view shows the manifest's suggested prompts itself,
      // and the supervisor answers only what the owner writes, so nothing is called.
      if (event?.type === "app_home_opened") return;
      // A person's direct message, at its top level or in a thread; edits, joins and the bot's own posts are not messages.
      if (event?.type !== "message" || (event.subtype !== undefined && event.subtype !== "thread_broadcast") || event.bot_id !== undefined) return;
      if (event.channel_type !== "im" || event.user === undefined || event.user === this.botUserId) return;
      const channel = String(event.channel);
      const thread = typeof event.thread_ts === "string" ? { channel, root: event.thread_ts } : { channel };
      const message = this.incoming(thread, String(event.ts), String(event.user), String(event.text ?? ""));
      // The owner's direct messages go to the supervisor (supervisor design, "Messenger"); anyone else's are not taken.
      if (this.options.owner === undefined || event.user === this.options.owner) handlers.onDirectMessage(message);
      return;
    }
    if (type !== "interactive" || body?.type !== "block_actions") return;
    const person = { id: String(body.user?.id ?? "") };
    const channel = { id: String(body.channel?.id ?? body.container?.channel_id ?? "") };
    // A dialog a click in a dialog opens goes on top of it.
    const trigger: Trigger = { id: String(body.trigger_id ?? ""), ...(body.view === undefined ? {} : { inDialog: true as const }) };
    for (const action of body.actions ?? []) {
      const value = String(action.value ?? "");
      const id = String(action.action_id ?? "");
      if (id.startsWith(DM_BUTTON)) {
        const settle = this.swapButtons(body, id);
        if (settle !== null) handlers.onDmButtonClicked({ person, action: id.slice(DM_BUTTON.length), value, at: clickedMessage(body), settle });
        continue;
      }
      switch (id.startsWith(`${ACTION.answer}_`) ? ACTION.answer : id) {
        case ACTION.dive:
          handlers.onDiveClicked?.({ person, sessionId: value, at: clickedMessage(body), trigger: { id: String(body.trigger_id ?? "") }, push: body.view !== undefined });
          break;
        case ACTION.activity:
          handlers.onActivityClicked?.({ person, workKey: value, trigger });
          break;
        case ACTION.action:
          handlers.onActionClicked?.({ person, at: clickedMessage(body), index: Number(value), trigger });
          break;
        case ACTION.settings:
          handlers.onSettingsClicked({ person, channel, sessionId: value, trigger });
          break;
        case ACTION.allow:
        case ACTION.deny:
          handlers.onRequestAnswer({ person, requestId: value, at: clickedAt(body), answer: { allow: action.action_id === ACTION.allow } });
          break;
        case ACTION.answer:
          this.pick(person, body, value);
          break;
        case ACTION.submit:
          this.submit(person, body, value);
          break;
        case ACTION.takeoverConfirm:
        case ACTION.takeoverCancel:
          handlers.onTakeOverAnswered({ person, sessionId: value, at: clickedMessage(body), confirm: id === ACTION.takeoverConfirm });
          break;
        case ACTION.dashboard:
          void this.onDashboardClicked(handlers, person, channel, String(body.trigger_id ?? "")).catch((error) => this.options.log?.(`couldn't open the status dashboard: ${error instanceof Error ? error.message : String(error)}`));
          break;
        case ACTION.clarify:
          this.picked.delete(value);
          handlers.onRequestAnswer({ person, requestId: value, at: clickedAt(body), answer: { clarify: true } });
          break;
      }
    }
  }

  /** Runs what a submission left for after Slack had the acknowledgement. */
  private afterAck(body: any): void {
    if (body?.type !== "view_submission") return;
    const id = String(body.view?.id ?? "");
    const next = this.afterAcks.get(id);
    this.afterAcks.delete(id);
    next?.();
  }

  /** The questions of a question message, read back from its buttons and checkboxes. */
  private questionsOf(body: any): Question[] {
    const questions: Question[] = [];
    for (const block of clickedBlocks(body).blocks) {
      const match = /^q(\d+)$/.exec(String(block.block_id ?? ""));
      if (!match) continue;
      const element = block.elements?.[0];
      const multiSelect = element?.type === "checkboxes";
      const values: string[] = multiSelect ? (element.options ?? []).map((o: any) => o.value) : (block.elements ?? []).map((e: any) => e.value);
      const parsed = values.map((v) => JSON.parse(v) as { q: number; l: string; t: string });
      questions[Number(match[1])] = { question: parsed[0]?.t ?? "", header: "", options: parsed.map((p) => ({ label: p.l, description: "" })), multiSelect };
    }
    return questions;
  }

  private pick(person: PersonRef, body: any, value: string): void {
    const choice = JSON.parse(value) as { r: string; q: number; l: string };
    const entry = this.picked.get(choice.r) ?? { questions: this.questionsOf(body), answers: {} };
    const question = entry.questions[choice.q];
    if (!question) return;
    entry.answers[question.question] = choice.l;
    this.picked.set(choice.r, entry);
    if (entry.questions.every((q) => q.multiSelect || entry.answers[q.question] !== undefined) && !entry.questions.some((q) => q.multiSelect)) {
      this.picked.delete(choice.r);
      this.handlers?.onRequestAnswer({ person, requestId: choice.r, at: clickedAt(body), answer: { answers: entry.answers } });
    }
  }

  private submit(person: PersonRef, body: any, requestId: string): void {
    const entry = this.picked.get(requestId) ?? { questions: this.questionsOf(body), answers: {} };
    // Checkbox picks arrive in the state of the message's blocks, not as actions.
    for (const [blockId, inputs] of Object.entries<any>(clickedBlocks(body).values)) {
      const match = /^q(\d+)$/.exec(blockId);
      const question = match ? entry.questions[Number(match[1])] : undefined;
      if (!question) continue;
      const selected = (inputs[ACTION.choose]?.selected_options ?? []).map((o: any) => (JSON.parse(o.value) as { l: string }).l);
      entry.answers[question.question] = selected.join(", ");
    }
    if (!entry.questions.every((q) => entry.answers[q.question] !== undefined)) {
      this.picked.set(requestId, entry);
      return;
    }
    this.picked.delete(requestId);
    this.handlers?.onRequestAnswer({ person, requestId, at: clickedAt(body), answer: { answers: entry.answers } });
  }
}
