/* Discord's edit of a status line the launcher marks disconnected (chat/stopped.ts), through Discord's REST API alone. */
import { REST, Routes } from "discord.js";
import type { MarkStopped } from "../chat/stopped.js";
import { statusText } from "./messenger.js";

/** The REST call that edits one message; the launcher passes one made with the bot token. */
export type EditMessage = (channel: string, id: string, body: { content: string; components: never[] }) => Promise<void>;

/** Edits a message with the bot token. */
export const discordEditMessage =
  (botToken: string): EditMessage =>
  async (channel, id, body) => {
    await new REST().setToken(botToken).patch(Routes.channelMessage(channel, id), { body });
  };

/** Sets a status line to disconnected, since now; a line in a thread carries the thread's id before its own. */
export const discordMarkStopped =
  (edit: EditMessage, now = Date.now): MarkStopped =>
  async (line) => {
    const [thread, id] = line.id.includes("/") ? line.id.split("/") : [line.channel, line.id];
    await edit(thread ?? line.channel, id ?? line.id, { content: statusText({ status: "disconnected", since: now() }), components: [] });
  };
