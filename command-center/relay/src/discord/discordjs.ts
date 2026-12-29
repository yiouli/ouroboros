/* `DiscordApi` on discord.js, which keeps the gateway connection, reconnects it and waits out Discord's rate limits. */
import {
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIMessageTopLevelComponent,
  ButtonStyle,
  ChannelType,
  Client,
  ComponentType,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  type Interaction,
  type Message,
  MessageFlags,
  OverwriteType,
  type MessageMentionOptions,
  Partials,
  PermissionFlagsBits,
  type TopLevelComponent,
  TextInputStyle,
} from "discord.js";
import { type DiscordApi, DiscordApiError, type DiscordButton, type DiscordEvents, type DiscordInteraction, type DiscordMessage, type DiscordPost, type DiscordRow } from "./api.js";

/** Discord's error codes for a channel, message or interaction that is gone, and for one the bot may not reach. */
const GONE = new Set([10003, 10008, 10062]);
const NO_ACCESS = new Set([50001, 50013]);

/** Discord's error as the messenger reads it. */
function wrap(error: unknown): never {
  if (error instanceof DiscordAPIError) {
    const code = typeof error.code === "number" ? error.code : 0;
    if (GONE.has(code) || error.status === 404) throw new DiscordApiError("gone", error.message);
    if (NO_ACCESS.has(code) || error.status === 403) throw new DiscordApiError("no_access", error.message);
  }
  throw error;
}

const BUTTON_STYLE = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger } as const;

/** A post's rows as Discord's components. */
function components(rows: DiscordRow[] = []): APIActionRowComponent<APIComponentInMessageActionRow>[] {
  return rows.map((row) => ({
    type: ComponentType.ActionRow,
    components:
      "select" in row
        ? [
            {
              type: ComponentType.StringSelect,
              custom_id: row.select.id,
              placeholder: row.select.placeholder,
              min_values: row.select.min ?? 1,
              max_values: row.select.max ?? 1,
              options: row.select.options.map((o) => ({ label: o.label, value: o.value, ...(o.description === undefined ? {} : { description: o.description }), ...(o.picked === true ? { default: true } : {}) })),
            },
          ]
        : row.buttons.map((b) => ("url" in b ? { type: ComponentType.Button, style: ButtonStyle.Link, label: b.label, url: b.url } : { type: ComponentType.Button, style: BUTTON_STYLE[b.style], label: b.label, custom_id: b.id })),
  }));
}

/** A message's components read back as rows, so a clicked message can be redrawn. */
function rowsOf(message: { components: TopLevelComponent[] }): DiscordRow[] {
  const rows: DiscordRow[] = [];
  for (const top of message.components) {
    const json: APIMessageTopLevelComponent = top.toJSON();
    if (json.type !== ComponentType.ActionRow) continue;
    const buttons: DiscordButton[] = [];
    for (const c of json.components) {
      if (c.type === ComponentType.StringSelect) {
        rows.push({ select: { id: c.custom_id, placeholder: c.placeholder ?? "", options: c.options.map((o) => ({ label: o.label, value: o.value, ...(o.description === undefined ? {} : { description: o.description }) })), ...(c.min_values === undefined ? {} : { min: c.min_values }), ...(c.max_values === undefined ? {} : { max: c.max_values }) } });
      } else if (c.type === ComponentType.Button && c.style === ButtonStyle.Link) {
        buttons.push({ label: c.label ?? "", style: "secondary", url: c.url });
      } else if (c.type === ComponentType.Button && c.style !== ButtonStyle.Premium) {
        const style = c.style === ButtonStyle.Primary ? "primary" : c.style === ButtonStyle.Success ? "success" : c.style === ButtonStyle.Danger ? "danger" : "secondary";
        buttons.push({ label: c.label ?? "", style, id: c.custom_id });
      }
    }
    if (buttons.length > 0) rows.push({ buttons });
  }
  return rows;
}

/** Only the person a post names is notified; no other mention pings anyone. */
const mentions = (post: DiscordPost): MessageMentionOptions => (post.mention === undefined ? { parse: [] } : { users: [post.mention] });
/** Discord takes no empty message. */
const body = (post: DiscordPost) => ({ content: post.content === "" ? "​" : post.content, components: components(post.rows), allowedMentions: mentions(post) });

const messageOf = (m: Message): DiscordMessage => ({
  id: m.id,
  channelId: m.channelId,
  authorId: m.author.id,
  notPerson: m.author.bot || m.system,
  content: m.content,
  sentAt: m.createdTimestamp,
  hasThread: m.hasThread,
});

/** A thread's name from the message it starts on: its first line of words. */
const threadName = (content: string): string => {
  const line = content.replace(/<[@#!&:][^>]*>|[*_`>#~|[\]()]/g, "").split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line === "" ? "Thread" : line.slice(0, 90);
};

const byId = (a: DiscordMessage, b: DiscordMessage) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

export class DiscordJsApi implements DiscordApi {
  private readonly client: Client;

  constructor(
    private readonly token: string,
    readonly guildId: string,
  ) {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
      // A direct message's channel isn't cached until its first message.
      partials: [Partials.Channel],
    });
  }

  async login(events: DiscordEvents): Promise<{ botId: string; botName: string }> {
    const c = this.client;
    c.on(Events.ShardResume, () => events.connected());
    c.on(Events.ShardDisconnect, () => events.disconnected());
    c.on(Events.ShardReconnecting, () => events.disconnected());
    c.on(Events.MessageCreate, (m) => events.message({ ...messageOf(m), direct: m.channel.type === ChannelType.DM, ...(m.channel.isThread() && m.channel.parentId !== null ? { parentId: m.channel.parentId, privateThread: m.channel.type === ChannelType.PrivateThread } : {}) }));
    c.on(Events.InteractionCreate, (i) => {
      const wrapped = this.interaction(i);
      if (wrapped !== undefined) events.interaction(wrapped);
    });
    c.on(Events.ThreadDelete, (t) => events.threadClosed(t.id));
    c.on(Events.ThreadUpdate, (_before, after) => {
      if (after.archived === true) events.threadClosed(after.id);
    });
    const ready = new Promise<void>((resolve) => c.once(Events.ClientReady, () => resolve()));
    await c.login(this.token);
    await ready;
    events.connected();
    const me = c.user;
    if (me === null) throw new Error("Discord connected without naming the bot");
    return { botId: me.id, botName: me.username };
  }

  async destroy(): Promise<void> {
    await this.client.destroy();
  }

  async ownerChannel(name: string, owner: string): Promise<string> {
    const guild = await this.client.guilds.fetch(this.guildId).catch(wrap);
    const found = (await guild.channels.fetch()).find((ch) => ch !== null && ch.type === ChannelType.GuildText && ch.name === name);
    if (found) return found.id;
    const me = this.client.user?.id ?? "";
    const made = await guild.channels
      .create({
        name,
        type: ChannelType.GuildText,
        topic: "The command center's builds and its supervisor, seen only by you and the bot.",
        permissionOverwrites: [
          { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
          { id: owner, type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ReadMessageHistory] },
          {
            id: me,
            type: OverwriteType.Member,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.SendMessagesInThreads,
              PermissionFlagsBits.CreatePublicThreads,
              PermissionFlagsBits.CreatePrivateThreads,
              PermissionFlagsBits.ManageThreads,
              PermissionFlagsBits.ManageMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.AddReactions,
            ],
          },
        ],
      })
      .catch(wrap);
    return made.id;
  }

  async registerCommand(name: string, description: string): Promise<void> {
    const guild = await this.client.guilds.fetch(this.guildId).catch(wrap);
    await guild.commands.create({ name, description }).catch(wrap);
  }

  /** A channel or thread the bot can post in. */
  private async channel(id: string) {
    const ch = await this.client.channels.fetch(id).catch(wrap);
    if (ch === null || !ch.isSendable() || !("messages" in ch)) throw new DiscordApiError("gone", `channel ${id} is not one the bot posts in`);
    return ch;
  }

  async send(channel: string, post: DiscordPost): Promise<string> {
    const m = await (await this.channel(channel)).send(body(post)).catch(wrap);
    return m.id;
  }

  async edit(channel: string, id: string, post: DiscordPost): Promise<void> {
    await (await this.channel(channel)).messages.edit(id, body(post)).catch(wrap);
  }

  async remove(channel: string, id: string): Promise<void> {
    await (await this.channel(channel)).messages.delete(id).catch(wrap);
  }

  async react(channel: string, id: string, emoji: string): Promise<void> {
    await (await this.channel(channel)).messages.react(id, emoji).catch(wrap);
  }

  async unpin(channel: string, id: string): Promise<void> {
    await (await this.channel(channel)).messages.unpin(id).catch(wrap);
  }

  async thread(channel: string, root: string): Promise<void> {
    const existing = await this.client.channels.fetch(root).catch(() => null);
    if (existing !== null) return;
    const ch = await this.channel(channel);
    const message = await ch.messages.fetch(root).catch(wrap);
    // Two posts at once may both find no thread; the second start fails, and the thread the first made is there.
    await message.startThread({ name: threadName(message.content) }).catch(async (error: unknown) => {
      if ((await this.client.channels.fetch(root).catch(() => null)) === null) wrap(error);
    });
  }

  async privateThread(channel: string, name: string, member: string): Promise<string> {
    const ch = await this.client.channels.fetch(channel).catch(wrap);
    if (ch === null || ch.type !== ChannelType.GuildText) throw new DiscordApiError("gone", `channel ${channel} is not a text channel`);
    const thread = await ch.threads.create({ name, type: ChannelType.PrivateThread, invitable: false }).catch(wrap);
    await thread.members.add(member).catch(wrap);
    return thread.id;
  }

  async deleteChannel(id: string): Promise<void> {
    const ch = await this.client.channels.fetch(id).catch(wrap);
    if (ch !== null && "delete" in ch) await ch.delete().catch(wrap);
  }

  async message(channel: string, id: string): Promise<DiscordMessage> {
    return messageOf(await (await this.channel(channel)).messages.fetch(id).catch(wrap));
  }

  async messages(channel: string, after: string): Promise<DiscordMessage[]> {
    const ch = await this.channel(channel);
    const all: DiscordMessage[] = [];
    let from = after;
    for (;;) {
      const page = [...(await ch.messages.fetch({ after: from, limit: 100 }).catch(wrap)).values()].map(messageOf).sort(byId);
      all.push(...page);
      if (page.length < 100) return all;
      from = page.at(-1)?.id ?? from;
    }
  }

  async typing(channel: string): Promise<void> {
    await (await this.channel(channel)).sendTyping().catch(wrap);
  }

  /** A click, pick, pop-up or command as the messenger reads it, with Discord's ways to answer it; nothing for another kind. */
  private interaction(i: Interaction): DiscordInteraction | undefined {
    if (!(i.isChatInputCommand() || i.isButton() || i.isStringSelectMenu() || i.isModalSubmit())) return undefined;
    const kind = i.isChatInputCommand() ? "command" : i.isButton() ? "button" : i.isStringSelectMenu() ? "select" : "modal";
    const customId = i.isChatInputCommand() ? i.commandName : i.customId;
    const message = i.isChatInputCommand() ? null : i.message;
    const from = message?.interactionMetadata?.id;
    const reply = { flags: MessageFlags.Ephemeral } as const;
    return {
      id: i.id,
      kind,
      customId,
      values: i.isStringSelectMenu() ? i.values : [],
      fields: i.isModalSubmit() ? Object.fromEntries(i.fields.fields.map((f, id) => [id, "value" in f && typeof f.value === "string" ? f.value : ""])) : {},
      user: i.user.id,
      channelId: i.channelId ?? "",
      ...(message === null || message === undefined ? {} : { message: { id: message.id, channelId: message.channelId, content: message.content, rows: rowsOf(message), ...(from === undefined ? {} : { from }) } }),
      get answered() {
        return i.replied || i.deferred;
      },
      reply: async (post) => {
        if (i.isRepliable()) await i.reply({ ...body(post), ...reply }).catch(wrap);
      },
      update: async (post) => {
        if (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage())) await i.update(body(post)).catch(wrap);
      },
      deferUpdate: async () => {
        if (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage())) await i.deferUpdate().catch(wrap);
        else if (i.isRepliable()) await i.deferReply(reply).catch(wrap);
      },
      deferReply: async () => {
        if (i.isRepliable()) await i.deferReply(reply).catch(wrap);
      },
      editReply: async (post) => {
        if (i.isRepliable()) await i.editReply(body(post)).catch(wrap);
      },
      deleteReply: async () => {
        if (i.isRepliable()) await i.deleteReply().catch(wrap);
      },
      showModal: async (modal) => {
        if (!(i.isMessageComponent() || i.isChatInputCommand())) return;
        await i
          .showModal({
            custom_id: modal.id,
            title: modal.title,
            components: [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id: modal.field.id, label: modal.field.label, style: TextInputStyle.Paragraph, required: true }] }],
          })
          .catch(wrap);
      },
    };
  }
}
