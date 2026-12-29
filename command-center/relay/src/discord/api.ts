/* The slice of Discord the Discord messenger uses (docs/discord-chat/design.md, "Discord's side"). `DiscordJsApi`
   implements it with discord.js; the messenger's tests use a fake. */

/** A button: one that reaches the bot carries `id`, a link button `url`. */
export type DiscordButton = { label: string; style: "primary" | "secondary" | "success" | "danger" } & ({ id: string } | { url: string });
/** A select menu; `max` above 1 lets the person pick several. */
export type DiscordSelect = { id: string; placeholder: string; options: { label: string; value: string; description?: string; picked?: boolean }[]; min?: number; max?: number };
/** One row under a message: up to five buttons, or one select menu. */
export type DiscordRow = { buttons: DiscordButton[] } | { select: DiscordSelect };
/** A message's content and rows; `mention` is the one person it notifies, if any. */
export type DiscordPost = { content: string; rows?: DiscordRow[]; mention?: string };

/** A message as the messenger reads it. */
export interface DiscordMessage {
  id: string;
  channelId: string;
  authorId: string;
  /** Posted by a bot, or by Discord itself, such as a thread's start notice: never a person's words. */
  notPerson: boolean;
  content: string;
  sentAt: number;
  /** The thread started on this message, whose id is the message's own. */
  hasThread: boolean;
}

/** Discord's answer to a call the messenger reads: a message or channel that is gone, or one the bot can't reach. */
export class DiscordApiError extends Error {
  readonly kind: "gone" | "no_access" | "other";
  constructor(kind: "gone" | "no_access" | "other", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** A click, a menu pick, a pop-up's submission or `/ob-status`, with the ways Discord lets the bot answer it. */
export interface DiscordInteraction {
  id: string;
  kind: "button" | "select" | "modal" | "command";
  /** The clicked component's or the pop-up's id, or the command's name. */
  customId: string;
  /** A select menu's picks. */
  values: string[];
  /** A pop-up's text fields, by id. */
  fields: Record<string, string>;
  user: string;
  channelId: string;
  /** The message the clicked component is on; `from` is the interaction whose reply it is, for a reply only one person sees. */
  message?: { id: string; channelId: string; content: string; rows: DiscordRow[]; from?: string };
  /** Answers with a message only `user` sees. */
  reply(post: DiscordPost): Promise<void>;
  /** Answers by editing the message the component is on. */
  update(post: DiscordPost): Promise<void>;
  /** Answers with nothing to show yet; the message the component is on stays as it is. */
  deferUpdate(): Promise<void>;
  /** Answers with a message only `user` sees that says the bot is working, which `editReply` fills in. */
  deferReply(): Promise<void>;
  /** Edits this interaction's answer: the message it replied with, or the message it updated. */
  editReply(post: DiscordPost): Promise<void>;
  /** Removes a reply only `user` sees. */
  deleteReply(): Promise<void>;
  /** Answers with a pop-up of one text field. */
  showModal(modal: { id: string; title: string; field: { id: string; label: string } }): Promise<void>;
  /** Whether the interaction has been answered, as Discord needs within 3 seconds. */
  readonly answered: boolean;
}

export interface DiscordEvents {
  connected(): void;
  disconnected(): void;
  /** A person's message in the server or in a direct message to the bot; `parentId` is a thread's channel. */
  message(m: DiscordMessage & { direct: boolean; parentId?: string; privateThread?: boolean }): void;
  interaction(i: DiscordInteraction): void;
  /** A thread was deleted or archived. */
  threadClosed(id: string): void;
}

export interface DiscordApi {
  /** Connects to Discord's gateway and says who the bot is. */
  login(events: DiscordEvents): Promise<{ botId: string; botName: string }>;
  destroy(): Promise<void>;
  /** The text channel named `name` in the server, made when missing, that only `owner` and the bot can see. */
  ownerChannel(name: string, owner: string): Promise<string>;
  /** Registers a slash command in the server. */
  registerCommand(name: string, description: string): Promise<void>;
  /** Posts in a channel or thread, and returns the message's id. */
  send(channel: string, post: DiscordPost): Promise<string>;
  edit(channel: string, id: string, post: DiscordPost): Promise<void>;
  remove(channel: string, id: string): Promise<void>;
  react(channel: string, id: string, emoji: string): Promise<void>;
  unpin(channel: string, id: string): Promise<void>;
  /** The thread on message `root` of `channel`, started when it has none; its id is `root`. */
  thread(channel: string, root: string): Promise<void>;
  /** A private thread in `channel` that `member` is added to; returns its id. */
  privateThread(channel: string, name: string, member: string): Promise<string>;
  deleteChannel(id: string): Promise<void>;
  /** One message. */
  message(channel: string, id: string): Promise<DiscordMessage>;
  /** A channel's or thread's messages after the message or time id `after`, oldest first. */
  messages(channel: string, after: string): Promise<DiscordMessage[]>;
  /** Shows the bot as typing in a channel or thread for a few seconds. */
  typing(channel: string): Promise<void>;
  /** The server's id, for links. */
  readonly guildId: string;
}

/** Discord's ids count milliseconds from its epoch, 2015-01-01: the smallest id of a message sent after `ms`. */
export const idAfter = (ms: number): string => {
  const id = BigInt(Math.max(0, Math.floor(ms) - 1_420_070_400_000)) << 22n;
  return String(id === 0n ? 0n : id - 1n);
};
