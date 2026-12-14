import type {
  ChatMessage,
  ConversationRef,
  MessageRef,
  Messenger,
  PersonRef,
  Question,
  RequestAnswer,
} from "@pixie/command-center-relay";
import {
  conversationOf,
  type Conversations,
  type OpenRequest,
  type Requests,
  type ThreadRow,
} from "../ChatDb.ts";
import type { StatusLine } from "./StatusLine.ts";

/** A request a session's plugin opened, as the runner reports it. */
export type ThreadRequest =
  | { kind: "permission"; tool: string; input: unknown }
  | { kind: "question"; questions: Question[] };

const DETAIL_CHARS = 1500;

/** What an approval shows of a tool call: a command, a file, or the input as JSON. */
export const detailOf = (tool: string, input: unknown): string => {
  const record =
    typeof input === "object" && input !== null ? Object.fromEntries(Object.entries(input)) : {};
  const pick = (key: string) => (typeof record[key] === "string" ? record[key] : undefined);
  const text =
    pick("command") ??
    pick("file_path") ??
    pick("url") ??
    pick("pattern") ??
    JSON.stringify(input, null, 2);
  const shown = text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS - 1)}…` : text;
  return tool === "Bash" ? `\`\`\`\n${shown}\n\`\`\`` : shown;
};

/** A request as the message each thread shows. */
const messageOf = (requestId: string, request: ThreadRequest): OpenRequest["message"] =>
  request.kind === "permission"
    ? {
        kind: "permission",
        requestId,
        tool: request.tool,
        detail: detailOf(request.tool, request.input),
      }
    : { kind: "question", requestId, questions: request.questions };

const TURN_ENDED = "The session's turn ended before anyone answered.";
const GONE = "This request can no longer be answered.";

/** Replaces every copy of a request with why nobody can answer it (design §11.5). */
export const closeCopies = async (
  messenger: Messenger,
  entry: OpenRequest,
  reason: string,
): Promise<void> => {
  for (const at of entry.copies)
    await messenger.update(at, { ...entry.message, closed: { reason } });
};

/**
 * Approvals and questions in the chat threads (design §11.5): each request a session's turn opens
 * is posted in every thread of the session, an owner's Allow, Deny or pick answers the runner, and
 * every copy then shows who answered, as it does when the web app answers first. Each copy is
 * recorded in the chat database until the request closes, so one nobody can answer any more, after
 * its turn ended or the service stopped, says so instead of keeping buttons that do nothing.
 */
export class Approvals {
  private readonly messenger: Messenger;
  private readonly threads: Conversations;
  private readonly status: StatusLine;
  private readonly owners: readonly string[];
  private readonly answer: (requestId: string, answer: RequestAnswer) => boolean;
  private readonly requests: Requests;
  private readonly elsewhere: ((sessionId: string) => Promise<ConversationRef | null>) | undefined;
  /** The requests with a copy in their build's thread, so each build gets one copy. */
  private readonly inBuild = new Set<string>();

  constructor(deps: {
    messenger: Messenger;
    threads: Conversations;
    status: StatusLine;
    owners: readonly string[];
    /** The runner's answer; false when the request was answered or cancelled already. */
    answer: (requestId: string, answer: RequestAnswer) => boolean;
    requests: Requests;
    /**
     * The thread of the session's build in the owner's direct messages while the build is stopped on
     * blockers (quiet-slack design): each request gets a copy there, under the blockers reply. Null
     * otherwise.
     */
    elsewhere?: (sessionId: string) => Promise<ConversationRef | null>;
  }) {
    this.messenger = deps.messenger;
    this.threads = deps.threads;
    this.status = deps.status;
    this.owners = deps.owners;
    this.answer = deps.answer;
    this.requests = deps.requests;
    this.elsewhere = deps.elsewhere;
  }

  /** Posts a new request in each of the session's threads. */
  async requested(e: {
    sessionId: string;
    requestId: string;
    request: ThreadRequest;
  }): Promise<void> {
    const rows = this.threads.forSession(e.sessionId);
    const message = messageOf(e.requestId, e.request);
    // Recorded even with no thread to post in yet: copyToBuilds posts it once its build is known.
    this.requests.open(e.requestId, e.sessionId, message, Date.now());
    for (const row of rows) {
      const at = await this.messenger.post(conversationOf(row), message);
      this.requests.addCopy(e.requestId, at);
      this.status.posted(row);
    }
    await this.copyToBuild(e.requestId, e.sessionId, message);
    await this.status.changed(e.sessionId);
  }

  /**
   * Copies each open request into its build's thread once the build is stopped on blockers, after
   * each snapshot's reports: the blockers reply comes first, the card right under it.
   */
  async copyToBuilds(): Promise<void> {
    for (const r of this.requests.all())
      await this.copyToBuild(r.request_id, r.session_id, r.message);
  }

  private async copyToBuild(
    requestId: string,
    sessionId: string,
    message: OpenRequest["message"],
  ): Promise<void> {
    if (this.inBuild.has(requestId)) return;
    // A build's thread that can't be found leaves the request to the session's own threads.
    const build = (await this.elsewhere?.(sessionId).catch(() => null)) ?? null;
    if (build === null) return;
    this.inBuild.add(requestId);
    this.requests.addCopy(requestId, await this.messenger.post(build, message));
  }

  /** Whether the session waits on a request the owner can answer. */
  open(sessionId: string): boolean {
    return this.requests.all().some((r) => r.session_id === sessionId);
  }

  /**
   * The owner's words typed under a session's open request (GH-1017): an open question takes them as
   * its answer; an open permission is denied, so the caller passes the words on to the session.
   */
  async typed(
    sessionId: string,
    text: string,
    person: PersonRef,
  ): Promise<"answered" | "denied" | "none"> {
    const open = this.requests.all().find((r) => r.session_id === sessionId);
    if (open === undefined) return "none";
    const answer: RequestAnswer =
      open.message.kind === "question"
        ? { answers: Object.fromEntries(open.message.questions.map((q) => [q.question, text])) }
        : { allow: false };
    const taken = await this.answered({
      person,
      requestId: open.request_id,
      at: { channel: "", id: "" },
      answer,
    });
    if (!taken) return "none";
    return open.message.kind === "question" ? "answered" : "denied";
  }

  /**
   * A thread that opened while requests were waiting gets its own copy of each (design §11.1), so an
   * owner who comes from the dashboard's needs approval can answer there.
   */
  async copyWaiting(
    row: ThreadRow,
    waiting: readonly { requestId: string; request: ThreadRequest }[],
  ): Promise<void> {
    for (const { requestId, request } of waiting) {
      const message = messageOf(requestId, request);
      const record = this.requests.get(requestId);
      // Each person has one conversation with the bot, so a copy there is this thread's.
      if (record?.copies.some((copy) => copy.channel === row.channel) === true) continue;
      if (record === null) this.requests.open(requestId, row.session_id, message, Date.now());
      const at = await this.messenger.post(conversationOf(row), message);
      this.requests.addCopy(requestId, at);
      this.status.posted(row);
    }
  }

  /**
   * An owner's click: answers the runner, and on the first answer shows it on every copy. A click
   * the runner can't take closes what it was on: every copy, or, with no record of the request
   * (a copy posted just before a crash), the clicked message.
   */
  async answered(e: {
    person: PersonRef;
    requestId: string;
    at: MessageRef;
    answer: RequestAnswer;
  }): Promise<boolean> {
    if (!this.owners.includes(e.person.id)) return false;
    // Out of the database first: the runner reports the close while it takes the answer.
    const entry = this.requests.take(e.requestId);
    if (!this.answer(e.requestId, e.answer)) {
      if (entry !== null) await closeCopies(this.messenger, entry, GONE);
      else if (e.at.id !== "")
        await this.messenger.update(e.at, {
          kind: "permission",
          requestId: e.requestId,
          tool: "",
          detail: "",
          closed: { reason: GONE },
        });
      return false;
    }
    if (entry !== null) await this.show(entry, e.answer, `<@${e.person.id}>`);
    return true;
  }

  /** The runner closed a request: answered elsewhere (the web app), or cancelled with the turn. */
  async closed(e: { requestId: string; answer: RequestAnswer | null }): Promise<void> {
    const entry = this.requests.take(e.requestId);
    if (entry === null) return;
    if (e.answer === null) await closeCopies(this.messenger, entry, TURN_ENDED);
    else await this.show(entry, e.answer, "the web app");
  }

  private async show(entry: OpenRequest, answer: RequestAnswer, by: string): Promise<void> {
    const message: ChatMessage =
      entry.message.kind === "permission"
        ? { ...entry.message, answered: { allow: "allow" in answer && answer.allow, by } }
        : {
            ...entry.message,
            answered:
              "clarify" in answer
                ? { answers: {}, by, clarify: true }
                : { answers: "answers" in answer ? answer.answers : {}, by },
          };
    for (const at of entry.copies) await this.messenger.update(at, message);
    await this.status.changed(entry.session_id);
  }
}
