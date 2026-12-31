import type { MirrorEntry } from "../chat/threads/transcriptEntries.ts";
import { errorText } from "./common.ts";
import type { Snapshot, WorkFacts } from "./Snapshot.ts";
import type { SupervisorDb } from "./SupervisorDb.ts";

/** What the supervisor sends a session as itself, such as a nudge: not the owner's words. */
const SUPERVISOR = "From the command center's supervisor";
/** How earlier releases opened the owner's words they passed on, still read in older transcripts. */
export const PASSING_ON = "From the command center's supervisor, passing on the owner's words";

/** One message of a build's conversation, as the z-project-manager skill reads it. */
export type ConversationMessage = {
  from: "owner" | "build";
  session: string;
  at: string | null;
  /** The owner's words the supervisor passed on from the chat, not typed in the session. */
  relayed: boolean;
  text: string;
};

/** The file the z-project-manager skill gets: a build's conversation since its last sync. */
export type Conversation = {
  work: string;
  since: string | null;
  until: string | null;
  messages: ConversationMessage[];
};

/**
 * The builds whose decisions are due a sync between two snapshots (GH-1017): a stage change, or a
 * pull request merged. A build first seen waits for its next stage change.
 */
export const syncsDue = (prev: Snapshot, next: Snapshot): string[] =>
  Object.values(next.work).flatMap((w) => {
    const was = prev.work[w.id];
    if (was === undefined) return [];
    const merged = w.pullRequests.some(
      (p) =>
        p.state === "merged" && was.pullRequests.find((q) => q.url === p.url)?.state !== "merged",
    );
    return was.stage !== w.stage || merged ? [w.id] : [];
  });

const iso = (at: number | undefined): string | null =>
  at === undefined ? null : new Date(at).toISOString();

/** A transcript entry as a message of the conversation; null for one that is neither side's words. */
const messageOf = (session: string, e: MirrorEntry): ConversationMessage | null => {
  if (e.kind === "other" || e.kind === "peer") return null;
  if (e.kind === "reply")
    return { from: "build", session, at: iso(e.at), relayed: false, text: e.text };
  if (e.text.startsWith(PASSING_ON)) {
    const start = e.text.indexOf("\n\n");
    const text = start < 0 ? e.text : e.text.slice(start + 2);
    return { from: "owner", session, at: iso(e.at), relayed: true, text };
  }
  if (e.text.startsWith(SUPERVISOR)) return null;
  return { from: "owner", session, at: iso(e.at), relayed: false, text: e.text };
};

/**
 * What the skill's run adds to its environment: `OB_OWNER_SESSIONS` names the build's sessions the
 * owner's words came into, so `ob context record` takes the owner's Slack replies the command
 * center passed into them as the owner's words (GH-63 in yiouli/ouroboros).
 */
export const ownerSessions = (conversation: Conversation): { OB_OWNER_SESSIONS: string } => ({
  OB_OWNER_SESSIONS: [
    ...new Set(conversation.messages.filter((m) => m.from === "owner").map((m) => m.session)),
  ].join(","),
});

/** The z-project-manager skill's last line once it pushed the decisions it found. */
export const RECORDED = "Decisions recorded.";
/** Its last line when the conversation held no decision to record. */
export const NOTHING = "No decisions to record.";

/**
 * Why a run's printed reply counts as failed, or null when the skill ended on `RECORDED` or
 * `NOTHING`: a run that exits 0 without recording what it found must not move the sync point on,
 * or those decisions are never recorded (GH-1017).
 */
export const runFailure = (reply: string): string | null => {
  const last = reply.trim().split("\n").at(-1)?.trim() ?? "";
  return last === RECORDED || last === NOTHING
    ? null
    : `the skill ended without recording: ${last.slice(0, 300) || "no reply"}`;
};

export type ProjectManagerDeps = {
  /** Where each session's sync point, the last transcript entry synced, is kept. */
  db: Pick<SupervisorDb, "syncPoint" | "setSyncPoint">;
  /** The session's transcript entries after `after`, or from the end of its transcript for null. */
  entries: (
    sessionId: string,
    after: string | null,
  ) => readonly MirrorEntry[] | Promise<readonly MirrorEntry[]>;
  /** Runs /ob:z-project-manager on the conversation in the project's folder; rejects when it fails. */
  run: (projectDir: string, conversation: Conversation) => Promise<void>;
  log: (msg: string) => void;
};

/**
 * The project manager (GH-1017): beside the supervisor, it reads the same snapshots and, when a
 * build changes stage or one of its pull requests merges, has the z-project-manager skill record
 * the decisions in the build's conversation since its last sync. Syncs run one at a time, and a
 * failed one is tried again from the same place at the next sync point.
 */
export class ProjectManager {
  private readonly deps: ProjectManagerDeps;
  private readonly queue: WorkFacts[] = [];
  private running: Promise<void> | null = null;

  constructor(deps: ProjectManagerDeps) {
    this.deps = deps;
  }

  observe(prev: Snapshot, next: Snapshot): void {
    for (const id of syncsDue(prev, next)) {
      const w = next.work[id];
      if (w !== undefined && !this.queue.some((q) => q.id === id)) this.queue.push(w);
    }
    this.running ??= this.drain().finally(() => {
      this.running = null;
    });
  }

  /** Resolves once every queued sync has run. */
  async idle(): Promise<void> {
    while (this.running !== null) await this.running;
  }

  private async drain(): Promise<void> {
    for (let w = this.queue.shift(); w !== undefined; w = this.queue.shift()) {
      try {
        await this.sync(w);
      } catch (error) {
        this.deps.log(`[ProjectManager] syncing ${w.ticket ?? w.id} failed: ${errorText(error)}`);
      }
    }
  }

  private async sync(w: WorkFacts): Promise<void> {
    const { db } = this.deps;
    const messages: ConversationMessage[] = [];
    const reached = new Map<string, string>();
    for (const session of w.sessions) {
      const entries = await this.deps.entries(session, db.syncPoint(session));
      const last = entries.at(-1);
      if (last !== undefined) reached.set(session, last.uuid);
      for (const e of entries) {
        const m = messageOf(session, e);
        if (m !== null) messages.push(m);
      }
    }
    if (messages.length > 0)
      await this.deps.run(w.projectDir, {
        work: w.id,
        since: messages[0]?.at ?? null,
        until: messages.at(-1)?.at ?? null,
        messages,
      });
    for (const [session, uuid] of reached) db.setSyncPoint(session, uuid);
  }
}
