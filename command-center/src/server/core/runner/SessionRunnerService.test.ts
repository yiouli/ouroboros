import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sessionStatus } from "../chat/sessionStatus.ts";
import type { ProcessEvents, SessionProcess, UserContent } from "./claudeProcess.ts";
import { runnerRoutes } from "./runnerRoutes.ts";
import {
  type RunnerConfig,
  type RunnerEvent,
  type RunningAgent,
  SessionRunner,
} from "./SessionRunner.ts";
import {
  recordedModel,
  recordedPermissionMode,
  transcriptPermissionMode,
} from "./SessionRunnerService.ts";
import { SettingsStore } from "./SettingsStore.ts";

/** A stand-in for one `claude -p` process: records what it was given, emits what a test says. */
class FakeProcess extends EventEmitter<ProcessEvents> implements SessionProcess {
  static nextPid = 1000;
  readonly pid = FakeProcess.nextPid++;
  readonly written: UserContent[] = [];
  readonly controls: Record<string, unknown>[] = [];
  killed = false;
  /** Claude Code replays each message as it takes it; off, a test replays with `replay`. */
  autoReplay = true;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  constructor(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    super();
    this.args = args;
    this.cwd = cwd;
    this.env = env;
  }
  write(content: UserContent) {
    this.written.push(content);
    // Claude Code runs a slash command itself and never replays it (design A.14).
    const command = typeof content === "string" && content.startsWith("/");
    if (this.autoReplay && !command) this.replay(content);
  }
  /** What Claude Code emits for a `/rename` it ran: the title change, its own line and a result. */
  renamed(name: string) {
    this.emit("message", { type: "system", subtype: "session_title_changed", title: name });
    this.emit("message", {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Session renamed to: ${name}` }],
      },
    });
    this.emit("message", {
      type: "result",
      subtype: "success",
      result: `Session renamed to: ${name}`,
    });
  }
  control(request: Record<string, unknown>) {
    this.controls.push({ type: "control_request", request });
  }
  status(permissionMode: string) {
    this.emit("message", { type: "system", subtype: "status", permissionMode });
  }
  replay(content: UserContent) {
    this.emit("message", { type: "user", isReplay: true, message: { role: "user", content } });
  }
  kill() {
    this.killed = true;
    queueMicrotask(() => this.exit(0, true));
  }
  init() {
    this.emit("message", { type: "system", subtype: "init", session_id: "s" });
  }
  result() {
    this.emit("message", { type: "result", subtype: "success", result: "done" });
  }
  exit(code: number | null, sawInit: boolean, stderrTail = "") {
    this.emit("exit", { code, signal: null, stderrTail, sawInit });
  }
}

const idSchema = z.object({ id: z.string() });

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A terminal's entry in `claude agents --json`, as `parseAgents` reads it. */
const terminal = (sessionId: string, busy: boolean): RunningAgent => ({
  sessionId,
  pid: 4242,
  shortId: sessionId.slice(0, 8),
  name: "t",
  cwd: null,
  kind: "interactive",
  busy,
});

/** A `claude --bg` session's entry: no pid. */
const background = (sessionId: string): RunningAgent => ({
  sessionId,
  pid: null,
  shortId: "bg123456",
  name: "bg",
  cwd: null,
  kind: "background",
  busy: true,
});

const makeRunner = (overrides: Partial<RunnerConfig> = {}) => {
  const spawned: FakeProcess[] = [];
  const events: RunnerEvent[] = [];
  const runner = new SessionRunner({
    claudeCommand: "claude",
    pluginDir: "/plugin",
    apiUrl: () => "http://127.0.0.1:3400",
    maxRunning: 4,
    idleEndHours: 4,
    env: { PATH: "/bin", SLACK_BOT_TOKEN: "xoxb-secret", CLAUDECODE: "1" },
    spawn: ({ args, cwd, env }) => {
      const process = new FakeProcess(args, cwd, env);
      spawned.push(process);
      // Claude Code reports the session started once it has read its arguments.
      queueMicrotask(() => process.init());
      return process;
    },
    listAgents: () => Promise.resolve([]),
    folderExists: () => true,
    cwdOf: () => "/work/app",
    modeOf: () => null,
    // The design's 10 and 15 seconds, shortened so the tests don't wait for them.
    takeOverTimings: { pollMs: 2, killAfterMs: 10, giveUpAfterMs: 30 },
    ...overrides,
  });
  runner.subscribe((event) => events.push(event));
  return { runner, spawned, events };
};

describe("SessionRunner", () => {
  it("starts one process for two concurrent sends to an idle session, and writes both", async () => {
    const { runner, spawned } = makeRunner();
    const results = await Promise.all([
      runner.send(S1, "first", "web"),
      runner.send(S1, "second", "chat"),
    ]);
    expect(results).toEqual(["sent", "sent"]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.written).toEqual(["first", "second"]);
    expect(spawned[0]?.cwd).toBe("/work/app");
    expect(spawned[0]?.args).toEqual(
      expect.arrayContaining(["-p", "--resume", S1, "--plugin-dir", "/plugin"]),
    );
  });

  it("starts a new session with its id, and gives the process no Slack token", async () => {
    const { runner, spawned } = makeRunner();
    await runner.start({ dir: "/work/app", sessionId: S1, firstMessage: "hello", origin: "web" });
    const [process] = spawned;
    expect(process?.args).toEqual(expect.arrayContaining(["--session-id", S1]));
    expect(process?.args).not.toContain("--resume");
    expect(process?.env["SLACK_BOT_TOKEN"]).toBeUndefined();
    expect(process?.env["CLAUDECODE"]).toBeUndefined();
    expect(process?.env["CC_API_URL"]).toBe("http://127.0.0.1:3400");
    expect(process?.env["CC_SESSION_TOKEN"]).toMatch(/^[0-9a-f]{64}$/);
    expect(runner.state(S1)?.phase).toBe("turn");
  });

  it("asks a new session's process for Claude Code's own title from the first message (GH-461)", async () => {
    const { runner, spawned } = makeRunner();
    await runner.start({
      dir: "/work/app",
      sessionId: S1,
      firstMessage: [
        { type: "text", text: "  Fix the login redirect " },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ],
      origin: "chat",
    });
    expect(spawned[0]?.controls).toEqual([
      {
        type: "control_request",
        request: {
          subtype: "generate_session_title",
          description: "Fix the login redirect",
          persist: true,
        },
      },
    ]);
  });

  it("asks no title for a resumed session or a first message with no text (GH-461)", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "go on", "chat");
    await runner.start({
      dir: "/work/app",
      sessionId: S3,
      firstMessage: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ],
      origin: "web",
    });
    expect(spawned.map((p) => p.controls)).toEqual([[], []]);
  });

  it("records a started and a resumed session before their processes start", async () => {
    const order: string[] = [];
    const { runner } = makeRunner({
      recordRun: (sessionId, origin) => order.push(`record ${sessionId} ${origin}`),
      spawn: ({ args, cwd, env }) => {
        order.push(`spawn ${args.includes("--resume") ? "resume" : "new"}`);
        const process = new FakeProcess(args, cwd, env);
        queueMicrotask(() => process.init());
        return process;
      },
    });
    await runner.start({ dir: "/work/app", sessionId: S1, firstMessage: "hello", origin: "web" });
    await runner.send(S2, "again", "chat");
    expect(order).toEqual([`record ${S1} web`, "spawn new", `record ${S2} chat`, "spawn resume"]);
  });

  it("returns resume_failed when a resume exits before the session starts, and never restarts it", async () => {
    const { runner, spawned, events } = makeRunner({
      spawn: ({ args, cwd, env }) => {
        const process = new FakeProcess(args, cwd, env);
        spawned.push(process);
        queueMicrotask(() => process.exit(1, false, "No conversation found with session ID"));
        return process;
      },
    });
    const failure: unknown = await runner.send(S1, "hi", "chat").catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: "resume_failed" });
    expect(JSON.stringify(failure)).toContain("No conversation found");
    expect(spawned).toHaveLength(1);
    expect(runner.state(S1)).toBeNull();
    expect(events.find((e) => e.type === "exited")).toMatchObject({
      error: { kind: "resume_failed" },
    });
  });

  it("answers held_elsewhere for a session a terminal holds, busy or idle, writing nothing, and refuses a folder that is gone (GH-717)", async () => {
    for (const busy of [true, false]) {
      const { runner, spawned } = makeRunner({
        listAgents: () => Promise.resolve([terminal(S1, busy)]),
      });
      expect(await runner.send(S1, "hi", "chat")).toEqual({
        held_elsewhere: { where: "terminal", pid: 4242, shortId: "11111111" },
      });
      expect(spawned).toHaveLength(0);
      expect(runner.state(S1)).toBeNull();
    }
    const gone = makeRunner({ folderExists: () => false });
    await expect(gone.runner.send(S1, "hi", "chat")).rejects.toMatchObject({
      kind: "folder_missing",
    });
  });

  it("at the cap closes the process idle longest, and queues only when every process is mid-turn", async () => {
    let clock = 0;
    const { runner, spawned, events } = makeRunner({ maxRunning: 2, now: () => clock });
    await runner.send(S1, "a", "web");
    clock = 1;
    await runner.send(S2, "b", "web");
    spawned[0]?.result();
    clock = 2;
    spawned[1]?.result();
    clock = 3;
    // Both idle: S1 has been idle longest, so it closes.
    await runner.send(S3, "c", "web");
    expect(spawned[0]?.killed).toBe(true);
    expect(spawned[1]?.killed).toBe(false);

    // S2 and S3 are both mid-turn: a resume of S1 waits.
    await runner.send(S2, "more", "web");
    expect(await runner.send(S1, "again", "chat")).toBe("queued");
    expect(events.some((e) => e.type === "queued" && e.sessionId === S1)).toBe(true);
    expect(spawned).toHaveLength(3);
    // A turn ends: the queued message resumes S1 in the freed slot.
    spawned[2]?.result();
    await new Promise((r) => setTimeout(r, 0));
    expect(spawned).toHaveLength(4);
    expect(spawned[3]?.written).toEqual(["again"]);
  });

  it("resumes a session in the permission mode its transcript last recorded, over auto mode", async () => {
    const { runner, spawned } = makeRunner({
      modeOf: (sessionId) => (sessionId === S1 ? "plan" : null),
    });
    await runner.send(S1, "from Slack", "chat");
    await runner.send(S2, "from Slack", "chat");
    await runner.start({ dir: "/work/app", sessionId: S3, firstMessage: "new", origin: "chat" });
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
    expect(spawned[1]?.args).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
    expect(spawned[2]?.args).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
    // The plugin reads the mode it runs under, to leave auto mode's asks to auto mode.
    expect(spawned.map((p) => p.env["CC_PERMISSION_MODE"])).toEqual(["plan", "auto", "auto"]);
  });

  it("starts a session with no mode or effort anywhere in auto mode at medium effort on the default model, with no setting on the machine (GH-449)", async () => {
    const { runner, spawned } = makeRunner({ env: { PATH: "/bin", CC_PERMISSION_MODE: "plan" } });
    expect(runner.settings(S1)).toEqual({ model: null, effort: "medium", permissionMode: "auto" });
    await runner.send(S1, "hi", "chat");
    expect(spawned[0]?.args).toEqual(
      expect.arrayContaining(["--permission-mode", "auto", "--effort", "medium"]),
    );
    expect(spawned[0]?.args).not.toContain("--model");
    expect(spawned[0]?.env["CC_PERMISSION_MODE"]).toBe("auto");
  });

  it("resumes in the mode the sender chose, over the one the transcript recorded", async () => {
    const { runner, spawned } = makeRunner({ modeOf: () => "auto" });
    await runner.send(S1, "from the web app", "web", { permissionMode: "plan" });
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
  });

  it("reports turns: started when a message is written, ended at its result", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "go", "chat");
    spawned[0]?.result();
    expect(events.filter((e) => e.type.startsWith("turn_")).map((e) => e.type)).toEqual([
      "turn_started",
      "turn_ended",
    ]);
    // Each turn names its process, so the chat side can tell whether it still runs (design §13.2).
    expect(events.find((e) => e.type === "turn_started")).toMatchObject({ pid: spawned[0]?.pid });
    expect(runner.state(S1)).toMatchObject({ phase: "idle", origin: "chat" });
  });

  it("keeps when the process started through every phase, for its background work (GH-386)", async () => {
    let clock = 1_000;
    const { runner, spawned } = makeRunner({ now: () => clock });
    await runner.send(S1, "go", "chat");
    clock = 2_000;
    spawned[0]?.result();
    expect(runner.state(S1)).toMatchObject({ phase: "idle", since: 2_000, startedAt: 1_000 });
  });

  it("starts the next turn for a message written mid-turn when the running turn's result comes (GH-273)", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "first", "chat");
    const claude = spawned[0];
    if (claude === undefined) throw new Error("no process");
    claude.autoReplay = false;
    claude.replay("first");
    await runner.send(S1, "second", "chat");
    // Between turns, Claude Code answers each message with a turn of its own, after the first's result.
    claude.result();
    expect(runner.state(S1)?.phase).toBe("turn");
    claude.replay("second");
    claude.result();
    expect(
      events.filter((e) => e.type.startsWith("turn_") || e.type === "message_taken"),
    ).toMatchObject([
      { type: "message_taken", queued: false },
      { type: "turn_started" },
      { type: "turn_ended" },
      { type: "turn_started" },
      { type: "message_taken", queued: true },
      { type: "turn_ended" },
    ]);
    expect(runner.state(S1)?.phase).toBe("idle");
  });

  it("ends the turn at its result when a message written during a tool call was folded into it (GH-273)", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "run the tests", "chat");
    // During a tool call, Claude Code takes the second message into the running turn: one result.
    await runner.send(S1, "and then the lint", "chat");
    spawned[0]?.result();
    expect(events.filter((e) => e.type === "turn_started")).toHaveLength(1);
    expect(
      events
        .filter((e) => e.type === "message_taken")
        .map((e) => e.type === "message_taken" && e.queued),
    ).toEqual([false, true]);
    expect(runner.state(S1)?.phase).toBe("idle");
  });

  it("reports a turn Claude Code starts on its own, as when a background command finishes (GH-273)", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "run the build in the background", "chat");
    const claude = spawned[0];
    if (claude === undefined) throw new Error("no process");
    claude.result();
    expect(runner.state(S1)?.phase).toBe("idle");
    // What the installed claude (2.1.316) writes when the background command ends: a notice, then a new turn.
    claude.emit("message", { type: "system", subtype: "task_notification" });
    expect(runner.state(S1)?.phase).toBe("idle");
    claude.init();
    expect(runner.state(S1)).toMatchObject({ phase: "turn", origin: "chat" });
    // A message sent now waits behind that turn.
    claude.autoReplay = false;
    await runner.send(S1, "and then deploy", "chat");
    claude.emit("message", { type: "assistant", message: { content: [] } });
    claude.result();
    expect(events.filter((e) => e.type.startsWith("turn_")).map((e) => e.type)).toEqual([
      "turn_started",
      "turn_ended",
      "turn_started",
      "turn_ended",
      "turn_started",
    ]);
    expect(events.filter((e) => e.type === "turn_started").at(1)).toMatchObject({
      pid: claude.pid,
    });
  });
  it("starts no turn for a process it is closing, so its exit is no cut-off (GH-273)", async () => {
    let clock = 0;
    const { runner, spawned, events } = makeRunner({ maxRunning: 1, now: () => clock });
    await runner.send(S1, "a", "web");
    const first = spawned[0];
    if (first === undefined) throw new Error("no process");
    first.kill = () => {
      first.killed = true;
    };
    first.result();
    clock = 1;
    // At the cap, S2 closes S1's idle process; S1 still writes an init before it goes.
    await runner.send(S2, "b", "web");
    expect(first.killed).toBe(true);
    first.init();
    first.exit(0, true);
    expect(events.filter((e) => e.type === "turn_started" && e.sessionId === S1)).toHaveLength(1);
    expect(events.find((e) => e.type === "exited")).toMatchObject({
      reason: "closed",
      inTurn: false,
    });
  });
  it("lists the requests a session waits on, oldest first, until each is answered or closed (GH-273)", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "deploy", "web");
    const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
    const first = runner.openRequest(token, {
      kind: "permission",
      tool: "Bash",
      input: { command: "pnpm deploy" },
    });
    const second = runner.openRequest(token, { kind: "question", questions: [] });
    expect(runner.openRequests(S1)).toEqual([
      {
        requestId: first,
        request: { kind: "permission", tool: "Bash", input: { command: "pnpm deploy" } },
      },
      { requestId: second, request: { kind: "question", questions: [] } },
    ]);
    expect(runner.openRequests(S2)).toEqual([]);
    runner.answer(String(first), { allow: true });
    expect(runner.openRequests(S1).map((r) => r.requestId)).toEqual([second]);
    // The process ends: its requests can no longer be answered.
    spawned[0]?.exit(1, true);
    expect(runner.openRequests(S1)).toEqual([]);
  });
  it("closes a request its hook stopped polling, as when Claude Code ends the hook (GH-1149)", async () => {
    const { runner, spawned, events } = makeRunner({ abandonAfterMs: 20 });
    // The session's status follows the runner's events as ChatBridge's does.
    const waiting = new Set<string>();
    runner.subscribe((e) => {
      if (e.type === "request") waiting.add(e.sessionId);
      if (e.type === "request_closed" || e.type === "exited") waiting.delete(e.sessionId);
    });
    const live = {
      runner: (id: string) => runner.state(id),
      terminal: new Map(),
      waiting,
      cutOff: () => false,
    };
    const row = { id: S1, lastEntryKind: "assistant_end" as const, backgroundSinceMs: null };
    await runner.send(S1, "which browser?", "web");
    const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
    const requestId = String(runner.openRequest(token, { kind: "question", questions: [] }));
    expect(await runner.poll(token, requestId, 5)).toBe("pending");
    expect(sessionStatus(row, live)).toBe("needs_approval");
    // Nobody polls again; the turn goes on and ends.
    await wait(40);
    spawned[0]?.result();
    expect(events).toContainEqual({
      type: "request_closed",
      sessionId: S1,
      requestId,
      answer: null,
    });
    expect(runner.openRequests(S1)).toEqual([]);
    expect(sessionStatus(row, live)).toBe("waiting_for_input");
  });
  it("keeps a request open while its hook polls it, past the time an unpolled one closes (GH-1149)", async () => {
    const { runner, spawned, events } = makeRunner({ abandonAfterMs: 20 });
    await runner.send(S1, "deploy", "web");
    const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
    const requestId = String(runner.openRequest(token, { kind: "question", questions: [] }));
    for (let i = 0; i < 4; i++) expect(await runner.poll(token, requestId, 15)).toBe("pending");
    expect(events.filter((e) => e.type === "request_closed")).toEqual([]);
    runner.answer(requestId, { answers: { Q: "A" } });
    expect(await runner.poll(token, requestId, 15)).toEqual({ answers: { Q: "A" } });
  });
});

describe("runner routes: the plugin's approval round trip", () => {
  it("opens a permission request with the process token, long-polls, and gets the first answer", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "deploy", "web");
    const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
    const app = runnerRoutes(runner, { pollMs: 50 });
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    expect(
      (
        await app.request("/requests", {
          method: "POST",
          headers: { ...auth, authorization: "Bearer wrong" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    const opened = await app.request("/requests", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "permission", tool: "Bash", input: { command: "pnpm deploy" } }),
    });
    expect(opened.status).toBe(200);
    const { id } = idSchema.parse(await opened.json());
    expect(events.find((e) => e.type === "request")).toMatchObject({
      sessionId: S1,
      requestId: id,
      request: { kind: "permission", tool: "Bash" },
    });

    const waiting = await app.request(`/requests/${id}`, { headers: auth });
    expect(await waiting.json()).toEqual({ status: "pending" });

    const polled = app.request(`/requests/${id}`, { headers: auth });
    expect(runner.answer(id, { allow: true })).toBe(true);
    expect(runner.answer(id, { allow: false })).toBe(false);
    expect(await (await polled).json()).toEqual({ status: "answered", answer: { allow: true } });
  });

  it("leaves an ask to the mode when the process's confirmed mode is auto or dontAsk, and opens none (GH-273)", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "go", "chat");
    const claude = spawned[0];
    if (claude === undefined) throw new Error("no process");
    expect(claude.env["CC_MODE_ANSWERS"]).toBe("1");
    const app = runnerRoutes(runner, { pollMs: 50 });
    const ask = () =>
      app.request("/requests", {
        method: "POST",
        headers: {
          authorization: `Bearer ${String(claude.env["CC_SESSION_TOKEN"])}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "permission", tool: "Read", input: { file_path: "/x" } }),
      });
    for (const mode of ["auto", "dontAsk"]) {
      claude.status(mode);
      const answered = await ask();
      expect(answered.status).toBe(200);
      expect(await answered.json()).toEqual({ decides: "mode" });
    }
    expect(events.filter((e) => e.type === "request")).toHaveLength(0);
    // While a mode change is unconfirmed, every ask goes to a person.
    runner.setSettings(S1, { permissionMode: "default" });
    expect(idSchema.safeParse(await (await ask()).json()).success).toBe(true);
    expect(events.filter((e) => e.type === "request")).toHaveLength(1);
  });

  it("reports its open turns and when the last one ended (GH-462)", async () => {
    let clock = 1_000_000;
    const { runner, spawned } = makeRunner({ now: () => clock });
    expect(runner.activity()).toEqual({ open_turns: 0, last_turn_ended_at: null });
    await runner.send(S1, "from Slack", "chat");
    await runner.send(S2, "from the web app", "web");
    expect(runner.activity()).toEqual({ open_turns: 2, last_turn_ended_at: null });
    clock = 2_000_000;
    spawned[0]?.result();
    expect(runner.activity()).toEqual({
      open_turns: 1,
      last_turn_ended_at: new Date(2_000_000).toISOString(),
    });
  });

  it("counts only the turns of processes it runs: a terminal's or a background session's busy turn never holds the update (GH-972)", async () => {
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve([terminal(S1, true), background(S2)]),
    });
    expect(runner.activity()).toEqual({ open_turns: 0, last_turn_ended_at: null });
    await runner.send(S3, "from Slack", "chat");
    expect(runner.activity().open_turns).toBe(1);
    spawned[0]?.result();
    expect(runner.activity().open_turns).toBe(0);
  });

  it("lists every process it runs, whoever started it (GH-273)", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "from Slack", "chat");
    await runner.send(S2, "from the web app", "web");
    spawned[1]?.result();
    expect(runner.list()).toEqual([
      expect.objectContaining({
        sessionId: S1,
        pid: spawned[0]?.pid,
        origin: "chat",
      }),
      expect.objectContaining({
        sessionId: S2,
        pid: spawned[1]?.pid,
        origin: "web",
      }),
    ]);
    expect(runner.list().map((p) => p.state.phase)).toEqual(["turn", "idle"]);
  });

  it("answers 410 once the turn is stopped", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "deploy", "web");
    const token = String(spawned[0]?.env["CC_SESSION_TOKEN"]);
    const app = runnerRoutes(runner, { pollMs: 50 });
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const opened = await app.request("/requests", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        kind: "question",
        questions: [{ question: "Which?", header: "Pick", options: [], multiSelect: false }],
      }),
    });
    const { id } = idSchema.parse(await opened.json());
    const polled = app.request(`/requests/${id}`, { headers: auth });
    runner.stop(S1);
    expect((await polled).status).toBe(410);
  });
});

describe("recordedPermissionMode", () => {
  const line = (entry: object) => JSON.stringify(entry);

  it("reads the mode of the transcript's last user or permission-mode entry", () => {
    const transcript = [
      line({ type: "user", permissionMode: "default", message: { role: "user", content: "hi" } }),
      line({ type: "permission-mode", permissionMode: "auto", sessionId: S1 }),
      line({ type: "assistant", message: { content: 'set "permissionMode":"plan"' } }),
      "",
    ].join("\n");
    expect(recordedPermissionMode(transcript)).toBe("auto");
  });

  it("is null for a transcript with no mode, a mode Claude Code does not take from settings, or a torn last line", () => {
    expect(recordedPermissionMode(line({ type: "user", message: { content: "hi" } }))).toBeNull();
    expect(
      recordedPermissionMode(
        line({ type: "permission-mode", permissionMode: "bypassPermissions" }),
      ),
    ).toBeNull();
    expect(
      recordedPermissionMode(
        `${line({ type: "user", permissionMode: "acceptEdits" })}\n{"type":"user","permissionMode":"au`,
      ),
    ).toBe("acceptEdits");
  });
});

describe("recordedModel (GH-273)", () => {
  it("reads the model of the transcript's last assistant entry", () => {
    const lines = [
      { type: "assistant", message: { model: "claude-haiku-5-5", content: [] } },
      { type: "user", message: { content: "next" } },
      { type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } },
      { type: "system", subtype: "turn_duration" },
    ].map((l) => JSON.stringify(l));
    expect(recordedModel(lines.join("\n"))).toBe("claude-sonnet-5-5");
    expect(recordedModel(lines[1] ?? "")).toBeNull();
  });
});

describe("transcriptPermissionMode", () => {
  it("finds a mode recorded before more than the first tail window of later entries", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-mode-")), "session.jsonl");
    const bulk = JSON.stringify({
      type: "assistant",
      message: { content: "x".repeat(2 * 1024 * 1024) },
    });
    writeFileSync(
      file,
      [JSON.stringify({ type: "user", permissionMode: "auto" }), bulk, ""].join("\n"),
    );
    expect(transcriptPermissionMode(file)).toBe("auto");
  });

  it("reports a process that dies mid-turn as crashed, with its signal and the end of its error output", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "go", "chat");
    spawned[0]?.emit("exit", {
      code: null,
      signal: "SIGKILL",
      stderrTail: "out of memory",
      sawInit: true,
    });
    expect(events.find((e) => e.type === "exited")).toMatchObject({
      type: "exited",
      sessionId: S1,
      reason: "crashed",
      inTurn: true,
      signal: "SIGKILL",
      stderrTail: "out of memory",
    });
  });

  it("reports why it ended a process: closed to make room, stopped on request, or the service stopping", async () => {
    const { runner, spawned, events } = makeRunner({ maxRunning: 1 });
    await runner.send(S1, "first", "chat");
    spawned[0]?.result();
    await runner.send(S2, "second", "chat"); // the cap closes S1, idle longest
    await new Promise((r) => setTimeout(r, 0));
    runner.stop(S2);
    await new Promise((r) => setTimeout(r, 0));
    await runner.send(S3, "third", "chat");
    runner.stopAll();
    await new Promise((r) => setTimeout(r, 0));
    const ends = events.flatMap((e) =>
      e.type === "exited" ? [{ sessionId: e.sessionId, reason: e.reason, inTurn: e.inTurn }] : [],
    );
    expect(ends).toEqual([
      { sessionId: S1, reason: "closed", inTurn: false },
      { sessionId: S2, reason: "stopped", inTurn: true },
      { sessionId: S3, reason: "service_stopping", inTurn: true },
    ]);
  });
});

describe("session settings (GH-273)", () => {
  it("changes a running process's model with a set_model control request, and records it", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "go", "chat");
    runner.setSettings(S1, { model: "sonnet" });
    expect(spawned[0]?.controls).toEqual([
      expect.objectContaining({
        type: "control_request",
        request: { subtype: "set_model", model: "sonnet" },
      }),
    ]);
    expect(runner.settings(S1).model).toBe("sonnet");
    expect(events.filter((e) => e.type === "settings_changed")).toHaveLength(1);
  });

  it("holds the confirmed mode unknown from a mode change until the process reports the mode", async () => {
    const { runner, spawned } = makeRunner();
    expect(runner.confirmedMode(S1)).toBeNull();
    await runner.send(S1, "go", "chat");
    spawned[0]?.status("default");
    expect(runner.confirmedMode(S1)).toBe("default");
    runner.setSettings(S1, { permissionMode: "auto" });
    expect(spawned[0]?.controls).toEqual([
      expect.objectContaining({ request: { subtype: "set_permission_mode", mode: "auto" } }),
    ]);
    expect(runner.confirmedMode(S1)).toBe("unknown");
    spawned[0]?.status("auto");
    expect(runner.confirmedMode(S1)).toBe("auto");
    // A mode the session takes itself, such as leaving plan mode, is recorded too.
    spawned[0]?.status("acceptEdits");
    expect(runner.settings(S1).permissionMode).toBe("acceptEdits");
  });

  it("closes an idle process on an effort change, and the next send resumes with --effort", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "go", "chat");
    spawned[0]?.result();
    runner.setSettings(S1, { effort: "high" });
    expect(spawned[0]?.killed).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(events.find((e) => e.type === "exited")).toMatchObject({ reason: "closed" });
    await runner.send(S1, "again", "chat");
    expect(spawned[1]?.args).toEqual(expect.arrayContaining(["--resume", S1, "--effort", "high"]));
    expect(spawned[1]?.written).toEqual(["again"]);
  });

  it("closes a busy process at its turn's end on an effort change, and gives a message sent meanwhile to the resumed one", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "go", "chat");
    runner.setSettings(S1, { effort: "low" });
    expect(spawned[0]?.killed).toBe(false);
    expect(await runner.send(S1, "next", "chat")).toBe("queued");
    expect(spawned[0]?.written).toEqual(["go"]);
    spawned[0]?.result();
    expect(spawned[0]?.killed).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(spawned[1]?.args).toEqual(expect.arrayContaining(["--effort", "low"]));
    expect(spawned[1]?.written).toEqual(["next"]);
  });

  it("starts a process with the record's settings, falling back to the transcript's mode", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-runner-")), "runner.db");
    const first = makeRunner({ settingsStore: new SettingsStore(file) });
    first.runner.setSettings(S1, { model: "opus", effort: "max" });
    // A new runner, as after a restart, reads the record the first one wrote.
    const second = makeRunner({
      settingsStore: new SettingsStore(file),
      modeOf: () => "plan",
    });
    expect(second.runner.settings(S1)).toEqual({
      model: "opus",
      effort: "max",
      permissionMode: "plan",
    });
    await second.runner.send(S1, "go", "chat");
    expect(second.spawned[0]?.args).toEqual(
      expect.arrayContaining(["--model", "opus", "--effort", "max", "--permission-mode", "plan"]),
    );
  });

  it("keeps an effort level an owner chose over medium (GH-449)", () => {
    const { runner } = makeRunner();
    runner.setSettings(S2, { effort: "high" });
    expect(runner.settings(S2).effort).toBe("high");
  });

  it("records the settings a web app send names, and changes a running process to them", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "go", "web", { permissionMode: "plan", flags: { model: "haiku" } });
    expect(runner.settings(S1)).toMatchObject({ permissionMode: "plan", model: "haiku" });
    spawned[0]?.status("plan");
    await runner.send(S1, "now act", "web", { permissionMode: "auto", flags: { model: "haiku" } });
    expect(spawned[0]?.controls).toEqual([
      expect.objectContaining({ request: { subtype: "set_permission_mode", mode: "auto" } }),
    ]);
    expect(runner.settings(S1).permissionMode).toBe("auto");
  });
});

describe("SessionRunner rename (design §13.2)", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const turns = (events: RunnerEvent[]) =>
    events.filter((e) => e.type === "turn_started" || e.type === "turn_ended").length;

  it("runs /rename in an idle process as a command, not a turn", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "hi", "chat");
    spawned[0]?.result();
    const before = turns(events);
    const outcome = runner.rename(S1, "New name");
    await tick();
    expect(spawned[0]?.written.at(-1)).toBe("/rename New name");
    spawned[0]?.renamed("New name");
    expect(await outcome).toEqual({ outcome: "renamed" });
    expect(turns(events)).toBe(before);
    expect(events.some((e) => e.type === "command_ended")).toBe(true);
    expect(runner.state(S1)?.phase).toBe("idle");
    expect(spawned[0]?.killed).toBe(false);
  });

  it("waits for a running turn to end before writing the command", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "work", "chat");
    const outcome = runner.rename(S1, "Later");
    await tick();
    expect(spawned[0]?.written).toEqual(["work"]);
    spawned[0]?.result();
    await tick();
    expect(spawned[0]?.written).toEqual(["work", "/rename Later"]);
    spawned[0]?.renamed("Later");
    expect(await outcome).toEqual({ outcome: "renamed" });
  });

  it("writes the command to the resumed process when the turn ends with a close for new settings", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "work", "chat");
    runner.setSettings(S1, { effort: "high" });
    const outcome = runner.rename(S1, "After close");
    spawned[0]?.result();
    await tick();
    await tick();
    expect(spawned[0]?.killed).toBe(true);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.args).toEqual(expect.arrayContaining(["--resume", S1]));
    expect(spawned[1]?.written).toEqual(["/rename After close"]);
    spawned[1]?.renamed("After close");
    expect(await outcome).toEqual({ outcome: "renamed" });
  });

  it("resumes a session nothing runs, and closes that process after the command", async () => {
    const { runner, spawned } = makeRunner();
    const outcome = runner.rename(S1, "Fresh");
    await tick();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--resume", S1]));
    expect(spawned[0]?.written).toEqual(["/rename Fresh"]);
    spawned[0]?.renamed("Fresh");
    expect(await outcome).toEqual({ outcome: "renamed" });
    await tick();
    expect(spawned[0]?.killed).toBe(true);
    expect(runner.state(S1)).toBeNull();
  });

  it("holds a message sent during the command and writes it after, as one turn", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "hi", "chat");
    spawned[0]?.result();
    const outcome = runner.rename(S1, "Named");
    await tick();
    expect(await runner.send(S1, "next", "chat")).toBe("queued");
    expect(spawned[0]?.written.at(-1)).toBe("/rename Named");
    const before = events.filter((e) => e.type === "turn_started").length;
    spawned[0]?.renamed("Named");
    await outcome;
    expect(spawned[0]?.written.at(-1)).toBe("next");
    expect(events.filter((e) => e.type === "turn_started").length).toBe(before + 1);
    expect(spawned[0]?.killed).toBe(false);
  });

  it("wakes a start waiting at the cap when the command ends", async () => {
    const { runner, spawned } = makeRunner({ maxRunning: 1 });
    const outcome = runner.rename(S1, "Busy");
    await tick();
    const started = runner.start({
      dir: "/work/app",
      sessionId: S2,
      firstMessage: "x",
      origin: "web",
    });
    await tick();
    expect(spawned).toHaveLength(1);
    spawned[0]?.renamed("Busy");
    await outcome;
    await started;
    expect(spawned).toHaveLength(2);
  });

  it("answers busy_elsewhere for a session running in the background (GH-717)", async () => {
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve([background(S1)]),
    });
    expect(await runner.rename(S1, "Nope")).toMatchObject({ outcome: "busy_elsewhere" });
    expect(spawned).toHaveLength(0);
  });

  it("answers busy_elsewhere for a session a terminal holds, busy or idle (GH-717)", async () => {
    for (const busy of [true, false]) {
      const { runner, spawned } = makeRunner({
        listAgents: () => Promise.resolve([terminal(S1, busy)]),
      });
      expect(await runner.rename(S1, "Nope")).toMatchObject({ outcome: "busy_elsewhere" });
      expect(spawned).toHaveLength(0);
    }
  });

  it("resumes the session when the process it waited for crashes", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "work", "chat");
    const outcome = runner.rename(S1, "Survivor");
    spawned[0]?.exit(null, true, "boom");
    await tick();
    await tick();
    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.written).toEqual(["/rename Survivor"]);
    spawned[1]?.renamed("Survivor");
    expect(await outcome).toEqual({ outcome: "renamed" });
  });

  it("refuses an empty name, and starts nothing again after a stop", async () => {
    const { runner, spawned } = makeRunner();
    expect(await runner.rename(S1, "   ")).toMatchObject({ outcome: "failed" });
    expect(spawned).toHaveLength(0);
    await runner.send(S1, "work", "chat");
    const outcome = runner.rename(S1, "Never");
    runner.stop(S1);
    expect(await outcome).toMatchObject({ outcome: "failed" });
    await tick();
    expect(spawned).toHaveLength(1);
  });

  it("sends a message held behind a command whose process crashed to a resumed process", async () => {
    const { runner, spawned } = makeRunner();
    await runner.send(S1, "hi", "chat");
    spawned[0]?.result();
    const outcome = runner.rename(S1, "Crash");
    await tick();
    expect(await runner.send(S1, "keep me", "chat")).toBe("queued");
    spawned[0]?.exit(null, true, "boom");
    expect(await outcome).toMatchObject({ outcome: "failed" });
    await tick();
    expect(spawned[1]?.written).toEqual(["keep me"]);
  });

  it("fails a command whose process is killed, without reporting a cut-off turn", async () => {
    const { runner, spawned, events } = makeRunner();
    await runner.send(S1, "hi", "chat");
    spawned[0]?.result();
    const outcome = runner.rename(S1, "Doomed");
    await tick();
    spawned[0]?.exit(null, true, "killed");
    expect(await outcome).toMatchObject({ outcome: "failed" });
    expect(events.findLast((e) => e.type === "exited")).toMatchObject({ inTurn: false });
  });
});

describe("SessionRunner: taking over a session another process holds (GH-717)", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("answers held_elsewhere for a session running in the background, with its short id", async () => {
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve([background(S1)]),
    });
    expect(await runner.send(S1, "hi", "chat")).toEqual({
      held_elsewhere: { where: "background", pid: null, shortId: "bg123456" },
    });
    expect(spawned).toHaveLength(0);
  });

  it("answers a web app send to a held session with the busy_elsewhere error, writing nothing", async () => {
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve([terminal(S1, true)]),
    });
    await expect(runner.send(S1, "hi", "web")).rejects.toMatchObject({ kind: "busy_elsewhere" });
    expect(spawned).toHaveLength(0);
  });

  it("closes its own idle process when another process takes the session, and answers held_elsewhere", async () => {
    let clock = 0;
    let listed: RunningAgent[] = [];
    const { runner, spawned } = makeRunner({
      now: () => clock,
      listAgents: () => Promise.resolve(listed),
    });
    await runner.send(S1, "first", "chat");
    spawned[0]?.result();
    clock = 60_000;
    listed = [terminal(S1, false)];
    expect(await runner.send(S1, "second", "chat")).toMatchObject({ held_elsewhere: {} });
    expect(spawned[0]?.killed).toBe(true);
    expect(spawned[0]?.written).toEqual(["first"]);
  });

  it("stops a background session with claude stop <short id>, and resolves once the listing drops it", async () => {
    let listed: RunningAgent[] = [background(S1)];
    const stopped: string[] = [];
    const signals: [number, string][] = [];
    const { runner } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      stopAgent: (shortId) => {
        stopped.push(shortId);
        listed = [];
        return Promise.resolve();
      },
      signal: (pid, sig) => signals.push([pid, sig]),
    });
    await runner.takeOver(S1);
    expect(stopped).toEqual(["bg123456"]);
    expect(signals).toEqual([]);
  });

  it("sends SIGTERM to a terminal's pid, then SIGKILL when the listing still shows it after the wait", async () => {
    let listed: RunningAgent[] = [terminal(S1, true)];
    const signals: [number, string][] = [];
    const { runner } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        // The terminal ignores SIGTERM mid-turn; SIGKILL ends it.
        if (sig === "SIGKILL") listed = [];
      },
    });
    await runner.takeOver(S1);
    expect(signals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ]);
  });

  it("sends no SIGKILL to a terminal that ends on SIGTERM", async () => {
    let listed: RunningAgent[] = [terminal(S1, false)];
    const signals: [number, string][] = [];
    const { runner } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        listed = [];
      },
    });
    await runner.takeOver(S1);
    await wait(20);
    expect(signals).toEqual([[4242, "SIGTERM"]]);
  });

  it("fails with takeover_failed when the other process is still listed at the limit", async () => {
    const { runner } = makeRunner({
      listAgents: () => Promise.resolve([background(S1)]),
      stopAgent: () => Promise.reject(new Error("no such session")),
    });
    await expect(runner.takeOver(S1)).rejects.toMatchObject({ kind: "takeover_failed" });
  });

  it("resumes a session it took over in auto mode, whatever mode its transcript holds (GH-1153)", async () => {
    let listed: RunningAgent[] = [terminal(S1, false)];
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      signal: () => {
        listed = [];
      },
      modeOf: () => "default",
    });
    await runner.takeOver(S1);
    expect(await runner.send(S1, "one", "chat")).toBe("sent");
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
  });

  it("resolves at once when nothing else holds the session", async () => {
    const { runner } = makeRunner();
    await expect(runner.takeOver(S1)).resolves.toBeUndefined();
  });

  it("resumes the session after a take-over and keeps the process after its turn, like any other", async () => {
    let listed: RunningAgent[] = [terminal(S1, true)];
    const { runner, spawned } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      signal: () => {
        listed = [];
      },
    });
    expect(await runner.send(S1, "one", "chat")).toMatchObject({ held_elsewhere: {} });
    await runner.takeOver(S1);
    expect(await runner.send(S1, "one", "chat")).toBe("sent");
    expect(await runner.send(S1, "two", "chat")).toBe("sent");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--resume", S1]));
    expect(spawned[0]?.written).toEqual(["one", "two"]);
    spawned[0]?.result();
    spawned[0]?.result();
    await tick();
    expect(spawned[0]?.killed).toBe(false);
    expect(runner.state(S1)?.phase).toBe("idle");
  });
});

describe("SessionRunner: the shared take-over step and an idle resume (GH-59)", () => {
  it("stops an idle other process, leaves a mid-turn one running, and answers free when none runs it", async () => {
    let listed: RunningAgent[] = [terminal(S1, false)];
    const signals: [number, string][] = [];
    const { runner } = makeRunner({
      listAgents: () => Promise.resolve(listed),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        listed = [];
      },
    });
    expect(await runner.takeOverIdle(S1)).toBe("taken_over");
    expect(signals).toEqual([[4242, "SIGTERM"]]);
    listed = [terminal(S1, true)];
    expect(await runner.takeOverIdle(S1)).toEqual({
      mid_turn: { where: "terminal", pid: 4242, shortId: "11111111" },
    });
    expect(signals).toHaveLength(1);
    listed = [];
    expect(await runner.takeOverIdle(S1)).toBe("free");
  });

  it("resumes a session with no message, idle, and notices the turn a message between sessions starts there", async () => {
    const { runner, spawned, events } = makeRunner();
    const opened: string[] = [];
    expect(runner.resumeIdle(S1, () => opened.push(S1))).toBe("resumed");
    expect(opened).toEqual([S1]);
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--resume", S1]));
    expect(spawned[0]?.written).toEqual([]);
    expect(runner.state(S1)?.phase).toBe("idle");
    // Already running: opened at once, nothing more started.
    expect(runner.resumeIdle(S1, () => opened.push("again"))).toBe("resumed");
    expect(opened).toEqual([S1, "again"]);
    expect(spawned).toHaveLength(1);
    await Promise.resolve();
    spawned[0]?.emit("message", { type: "assistant", message: { role: "assistant", content: [] } });
    expect(runner.state(S1)?.phase).toBe("turn");
    spawned[0]?.result();
    expect(runner.state(S1)?.phase).toBe("idle");
    expect(events.filter((e) => e.type === "turn_started" || e.type === "turn_ended")).toHaveLength(
      2,
    );
  });

  it("waits for a free place at the cap before an idle resume, and refuses a folder that is gone", async () => {
    const { runner, spawned } = makeRunner({ maxRunning: 1 });
    await runner.send(S2, "busy", "chat");
    const opened: string[] = [];
    expect(runner.resumeIdle(S1, () => opened.push(S1))).toBe("queued");
    expect(opened).toEqual([]);
    spawned[0]?.result();
    await wait(0);
    expect(opened).toEqual([S1]);
    expect(spawned[1]?.args).toEqual(expect.arrayContaining(["--resume", S1]));
    expect(spawned[1]?.written).toEqual([]);
    const gone = makeRunner({ folderExists: () => false });
    expect(() => gone.runner.resumeIdle(S1, () => {})).toThrow(
      expect.objectContaining({ kind: "folder_missing" }),
    );
  });

  it("says why a queued message waits: a restart for a new setting, a rename, or every place mid-turn (CC-40)", async () => {
    const { runner, spawned } = makeRunner({ maxRunning: 1 });
    expect(runner.waitsFor(S1)).toBe("slot");
    await runner.send(S1, "work", "chat");
    runner.setSettings(S1, { effort: "high" });
    expect(await runner.send(S1, "more", "chat")).toBe("queued");
    expect(runner.waitsFor(S1)).toBe("restart");
    spawned[0]?.result();
    await wait(0);
    const renamed = makeRunner();
    await renamed.runner.send(S1, "work", "chat");
    renamed.spawned[0]?.result();
    void renamed.runner.rename(S1, "new name");
    await wait(0);
    expect(await renamed.runner.send(S1, "after", "chat")).toBe("queued");
    expect(renamed.runner.waitsFor(S1)).toBe("rename");
  });
});

describe("SessionRunner, supervisor agent sessions (GH-1099)", () => {
  const mcpConfig =
    '{"mcpServers":{"supervisor":{"type":"http","url":"http://127.0.0.1:3400/api/supervisor/mcp"}}}';
  const converse = {
    flags: { agent: "supervisor", mcpConfig, strictMcpConfig: true, settingSources: [] },
    idleEndMinutes: 0.0005,
  };

  it("starts a supervisor agent session with its agent and only its own tool server", async () => {
    const { runner, spawned } = makeRunner();
    await runner.start({
      dir: "/state/agent",
      sessionId: S1,
      firstMessage: "hi",
      origin: "chat",
      converse,
    });
    const args = spawned[0]?.args ?? [];
    expect(args).toEqual(expect.arrayContaining(["--agent", "supervisor", "--strict-mcp-config"]));
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(mcpConfig);
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  });

  it("ends a supervisor agent's idle process at its own limit, and resumes it with the same agent and tools", async () => {
    const { runner, spawned } = makeRunner();
    await runner.start({
      dir: "/state/agent",
      sessionId: S1,
      firstMessage: "hi",
      origin: "chat",
      converse,
    });
    spawned[0]?.result();
    await wait(60);
    expect(spawned[0]?.killed).toBe(true);
    expect(runner.state(S1)).toBeNull();
    expect(await runner.send(S1, "again", "chat")).toBe("sent");
    expect(spawned[1]?.args).toEqual(
      expect.arrayContaining(["--resume", S1, "--agent", "supervisor", "--strict-mcp-config"]),
    );
  });

  it("leaves a supervisor agent's open turn out of the open turns and the busy sessions, so it never holds an update", async () => {
    const { runner } = makeRunner();
    await runner.start({
      dir: "/state/agent",
      sessionId: S1,
      firstMessage: "update ob",
      origin: "chat",
      converse,
    });
    expect(runner.activity().open_turns).toBe(0);
    expect(runner.turnsOpen()).toEqual([]);
    await runner.send(S2, "go", "web", { dir: "/work/app" });
    expect(runner.activity().open_turns).toBe(1);
    expect(runner.turnsOpen()).toEqual([{ sessionId: S2, dir: "/work/app" }]);
  });

  it("keeps a build session's idle limit in hours", async () => {
    const { runner, spawned } = makeRunner();
    await runner.start({ dir: "/work/app", sessionId: S2, firstMessage: "go", origin: "web" });
    spawned[0]?.result();
    await wait(60);
    expect(spawned[0]?.killed).toBe(false);
  });

  it("leaves a supervisor agent out of the run record, so no session list or snapshot holds it", async () => {
    const recorded: string[] = [];
    const { runner } = makeRunner({ recordRun: (sessionId) => recorded.push(sessionId) });
    await runner.start({
      dir: "/state/agent",
      sessionId: S1,
      firstMessage: "hi",
      origin: "chat",
      converse,
    });
    await runner.send(S2, "go", "web");
    expect(recorded).toEqual([S2]);
  });

  it("never counts a supervisor agent against the cap, nor closes one to make room", async () => {
    const { runner, spawned } = makeRunner({ maxRunning: 1 });
    await runner.start({
      dir: "/state/agent",
      sessionId: S1,
      firstMessage: "hi",
      origin: "chat",
      converse: { ...converse, idleEndMinutes: 30 },
    });
    spawned[0]?.result();
    expect(await runner.send(S2, "build", "web")).toBe("sent");
    expect(spawned[0]?.killed).toBe(false);
    // A second agent mid-turn still leaves the build's slot to builds.
    await runner.start({
      dir: "/state/agent",
      sessionId: S3,
      firstMessage: "hi",
      origin: "chat",
      converse: { ...converse, idleEndMinutes: 30 },
    });
    expect(spawned).toHaveLength(3);
  });
});
