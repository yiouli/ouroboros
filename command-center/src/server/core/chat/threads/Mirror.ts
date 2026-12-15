import type { CatchUpMessage, Messenger } from "@pixie/command-center-relay";
import { conversationOf, type Conversations, type ThreadRow } from "../ChatDb.ts";
import type { StatusLine } from "./StatusLine.ts";
import type { MirrorEntry } from "./transcriptEntries.ts";

/** Text typed outside the thread is shown cut to this many characters. */
const ELSEWHERE_CHARS = 500;

export type MirrorDeps = {
  messenger: Messenger;
  threads: Conversations;
  status: StatusLine;
  /** The session's transcript entries after a uuid, or all of them for null. */
  entriesAfter: (sessionId: string, uuid: string | null) => MirrorEntry[];
  /** Where a turn not from this thread came from: the web app when the runner ran it for the web app. */
  originOf: (sessionId: string) => "web" | "terminal";
  now?: () => number;
};

/**
 * The entries a conversation shows, each with when it was written: replies as they are, and text
 * typed elsewhere cut to 500 characters, labelling one the supervisor delivered as the supervisor's.
 * A message the conversation itself delivered is left out, as the conversation shows it already,
 * unless `fresh`: a new live conversation shows it as the owner's (GH-1111).
 */
export const postableOf = (
  entries: readonly MirrorEntry[],
  row: ThreadRow,
  threads: Conversations,
  originOf: (sessionId: string) => "web" | "terminal",
  now: number,
  fresh = false,
): { message: CatchUpMessage; at: number | undefined }[] =>
  entries.flatMap((entry): { message: CatchUpMessage; at: number | undefined }[] => {
    if (entry.kind === "reply")
      return [{ message: { kind: "reply", text: entry.text }, at: entry.at }];
    if (entry.kind === "other") return [];
    const by = threads.deliveredBy(row.session_id, entry.text, now);
    // The supervisor's delivery is shown as its message.
    if (by === "chat" && !fresh) return [];
    // A message written mid-turn, or sent by another session, is posted only when the supervisor or
    // the owner in the chat sent it (GH-717, SV-R66).
    if (entry.kind !== "user" && by !== "supervisor" && by !== "owner") return [];
    const text =
      entry.text.length > ELSEWHERE_CHARS
        ? `${entry.text.slice(0, ELSEWHERE_CHARS - 1)}…`
        : entry.text;
    const from =
      by === "supervisor"
        ? "supervisor"
        : by === "chat" || by === "owner"
          ? "you"
          : originOf(row.session_id);
    return [{ message: { kind: "elsewhere", text, from }, at: entry.at }];
  });

/**
 * Mirrors a session into each of its chat threads (design §11.2): each reply as the bot's message,
 * and text someone typed elsewhere marked as such, so the thread reads as the session does.
 */
export class Mirror {
  private readonly deps: MirrorDeps;
  /** One sync per thread at a time, so two changes never post the same entry twice. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(deps: MirrorDeps) {
    this.deps = deps;
  }

  /** The session's transcript changed: posts what each of its threads hasn't shown yet. */
  sessionChanged(sessionId: string): Promise<void> {
    return Promise.all(this.deps.threads.forSession(sessionId).map((row) => this.sync(row))).then(
      () => {},
    );
  }

  private sync(row: ThreadRow): Promise<void> {
    const key = `${row.session_id}/${row.person}`;
    const next = (this.queues.get(key) ?? Promise.resolve()).then(() => this.syncNow(row));
    this.queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  private async syncNow(stale: ThreadRow): Promise<void> {
    const row = this.deps.threads.get(stale.session_id, stale.person);
    if (row === null || row.pending_start) return;
    const entries = this.deps.entriesAfter(row.session_id, row.mirrored_entry);
    const last = entries.at(-1);
    if (last === undefined) return;
    const now = (this.deps.now ?? Date.now)();
    const postable = postableOf(entries, row, this.deps.threads, this.deps.originOf, now).map(
      (p) => p.message,
    );
    // Every message of a live burst posts, however many (design §11.2).
    const thread = conversationOf(row);
    for (const message of postable) await this.deps.messenger.post(thread, message);
    this.deps.threads.setMirrored(row.session_id, row.person, last.uuid);
    if (postable.length > 0) this.deps.status.posted(row);
  }
}
