import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import type { Logger } from "../log.js";
import type { MessengerApi, MessengerTransport, SlackMessage } from "./messenger.js";

const toMessage = (m: any): SlackMessage => ({
  ts: String(m.ts),
  ...(m.user ? { user: String(m.user) } : {}),
  ...(m.bot_id ? { botId: String(m.bot_id) } : {}),
  text: String(m.text ?? ""),
  ...(m.thread_ts ? { threadTs: String(m.thread_ts) } : {}),
  ...(m.metadata ? { metadata: m.metadata } : {}),
  ...(typeof m.reply_count === "number" ? { replyCount: m.reply_count } : {}),
  ...(m.latest_reply ? { latestReply: String(m.latest_reply) } : {}),
  ...(m.subtype ? { subtype: String(m.subtype) } : {}),
});

/**
 * The messenger's Slack Web API calls over `@slack/web-api`, which waits out a `ratelimited` answer
 * for its Retry-After and retries.
 */
export class WebMessengerApi implements MessengerApi {
  private readonly client: WebClient;

  constructor(botToken: string) {
    this.client = new WebClient(botToken, { retryConfig: { retries: 5 } });
  }

  async authTest() {
    const r = await this.client.auth.test();
    return { userId: String(r.user_id), ...(r.user ? { handle: String(r.user) } : {}), ...(r.url ? { url: String(r.url) } : {}) };
  }

  async conversationsArchive(channel: string) {
    await this.client.conversations.archive({ channel });
  }

  async postMessage(args: Parameters<MessengerApi["postMessage"]>[0]) {
    const r = await this.client.chat.postMessage({ ...args, unfurl_links: false } as any);
    return { ts: String(r.ts) };
  }

  async update(args: Parameters<MessengerApi["update"]>[0]) {
    await this.client.chat.update(args as any);
  }

  async delete(channel: string, ts: string) {
    await this.client.chat.delete({ channel, ts });
  }

  async pinsRemove(channel: string, ts: string) {
    await this.client.pins.remove({ channel, timestamp: ts });
  }

  async history(channel: string, oldestSec: number) {
    const r = await this.client.conversations.history({ channel, oldest: String(oldestSec), limit: 200, include_all_metadata: true });
    return (r.messages ?? []).map(toMessage);
  }

  async replies(channel: string, root: string, oldestSec: number) {
    const r = await this.client.conversations.replies({ channel, ts: root, oldest: String(oldestSec), limit: 200 });
    return (r.messages ?? []).map(toMessage);
  }

  async reactionsAdd(channel: string, ts: string, name: string) {
    await this.client.reactions.add({ channel, timestamp: ts, name }).catch((e: any) => {
      if (e?.data?.error !== "already_reacted") throw e;
    });
  }

  async openDm(user: string) {
    const r = await this.client.conversations.open({ users: user });
    return String(r.channel?.id);
  }

  async permalink(channel: string, ts: string) {
    const r = await this.client.chat.getPermalink({ channel, message_ts: ts });
    return String(r.permalink);
  }

  async postEphemeral(channel: string, user: string, text: string) {
    await this.client.chat.postEphemeral({ channel, user, text });
  }

  async viewsOpen(triggerId: string, view: unknown) {
    const r = await this.client.views.open({ trigger_id: triggerId, view: view as any });
    return { id: String(r.view?.id), hash: String(r.view?.hash) };
  }

  async viewsPush(triggerId: string, view: unknown) {
    const r = await this.client.views.push({ trigger_id: triggerId, view: view as any });
    return { id: String(r.view?.id), hash: String(r.view?.hash) };
  }

  async viewsUpdate(viewId: string, view: unknown, hash?: string) {
    await this.client.views.update({ view_id: viewId, view: view as any, ...(hash === undefined ? {} : { hash }) });
  }

  async assistantSetStatus(channel: string, threadTs: string, status: string) {
    await this.client.assistant.threads.setStatus({ channel_id: channel, thread_ts: threadTs, status });
  }
}

/** Socket Mode, acking each envelope after the messenger handled it. */
export class SocketModeTransport implements MessengerTransport {
  private client: SocketModeClient | undefined;
  private readonly appToken: string;
  private readonly log: Logger;

  constructor(appToken: string, log: Logger) {
    this.appToken = appToken;
    this.log = log;
  }

  async start(on: Parameters<MessengerTransport["start"]>[0]): Promise<void> {
    const client = new SocketModeClient({ appToken: this.appToken, autoReconnectEnabled: true });
    this.client = client;
    client.on("slack_event", async ({ ack, type, body }: any) => {
      // A view submission's answer rides in the acknowledgement, so the browser stays open.
      let answer: unknown;
      try {
        answer = await on.envelope(type, body);
      } catch (err) {
        this.log.error("messenger envelope failed", { type, err });
      }
      await (answer === undefined ? ack() : ack(answer));
      on.acked?.(type, body);
    });
    client.on("connected", () => on.connected());
    // The socket closing is the outage's start; `reconnecting` only comes after the retry delay.
    client.on("close", () => on.disconnected());
    client.on("reconnecting", () => on.disconnected());
    client.on("disconnected", () => on.disconnected());
    await client.start();
  }

  async stop(): Promise<void> {
    await this.client?.disconnect();
  }
}
