/* Slack's edit of a status line the launcher marks disconnected (chat/stopped.ts). */
import type { MarkStopped } from "../chat/stopped.js";
import { statusText } from "./messenger.js";

/** Updates one Slack message; the launcher passes chat.update with the bot token. */
export type UpdateMessage = (a: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<void>;

/** Sets a status line to disconnected, since now, with Slack's chat.update. */
export const slackMarkStopped =
  (update: UpdateMessage, now = Date.now): MarkStopped =>
  async (line) => {
    const text = statusText({ status: "disconnected", since: now() });
    await update({ channel: line.channel, ts: line.id, text, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text }] }] });
  };
