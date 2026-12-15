import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkCard } from "@pixie/command-center-relay";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agentRoutes, type AgentToolsDeps } from "./AgentTools.ts";
import { ABANDON_WORDS, OwnerThreads, SUPERVISOR_ASKS, SUPERVISOR_TELLS } from "./OwnerThreads.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";
import type { SessionFacts, Snapshot, WorkFacts } from "./Snapshot.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const T0 = new Date(2026, 11, 9, 14, 5).getTime();
const ROOT = "1765289100.000100";
const AGENT = "agent-session";
const TOKEN = "agent-token";

const session = (over: Partial<SessionFacts> = {}): SessionFacts => ({
  id: "s1",
  projectDir: "/work/app",
  projectName: "app",
  folder: "/work/app",
  title: "Supervisor build",
  status: "working",
  process: "command_center",
  processStartedAt: T0,
  processSeenAt: T0,
  lastEntryAt: T0,
  lastMessage: null,
  usageResetsAt: null,
  firstRunAt: T0,
  workId: "w1",
  ...over,
});

const work = (over: Partial<WorkFacts> = {}): WorkFacts => ({
  id: "w1",
  projectDir: "/work/app",
  ticket: "GH-717",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  updatedAt: T0,
  sessions: ["s1"],
  ticketView: null,
  ticketReadAt: null,
  ticketReadFor: null,
  pullRequests: [],
  trackerError: null,
  readyPrs: [],
  prsRead: true,
  ...over,
  reached: over.reached ?? over.stage ?? "building",
});

const snapshot: Snapshot = {
  at: T0,
  sessions: { s1: session() },
  work: {
    w1: work(),
    w9: work({ id: "w9", ticket: "GH-600", stage: "delivered", sessions: [] }),
  },
  obErrors: {},
};

const card: WorkCard = {
  workKey: "work:w1",
  state: "in_progress",
  name: "GH-717",
  title: null,
  link: null,
  stage: "Building",
  progress: { done: 4, total: 9 },
  actions: [],
  pullRequests: [],
  latest: null,
  dive: null,
};

const setup = (
  o: {
    busy?: { sessionId: string; dir: string }[];
    startResult?: { started: boolean; message?: string };
  } = {},
) => {
  const busy = o.busy ?? [];
  const startResult = o.startResult ?? { started: true };
  const updatesStarted: boolean[] = [];
  const messenger = new FakeMessenger();
  const db = SupervisorDb.open(
    join(mkdtempSync(join(tmpdir(), "cc-agent-tools-")), "supervisor.db"),
  );
  db.saveSnapshot(snapshot, () => T0);
  db.addAgentThread(ROOT, AGENT, T0);
  const sent: { sessionId: string; text: string }[] = [];
  const started: { dir: string; firstMessage: string }[] = [];
  const abandoned: string[] = [];
  const owner = new OwnerThreads({
    messenger,
    db,
    machine: "yol-desktop",
    log: () => {},
    now: () => T0,
    settings: () => DEFAULT_SETTINGS,
    owners: ["U0OWNER"],
    projects: () => [
      { name: "pixie-swe", dir: "/work/pixie-swe" },
      { name: "ouroboros", dir: "/work/ouroboros" },
    ],
    startSession: (s) => {
      started.push(s);
      return Promise.resolve({ sessionId: "new-session" });
    },
    abandon: (_dir, workId) => {
      abandoned.push(workId);
      return Promise.resolve();
    },
    runner: {
      send: (sessionId, text) => {
        sent.push({ sessionId, text });
        return Promise.resolve("sent");
      },
      inTurn: () => false,
      takeOver: () => Promise.resolve(),
      takeOverIdle: () => Promise.resolve("free"),
      state: () => ({ phase: "idle", origin: "chat", since: T0, startedAt: T0 }),
      resumeIdle: (_sessionId, opened) => {
        opened();
        return "resumed";
      },
      waitsFor: () => "slot",
    },
    peers: (sessionId, text) => {
      sent.push({ sessionId, text });
      return Promise.resolve(null);
    },
    delivered: () => {},
    askTakeOver: () => Promise.resolve(),
    entries: () => [{ kind: "reply", text: "Tests pass; opening the PR.", uuid: "u1", at: T0 }],
  });
  const deps: AgentToolsDeps = {
    owner,
    projects: () => [
      { name: "pixie-swe", dir: "/work/pixie-swe" },
      { name: "ouroboros", dir: "/work/ouroboros" },
    ],
    card: (key) => Promise.resolve(key === "work:w1" ? card : null),
    updates: {
      check: () => Promise.resolve('{"outdated":true,"plugin":{"installed":"aaa","latest":"bbb"}}'),
      start: (force) => {
        updatesStarted.push(force);
        return Promise.resolve(startResult);
      },
      busy: () => busy,
    },
    chatLogin: {
      ticket: () =>
        Promise.resolve(
          "Send `/slackauthticket T2` in any Slack message box within about 10 minutes and confirm it, then reply with the code Slack shows you.",
        ),
      code: (text) =>
        Promise.resolve(
          text === "GOOD" ? "Signed in. Pushed the app settings." : "That code wasn't accepted.",
        ),
    },
  };
  const app = agentRoutes({
    sessionOfToken: (token) => (token === TOKEN ? AGENT : token === "build-token" ? "s1" : null),
    host: () => ({ deps, rootOf: (sessionId) => db.agentRootOf(sessionId) }),
  });
  let id = 0;
  const rpc = async (method: string, params: object = {}, token = TOKEN) =>
    app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
  const call = async (name: string, args: object = {}) => {
    const res = await rpc("tools/call", { name, arguments: args });
    const body = z
      .object({
        result: z.object({
          content: z.array(z.object({ text: z.string() })),
          isError: z.boolean().optional(),
        }),
      })
      .parse(await res.json());
    return {
      text: body.result.content.map((c) => c.text).join("\n"),
      isError: body.result.isError === true,
    };
  };
  /** The direct messages posted, as text, thread root and buttons. */
  const dms = () =>
    messenger.posts.flatMap((p) =>
      p.message.kind === "markdown"
        ? [{ text: p.message.text, thread: p.thread.root, buttons: p.message.buttons }]
        : [],
    );
  return { db, messenger, sent, started, abandoned, updatesStarted, rpc, call, dms };
};

describe("the supervisor agent's tools (GH-1099)", () => {
  it("lists every tool to an agent session's token", async () => {
    const { rpc } = setup();
    const body = z
      .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
      .parse(await (await rpc("tools/list")).json());
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(
      [
        "abandon",
        "ask_choice",
        "check_updates",
        "update",
        "chat_login",
        "dive",
        "cancel_watch",
        "list_projects",
        "list_watches",
        "list_work",
        "reply",
        "read_thread",
        "ask_session",
        "send_to_session",
        "show_overview",
        "show_status",
        "start_session",
        "watch",
        "work_details",
      ].sort(),
    );
  });

  it("refuses a build session's token and an unknown one", async () => {
    const { rpc } = setup();
    expect((await rpc("tools/list", {}, "build-token")).status).toBe(401);
    expect((await rpc("tools/list", {}, "nope")).status).toBe(401);
  });

  it("answers initialize with its server name", async () => {
    const { rpc } = setup();
    const body = z
      .object({ result: z.object({ serverInfo: z.object({ name: z.string() }) }) })
      .parse(await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json());
    expect(body.result.serverInfo.name).toBe("supervisor");
  });

  it("posts a reply in the agent's own thread", async () => {
    const { call, dms } = setup();
    await call("reply", { text: "Two builds are going." });
    expect(dms()).toContainEqual(
      expect.objectContaining({ text: "Two builds are going.", thread: ROOT }),
    );
  });

  it("lists only the work in progress, each with its key", async () => {
    const { call } = setup();
    const { text } = await call("list_work");
    expect(text).toContain("work:w1");
    expect(text).toContain("GH-717");
    expect(text).not.toContain("GH-600");
  });

  it("gives a build's details, its session's last replies included, by ticket", async () => {
    const { call } = setup();
    const { text } = await call("work_details", { work: "GH-717" });
    expect(text).toContain("Tests pass; opening the PR.");
  });

  it("posts the Open status dashboard button in the agent's thread, not the overview", async () => {
    const { call, messenger } = setup();
    await call("show_overview");
    const posted = messenger.posts.at(-1);
    expect(posted?.thread.root).toBe(ROOT);
    expect(posted?.message).toEqual({ kind: "dashboard" });
  });

  it("posts a build's status card in the agent's thread", async () => {
    const { call, messenger } = setup();
    await call("show_status", { work: "GH-717" });
    expect(messenger.posts.map((p) => [p.thread.root, p.message])).toEqual([
      [ROOT, { kind: "workCard", card }],
    ]);
  });

  it("asks a question with one button per option", async () => {
    const { call, dms } = setup();
    await call("ask_choice", { question: "Which project?", options: ["pixie-swe", "ouroboros"] });
    const dm = dms().find((d) => d.text === "Which project?");
    expect(dm?.thread).toBe(ROOT);
    expect(dm?.buttons?.map((b) => [b.action, b.label])).toEqual([
      ["agent_choice", "pixie-swe"],
      ["agent_choice", "ouroboros"],
    ]);
  });

  it("reads its whole thread as Slack holds it, posts the agent was never handed included", async () => {
    const { call, messenger } = setup();
    const channel = (await messenger.ownerDm()).id;
    const asked = "Uploads give up too early (GH-812). Option 1: more retries. Option 2: backoff.";
    const answer = "The session working on GH-717 answered:\n> Cap the backoff at 5 minutes.";
    messenger.incoming.push({
      thread: { channel },
      at: { channel, id: ROOT },
      person: { id: "U0OWNER" },
      text: asked,
      sentAt: T0,
    });
    await messenger.postDm(answer, ROOT);
    messenger.say({ channel, root: ROOT }, { id: "U0OWNER" }, "go with option 2");
    const { text, isError } = await call("read_thread");
    expect(isError).toBe(false);
    expect(JSON.parse(text)).toEqual([
      { from: "owner", text: asked },
      { from: "supervisor", text: answer },
      { from: "owner", text: "go with option 2" },
    ]);
  });

  it("starts a build in a named project, with /ob:build and the task as its first message", async () => {
    const { call, started, dms } = setup();
    const { text } = await call("start_session", {
      project: "ouroboros",
      kind: "build",
      task: "Fix the flaky login test",
    });
    expect(started).toEqual([
      { dir: "/work/ouroboros", firstMessage: "/ob:build Fix the flaky login test" },
    ]);
    expect(text).toContain("new-session");
    expect(
      dms().some(
        (d) => d.thread === ROOT && d.text.startsWith("I started a build in **ouroboros**"),
      ),
    ).toBe(true);
  });

  it("starts a plain session for work that isn't a build, with the task alone as its first message", async () => {
    const { call, started, dms } = setup();
    const { isError } = await call("start_session", {
      project: "ouroboros",
      kind: "session",
      task: "Run slack login and send me the ticket command",
    });
    expect(isError).toBe(false);
    expect(started).toEqual([
      { dir: "/work/ouroboros", firstMessage: "Run slack login and send me the ticket command" },
    ]);
    expect(
      dms().some(
        (d) => d.thread === ROOT && d.text.startsWith("I started a session in **ouroboros**"),
      ),
    ).toBe(true);
  });

  it("starts nothing when the agent doesn't say whether it is a build", async () => {
    const { call, started } = setup();
    const { isError } = await call("start_session", { project: "ouroboros", task: "x" });
    expect(isError).toBe(true);
    expect(started).toEqual([]);
  });

  it("starts nothing for a project it doesn't know", async () => {
    const { call, started } = setup();
    const { isError } = await call("start_session", {
      project: "nowhere",
      kind: "build",
      task: "x",
    });
    expect(started).toEqual([]);
    expect(isError).toBe(true);
  });

  it("posts a Dive in button for a build's session in the agent's thread", async () => {
    const { call, messenger } = setup();
    const { isError } = await call("dive", { work: "GH-717" });
    expect(isError).toBe(false);
    const post = messenger.posts.at(-1);
    expect(post?.thread.root).toBe(ROOT);
    expect(post?.message).toMatchObject({
      buttons: [{ action: "dive", label: "Dive in", value: "s1", dive: true }],
    });
  });

  it("asks the build's session the agent's own question, as the supervisor's, and takes no owner's words", async () => {
    const { call, sent } = setup();
    const asked = await call("ask_session", { work: "GH-717", question: "Why SQLite?" });
    expect(asked.isError).toBe(false);
    expect(sent).toEqual([
      {
        sessionId: "s1",
        text: `${SUPERVISOR_ASKS}:\n\nWhy SQLite?\n\nAnswer in one short paragraph, which the supervisor reads. Then carry on.`,
      },
    ]);
    expect((await call("ask_session", { work: "GH-717", words: "use us-west-2" })).isError).toBe(
      true,
    );
  });

  it("sends a build's session the agent's message, as the supervisor's for the owner, and says it was delivered", async () => {
    const { call, sent, dms } = setup();
    const told = await call("send_to_session", {
      work: "GH-717",
      message: "The owner wants the totals checked against the staging database.",
    });
    expect(told.isError).toBe(false);
    expect(sent).toEqual([
      {
        sessionId: "s1",
        text: `${SUPERVISOR_TELLS}:\n\nThe owner wants the totals checked against the staging database.`,
      },
    ]);
    expect(
      dms().some(
        (d) => d.thread === ROOT && d.text.startsWith("Delivered to the session working on"),
      ),
    ).toBe(true);
  });

  it("abandons a build with ob and tells its session to stop", async () => {
    const { call, abandoned, sent } = setup();
    await call("abandon", { work: "GH-717" });
    expect(abandoned).toEqual(["w1"]);
    expect(sent[0]?.text).toBe(ABANDON_WORDS);
  });

  it("watches a build for a point in its thread, lists it, and cancels only its own thread's watches", async () => {
    const { call, db } = setup();
    expect((await call("watch", { work: "GH-717", point: "design" })).text).toContain('"id": 1');
    expect(db.watches()).toEqual([{ id: 1, root: ROOT, work_key: "work:w1", point: "design" }]);
    expect((await call("list_watches")).text).toContain('"point": "design"');
    const other = db.addWatch("1765289999.000100", "work:w1", "merged", T0);
    expect((await call("cancel_watch", { id: other })).isError).toBe(true);
    expect((await call("cancel_watch", { id: 1 })).text).toBe("cancelled");
    expect(db.watches().map((w) => w.root)).toEqual(["1765289999.000100"]);
  });

  it("refuses to watch for a point it doesn't know", async () => {
    const { call, db } = setup();
    expect((await call("watch", { work: "GH-717", point: "lunch" })).isError).toBe(true);
    expect(db.watches()).toEqual([]);
  });

  it("says so when it can't find the work named", async () => {
    const { call } = setup();
    const { isError, text } = await call("dive", { work: "GH-999" });
    expect(isError).toBe(true);
    expect(text).toContain("GH-999");
  });
});

describe("the supervisor agent's update tools", () => {
  it("chat_login posts a new ticket, then the outcome of the code, in the agent's thread (GH-88)", async () => {
    const { call, dms } = setup();
    expect((await call("chat_login")).isError).toBe(false);
    expect(dms().at(-1)?.text).toContain("`/slackauthticket T2`");
    expect((await call("chat_login", { code: "GOOD" })).text).toContain(
      "Signed in. Pushed the app settings.",
    );
    expect(dms().at(-1)?.text).toBe("Signed in. Pushed the app settings.");
  });

  it("check_updates gives ob's own status", async () => {
    const { call } = setup();
    expect((await call("check_updates")).text).toContain('"latest":"bbb"');
  });

  it("update starts the update when no session is mid-turn", async () => {
    const { call, updatesStarted } = setup();
    const r = await call("update");
    expect(r.isError).toBe(false);
    expect(updatesStarted).toEqual([false]);
  });

  it("update without force starts nothing while a session is mid-turn, and names it", async () => {
    const { call, updatesStarted } = setup({ busy: [{ sessionId: "s1", dir: "/work/pixie-swe" }] });
    const r = await call("update");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("1 session");
    expect(r.text).toContain("s1");
    expect(r.text).toContain("force");
    expect(updatesStarted).toEqual([]);
  });

  it("update with force starts the forced update while sessions are mid-turn", async () => {
    const { call, updatesStarted } = setup({ busy: [{ sessionId: "s1", dir: "/work/pixie-swe" }] });
    expect((await call("update", { force: true })).isError).toBe(false);
    expect(updatesStarted).toEqual([true]);
  });

  it("update says why when the update didn't start", async () => {
    const { call } = setup({ startResult: { started: false, message: "no systemd here" } });
    const r = await call("update");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no systemd here");
  });
});
