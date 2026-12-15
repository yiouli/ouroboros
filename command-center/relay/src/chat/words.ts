/* What every messenger says, and the emoji it says it with (docs/discord-chat/design.md, "The shared interface"):
   each messenger lays these out in its own tool's form, so the two never word a thing differently. */
import type { BlockerItem, ElsewhereFrom, StatusLine, TakeOverOutcome, TakeOverWhere, WorkState } from "../messenger.js";

/** The emoji the messengers use, by Slack's name for each; Discord shows the character. */
export const EMOJI = {
  hourglass_flowing_sand: "⏳",
  speech_balloon: "💬",
  no_entry_sign: "🚫",
  raised_hand: "✋",
  warning: "⚠️",
  white_circle: "⚪",
  red_circle: "🔴",
  clock3: "🕒",
  large_green_circle: "🟢",
  white_check_mark: "✅",
  x: "❌",
  fast_forward: "⏩",
  hammer_and_wrench: "🛠️",
  mag: "🔍",
  no_entry: "⛔",
  question: "❓",
  robot_face: "🤖",
  bust_in_silhouette: "👤",
} as const;
export type Emoji = keyof typeof EMOJI;

/** A session's status line, as its emoji and words. */
export const STATUS_WORDS: Record<StatusLine["status"], { emoji: Emoji; text: string }> = {
  working: { emoji: "hourglass_flowing_sand", text: "Working" },
  needs_approval: { emoji: "raised_hand", text: "Needs approval" },
  waiting_for_input: { emoji: "speech_balloon", text: "Waiting for input" },
  usage_limit: { emoji: "no_entry_sign", text: "Usage limit: the Claude Code account on this machine hit its limit" },
  interrupted: { emoji: "warning", text: "Interrupted: the last turn was cut off" },
  idle: { emoji: "white_circle", text: "Idle" },
  disconnected: { emoji: "red_circle", text: "Disconnected: the command center is not running" },
  queued: { emoji: "clock3", text: "Queued: every session slot is busy" },
  restarting: { emoji: "clock3", text: "Waiting: the session restarts with its new settings when this turn ends" },
  renaming: { emoji: "clock3", text: "Waiting: the session is being renamed" },
  taking_over: { emoji: "clock3", text: "Taking the session over from the other process that runs it" },
  awaiting_takeover: { emoji: "clock3", text: "Waiting for your answer: the session is mid-turn in another process" },
};

/** A status line's words after its emoji, with the time each messenger writes in its own form. */
export const statusWords = (s: StatusLine, time: (ms: number) => string): string =>
  s.status === "usage_limit" && s.resetsAt != null
    ? `${STATUS_WORDS[s.status].text} · resets ${time(s.resetsAt)}`
    : `${STATUS_WORDS[s.status].text} · since ${time(s.since)}`;

/** The take-over question's warning (design "Session channels", Another process runs it). */
export const takeOverText = (where: TakeOverWhere): string =>
  `This session is running ${where === "terminal" ? "in a terminal" : "in the background"}. Sending your message here stops the work in progress there and resumes the session in the command center. Some work might be lost.`;

export const TAKE_OVER_OUTCOME: Record<TakeOverOutcome, string> = {
  taken_over: "Stopped the session where it was running; it continues here.",
  cancelled: "Not sent: the session keeps running where it is.",
  failed: "The session couldn't be taken over.",
  expired: "This question has expired.",
};

/** The label over text the session got from outside its conversation. */
export const ELSEWHERE_LABEL: Record<ElsewhereFrom, string> = { terminal: "Typed in the terminal", web: "Sent from the web app", supervisor: "Supervisor", you: "You" };
/** The same, inside a catch-up. */
export const CATCH_UP_FROM: Record<ElsewhereFrom, string> = { terminal: "From the terminal", web: "From the web app", supervisor: "Supervisor", you: "You" };
export const elsewhereEmoji = (from: ElsewhereFrom): Emoji => (from === "supervisor" ? "robot_face" : "bust_in_silhouette");

/** The first line of a catch-up. */
export const catchUpHead = (left: number): string =>
  left > 0 ? `Recap of the session so far, ${left} older ${left === 1 ? "message" : "messages"} omitted` : "Recap of the session so far";

/** Each work state's mark and word, read at a glance (quiet-slack design). */
export const WORK_STATE: Record<WorkState, { emoji: Emoji; word: string }> = {
  in_progress: { emoji: "large_green_circle", word: "In Progress" },
  waiting_on_you: { emoji: "red_circle", word: "Blocked" },
  error: { emoji: "warning", word: "Error" },
  delivered: { emoji: "white_check_mark", word: "Delivered" },
  abandoned: { emoji: "white_circle", word: "Abandoned" },
};

/** Each criterion's and task's status as a mark. */
export const STATUS_MARK: Record<string, Emoji> = {
  passed: "white_check_mark",
  done: "white_check_mark",
  failed: "x",
  skipped_by_owner: "fast_forward",
  building: "hammer_and_wrench",
  verifying: "mag",
  pending: "white_circle",
};

/** The progress bar's length. */
const BAR = 10;
/** A build's progress as a percentage and a bar of ten marks. */
export function progressOf(p: { done: number; total: number }): { percent: number; bar: string } {
  const percent = p.total === 0 ? 0 : Math.round((p.done / p.total) * 100);
  const filled = Math.round((percent / 100) * BAR);
  return { percent, bar: `${"▰".repeat(filled)}${"▱".repeat(BAR - filled)}` };
}

/** The line an answered blocker shows in place of its buttons, before the tool's markup. */
export const answeredWords = (a: NonNullable<BlockerItem["answered"]>): { words: string; after: string } => ({
  words: a.words,
  after: a.delivered ? "Waiting for the session." : PASSING_ON,
});

/** What a clicked answer's row says while the supervisor passes it on (GH-1135). */
export const PASSING_ON = "Passing it on…";

/** What an ended live conversation says. */
export const LIVE_ENDED = "This live conversation ended. Click Dive in to open it again.";
/** A live conversation shows this many of its newest messages (GH-1111). */
export const LIVE_MESSAGES = 20;

/** The Settings dialog's menu value for the operator's own default. */
export const DEFAULT = "default";
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Every permission mode the chat offers; bypassing permissions is never one (design B.17). */
export const CHAT_MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk"];
export const MODE_LABELS: Record<string, string> = {
  default: "Default",
  acceptEdits: "Accept edits",
  plan: "Plan",
  auto: "Auto",
  dontAsk: "Don't ask",
  bypassPermissions: "Bypass permissions",
};

/** The Settings dialog's three menus as values to offer and the current pick, never offering bypass unless it is current. */
export function settingsMenus(view: { current: { model: string | null; effort: string | null; permissionMode: string | null }; models: string[] }) {
  const { current } = view;
  const mode = current.permissionMode ?? DEFAULT;
  const model = current.model ?? DEFAULT;
  return {
    model: { values: [DEFAULT, ...view.models, ...(view.models.includes(model) || model === DEFAULT ? [] : [model])], current: model },
    effort: { values: [DEFAULT, ...EFFORTS], current: current.effort ?? DEFAULT },
    mode: { values: mode === "bypassPermissions" ? [...CHAT_MODES, mode] : CHAT_MODES, current: mode },
  };
}

/** A status line's model, effort and mode, as one line of plain words. */
export const settingsLine = (s: { model: string | null; effort: string | null; permissionMode: string | null; editable: boolean }): string =>
  `Model ${s.model ?? DEFAULT} · Effort ${s.editable ? (s.effort ?? DEFAULT) : "the terminal's own"} · Mode ${s.permissionMode ?? DEFAULT}`;

export const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Splits text into chunks a tool takes, at a line break when one is near. */
export function splitText(text: string, max: number): string[] {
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
