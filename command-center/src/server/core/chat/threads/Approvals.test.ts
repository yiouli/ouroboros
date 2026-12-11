import { describe, expect, it, vi } from "vitest";
import { Requests } from "../ChatDb.ts";
import { Approvals, type ThreadRequest } from "./Approvals.ts";
import { OWNER, threadWorld } from "./testWorld.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const AT = { channel: `D${OWNER.id}`, id: "8.0" };

const BUILD = { channel: `D${OWNER.id}`, root: "50.0" };

const setup = (
  elsewhere?: (sessionId: string) => Promise<{ channel: string; root: string } | null>,
) => {
  const world = threadWorld();
  for (const person of [OWNER.id, "U0SECOND"]) {
    world.threads.insert({
      session_id: S1,
      person,
      channel: `D${person}`,
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
    });
  }
  let open = true;
  const answer = vi.fn(() => {
    const first = open;
    open = false;
    return first;
  });
  const requests = new Requests(world.db);
  const approvals = new Approvals({
    ...world,
    owners: [OWNER.id, "U0SECOND"],
    answer,
    requests,
    ...(elsewhere === undefined ? {} : { elsewhere }),
  });
  return { ...world, approvals, answer, requests };
};

describe("Approvals", () => {
  it("posts a request in every thread, and an owner's Allow answers the runner and updates every copy", async () => {
    const { approvals, messenger, answer } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "R1",
      request: { kind: "permission", tool: "Bash", input: { command: "pnpm db:migrate" } },
    });
    const copies = messenger.posts.filter((p) => p.message.kind === "permission");
    expect(copies).toHaveLength(2);
    expect(copies[0]?.message.kind === "permission" && copies[0].message.detail).toContain(
      "pnpm db:migrate",
    );

    expect(
      await approvals.answered({ person: OWNER, requestId: "R1", at: AT, answer: { allow: true } }),
    ).toBe(true);
    expect(answer).toHaveBeenCalledWith("R1", { allow: true });
    for (const copy of messenger.posts.filter((p) => p.message.kind === "permission")) {
      expect(copy.message).toMatchObject({ answered: { allow: true, by: `<@${OWNER.id}>` } });
    }
    // The second owner's click comes too late: nothing more is answered.
    expect(
      await approvals.answered({
        person: { id: "U0SECOND" },
        requestId: "R1",
        at: AT,
        answer: { allow: false },
      }),
    ).toBe(false);
  });

  it("shows an answer from the web app on every copy, and a withdrawn request as withdrawn", async () => {
    const { approvals, messenger } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "R2",
      request: {
        kind: "question",
        questions: [{ question: "Which?", header: "Pick", options: [], multiSelect: false }],
      },
    });
    await approvals.closed({ requestId: "R2", answer: { answers: { "Which?": "A" } } });
    expect(
      messenger.posts
        .filter((p) => p.message.kind === "question")
        .every((p) => p.message.kind === "question" && p.message.answered?.by === "the web app"),
    ).toBe(true);

    await approvals.requested({
      sessionId: S1,
      requestId: "R3",
      request: { kind: "permission", tool: "Edit", input: { file_path: "/w/app/a.ts" } },
    });
    await approvals.closed({ requestId: "R3", answer: null });
    // GH-273: a request its turn's end closed says so on every copy, with no buttons left.
    const r3 = messenger.posts.filter(
      (p) => p.message.kind === "permission" && p.message.requestId === "R3",
    );
    expect(r3).toHaveLength(2);
    for (const copy of r3)
      expect(copy.message).toMatchObject({
        closed: { reason: "The session's turn ended before anyone answered." },
      });
  });

  it("shows an owner's Chat about this on every copy, and passes it to the runner (GH-415)", async () => {
    const { approvals, messenger, answer } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "R4",
      request: {
        kind: "question",
        questions: [{ question: "Which?", header: "Pick", options: [], multiSelect: false }],
      },
    });
    expect(
      await approvals.answered({
        person: OWNER,
        requestId: "R4",
        at: AT,
        answer: { clarify: true },
      }),
    ).toBe(true);
    expect(answer).toHaveBeenCalledWith("R4", { clarify: true });
    const copies = messenger.posts.filter((p) => p.message.kind === "question");
    expect(copies).toHaveLength(2);
    for (const copy of copies)
      expect(copy.message).toMatchObject({
        answered: { answers: {}, by: `<@${OWNER.id}>`, clarify: true },
      });
  });

  it("records each copy in the chat database until the request closes (GH-273)", async () => {
    const { approvals, requests } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "R5",
      request: { kind: "permission", tool: "Bash", input: { command: "ls" } },
    });
    expect(requests.all().map((r) => [r.request_id, r.copies.length])).toEqual([["R5", 2]]);
    await approvals.answered({ person: OWNER, requestId: "R5", at: AT, answer: { allow: true } });
    expect(requests.all()).toEqual([]);
  });

  it("closes a clicked request nobody holds any more, such as a copy posted just before a crash (GH-273)", async () => {
    const { messenger, threads, status, requests } = setup();
    // A new service: the runner has no such request and the database no row.
    const approvals = new Approvals({
      messenger,
      threads,
      status,
      requests,
      owners: [OWNER.id],
      answer: () => false,
    });
    const clicked = { channel: `D${OWNER.id}`, id: "9.0" };
    expect(
      await approvals.answered({
        person: OWNER,
        requestId: "GONE",
        at: clicked,
        answer: { allow: true },
      }),
    ).toBe(false);
    const update = messenger.calls.find((c) => c.method === "update");
    expect(update?.args[0]).toEqual(clicked);
    expect(update?.args[1]).toMatchObject({
      closed: { reason: "This request can no longer be answered." },
    });
  });

  it("refuses a click from someone who isn't an owner", async () => {
    const { approvals, answer } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "R4",
      request: { kind: "permission", tool: "Bash", input: { command: "ls" } },
    });
    expect(
      await approvals.answered({
        person: { id: "U0OTHER" },
        requestId: "R4",
        at: AT,
        answer: { allow: true },
      }),
    ).toBe(false);
    expect(answer).not.toHaveBeenCalled();
  });

  it("posts no second copy into a thread that already got the request (GH-273)", async () => {
    const { approvals, messenger, threads, requests } = setup();
    const request: ThreadRequest = { kind: "permission", tool: "Bash", input: { command: "ls" } };
    await approvals.requested({ sessionId: S1, requestId: "R1", request });
    const row = threads.get(S1, OWNER.id);
    if (row === null) throw new Error("no thread");
    await approvals.copyWaiting(row, [{ requestId: "R1", request }]);
    expect(messenger.posts.filter((p) => p.message.kind === "permission")).toHaveLength(2);
    expect(requests.get("R1")?.copies).toHaveLength(2);
  });

  it("copies a request into its stopped build's thread, under the blockers reply, and an answer there updates every copy (GH-1017, teeth)", async () => {
    const { approvals, messenger } = setup((id) => Promise.resolve(id === S1 ? BUILD : null));
    await approvals.requested({
      sessionId: S1,
      requestId: "R1",
      request: { kind: "permission", tool: "Bash", input: { command: "git push" } },
    });
    const inBuild = messenger.posts.filter(
      (p) => p.thread.channel === BUILD.channel && p.thread.root === BUILD.root,
    );
    expect(inBuild.map((p) => p.message.kind)).toEqual(["permission"]);
    await approvals.answered({
      person: OWNER,
      requestId: "R1",
      at: inBuild[0]?.at ?? AT,
      answer: { allow: true },
    });
    expect(messenger.posts.filter((p) => p.message.kind === "permission")).toHaveLength(3);
    for (const copy of messenger.posts.filter((p) => p.message.kind === "permission"))
      expect(copy.message).toMatchObject({ answered: { allow: true } });
  });

  it("posts the request in the session's threads when its build's thread can't be found", async () => {
    const { approvals, messenger } = setup(() =>
      Promise.reject(new Error("slack refused the root")),
    );
    await approvals.requested({
      sessionId: S1,
      requestId: "R1",
      request: { kind: "permission", tool: "Bash", input: { command: "git push" } },
    });
    expect(messenger.posts.filter((p) => p.message.kind === "permission")).toHaveLength(2);
  });

  it("copies a request into the build's thread once the build is stopped on it, and only once (GH-1017, teeth)", async () => {
    let build: { channel: string; root: string } | null = null;
    const { approvals, messenger } = setup(() => Promise.resolve(build));
    // Seen live: the session has no thread of its own, and the supervisor's first snapshot comes
    // after the build's first question.
    const S2 = "22222222-2222-4222-8222-222222222222";
    const question = {
      kind: "question" as const,
      questions: [{ question: "Red or bold?", header: "Overdue", options: [], multiSelect: false }],
    };
    await approvals.requested({ sessionId: S2, requestId: "Q1", request: question });
    expect(messenger.posts.filter((p) => p.message.kind === "question")).toHaveLength(0);
    build = BUILD;
    await approvals.copyToBuilds();
    await approvals.copyToBuilds();
    const copies = messenger.posts.filter((p) => p.message.kind === "question");
    expect(copies).toHaveLength(1);
    expect(copies[0]?.thread).toEqual(BUILD);
  });

  it("answers a session's open question with the owner's typed words, and denies an open permission (GH-1017)", async () => {
    const { approvals, answer } = setup();
    await approvals.requested({
      sessionId: S1,
      requestId: "Q1",
      request: {
        kind: "question",
        questions: [{ question: "Which database?", header: "DB", options: [], multiSelect: false }],
      },
    });
    expect(await approvals.typed(S1, "the staging one", OWNER)).toBe("answered");
    expect(answer).toHaveBeenLastCalledWith("Q1", {
      answers: { "Which database?": "the staging one" },
    });
    const second = setup();
    await second.approvals.requested({
      sessionId: S1,
      requestId: "P1",
      request: { kind: "permission", tool: "Bash", input: { command: "rm -rf build" } },
    });
    expect(await second.approvals.typed(S1, "don't delete it, move it aside", OWNER)).toBe(
      "denied",
    );
    expect(second.answer).toHaveBeenLastCalledWith("P1", { allow: false });
    expect(await second.approvals.typed(S1, "and carry on", OWNER)).toBe("none");
  });
});
