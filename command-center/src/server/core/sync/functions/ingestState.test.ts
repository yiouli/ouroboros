import { describe, expect, it } from "vitest";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import {
  emptyIngestState,
  foldConversations,
  needsReread,
  openTasks,
  parseIngestState,
} from "./ingestState.ts";

const base = {
  parentUuid: null,
  isSidechain: false,
  userType: "external",
  cwd: "/repo",
  sessionId: "s1",
  version: "2.1.0",
  gitBranch: "",
  timestamp: "2026-10-29T00:00:00.000Z",
};
let n = 0;
const entry = (fields: Record<string, unknown>) =>
  JSON.stringify({
    ...base,
    uuid: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    ...fields,
  });
const user = (content: unknown) => entry({ type: "user", message: { role: "user", content } });
const assistant = (content: unknown[]) =>
  entry({
    type: "assistant",
    message: {
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4",
      content,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    requestId: "r",
  });
const away = (content: string) =>
  entry({ type: "system", subtype: "away_summary", content, isMeta: false });

const fold = (...lines: string[]) =>
  foldConversations(emptyIngestState(), parseJsonl(lines.join("\n")), 0).state;

describe("foldConversations", () => {
  it("keeps the latest away summary", () => {
    expect(
      fold(
        user("hi"),
        away("first recap"),
        assistant([{ type: "text", text: "ok" }]),
        away("second recap"),
      ).awaySummary,
    ).toBe("second recap");
    expect(fold(user("hi")).awaySummary).toBeNull();
  });

  it("names the last entry: typed text, a tool call or result, or a finished reply", () => {
    const toolUse = assistant([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]);
    const toolResult = user([{ type: "tool_result", tool_use_id: "t1", content: "done" }]);
    expect(fold(user("hi")).lastEntryKind).toBe("user");
    expect(fold(user("hi"), toolUse).lastEntryKind).toBe("assistant_tool");
    expect(fold(user("hi"), toolUse, toolResult).lastEntryKind).toBe("assistant_tool");
    expect(
      fold(user("hi"), toolUse, toolResult, assistant([{ type: "text", text: "ok" }]))
        .lastEntryKind,
    ).toBe("assistant_end");
    // A system entry leaves it as it was.
    expect(fold(user("hi"), away("recap")).lastEntryKind).toBe("user");
  });

  it("keeps the last typed message's time, skipping summaries, local commands and tool results", () => {
    const at = (h: number) => `2026-10-29T${String(h).padStart(2, "0")}:00:00.000Z`;
    const typed = entry({
      type: "user",
      message: { role: "user", content: "fix it" },
      timestamp: at(10),
    });
    const summary = entry({
      type: "user",
      message: { role: "user", content: "This session is being continued..." },
      isCompactSummary: true,
      timestamp: at(11),
    });
    const caveat = entry({
      type: "user",
      message: {
        role: "user",
        content: "<local-command-caveat>The command below was run directly</local-command-caveat>",
      },
      isMeta: true,
      timestamp: at(12),
    });
    const rename = entry({
      type: "user",
      message: {
        role: "user",
        content:
          "<command-name>/rename</command-name>\n<command-message>rename</command-message>\n<command-args>New</command-args>",
      },
      timestamp: at(12),
    });
    const renamed = entry({
      type: "system",
      subtype: "local_command",
      content: "<local-command-stdout>Session renamed to: New</local-command-stdout>",
      level: "info",
      isMeta: false,
      timestamp: at(12),
    });
    const toolResult = entry({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }],
      },
      timestamp: at(13),
    });
    const reply = assistant([{ type: "text", text: "done" }]);
    const state = fold(typed, reply, summary, caveat, rename, renamed, toolResult);
    expect(state.lastTypedAtMs).toBe(Date.parse(at(10)));

    // A local command leaves the last entry kind as it was, so a renamed session isn't mid-turn.
    expect(fold(typed, reply, caveat, rename, renamed).lastEntryKind).toBe("assistant_end");
    expect(fold(typed, reply, caveat, rename, renamed).lastTypedAtMs).toBe(Date.parse(at(10)));

    // A typed slash command that starts a turn counts as typed.
    const build = entry({
      type: "user",
      message: {
        role: "user",
        content: "<command-name>/ob:build</command-name>\n<command-args>x</command-args>",
      },
      timestamp: at(15),
    });
    expect(fold(typed, reply, build).lastTypedAtMs).toBe(Date.parse(at(15)));
    expect(fold(typed, reply, build).lastEntryKind).toBe("user");

    // Another session's message, a sub-agent's hand-back included, is not typed (GH-438).
    const peer = entry({
      type: "user",
      message: { role: "user", content: "<cross-session-message>hello</cross-session-message>" },
      origin: { kind: "peer", body: "hello" },
      turnOrigin: "peer",
      timestamp: at(14),
    });
    expect(fold(typed, peer).lastTypedAtMs).toBe(Date.parse(at(10)));
    expect(fold(reply).lastTypedAtMs).toBeNull();

    // A command whose output Claude Code records as a user entry, such as /plugin, is undone too.
    const plugin = entry({
      type: "user",
      message: { role: "user", content: "<command-name>/plugin</command-name>" },
      timestamp: at(16),
    });
    const pluginOut = entry({
      type: "user",
      message: {
        role: "user",
        content: "<local-command-stdout>(no content)</local-command-stdout>",
      },
      timestamp: at(16),
    });
    expect(fold(typed, reply, plugin, pluginOut).lastTypedAtMs).toBe(Date.parse(at(10)));
    expect(fold(typed, reply, plugin, pluginOut).lastEntryKind).toBe("assistant_end");

    // Claude Code's own interruption line is not typed; a pasted image alone is.
    const interrupted = entry({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      timestamp: at(17),
    });
    expect(fold(typed, reply, interrupted).lastTypedAtMs).toBe(Date.parse(at(10)));
    const image = entry({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
        ],
      },
      timestamp: at(18),
    });
    expect(fold(typed, reply, image).lastTypedAtMs).toBe(Date.parse(at(18)));
    expect(fold(typed, reply, image).lastEntryKind).toBe("user");
  });

  it("starts over a state stored before the last typed time existed", () => {
    const { lastTypedAtMs: _t, ...old } = emptyIngestState();
    expect(needsReread(JSON.stringify(old))).toBe(true);
    expect(needsReread(JSON.stringify(emptyIngestState()))).toBe(false);
    expect(needsReread("not json")).toBe(true);
  });

  it("reads a state stored before these fields existed", () => {
    const { awaySummary: _a, lastEntryKind: _l, ...old } = emptyIngestState();
    const state = parseIngestState(JSON.stringify(old));
    expect(state.awaySummary).toBeNull();
    expect(state.lastEntryKind).toBeNull();
  });
});

describe("who sent each turn (design §6.5)", () => {
  const turn = (fields: Record<string, unknown>) =>
    entry({ type: "user", message: { role: "user", content: "hi" }, ...fields });
  const fold = (...lines: string[]) =>
    foldConversations(emptyIngestState(), parseJsonl(lines.join("\n")), 0).state;

  it("calls a session headless when a program sent a turn, though its entrypoint names VS Code", () => {
    expect(fold(turn({ entrypoint: "claude-vscode", turnOrigin: "sdk" }))).toMatchObject({
      headless: true,
      interactive: false,
    });
  });

  it("calls a session interactive only when a person typed a turn", () => {
    expect(fold(turn({ entrypoint: "claude-vscode", turnOrigin: "human" }))).toMatchObject({
      headless: false,
      interactive: true,
    });
    expect(fold(turn({ entrypoint: "cli", turnOrigin: "peer" }))).toMatchObject({
      headless: false,
      interactive: false,
    });
  });
});

describe("how a session was started (design §6.5)", () => {
  it("with no turnOrigin, sets headless for an sdk- entrypoint and nothing for any other", () => {
    const fold = (...lines: string[]) =>
      foldConversations(emptyIngestState(), parseJsonl(lines.join("\n")), 0).state;
    expect(
      fold(
        entry({ type: "user", entrypoint: "sdk-cli", message: { role: "user", content: "hi" } }),
      ),
    ).toMatchObject({ headless: true, interactive: false });
    expect(
      fold(entry({ type: "user", entrypoint: "sdk-py", message: { role: "user", content: "hi" } })),
    ).toMatchObject({ headless: true, interactive: false });
    expect(
      fold(
        entry({ type: "user", entrypoint: "sdk-cli", message: { role: "user", content: "hi" } }),
        entry({
          type: "user",
          entrypoint: "claude-vscode",
          message: { role: "user", content: "back" },
        }),
      ),
    ).toMatchObject({ headless: true, interactive: false });
    expect(fold(user("no field"))).toMatchObject({ headless: false, interactive: false });
  });

  it("keeps a flag once set, across a stored state", () => {
    const first = foldConversations(
      emptyIngestState(),
      parseJsonl(
        entry({ type: "user", turnOrigin: "human", message: { role: "user", content: "hi" } }),
      ),
      0,
    ).state;
    const stored = parseIngestState(JSON.stringify(first));
    const next = foldConversations(stored, parseJsonl(user("later")), 1).state;
    expect(next).toMatchObject({ headless: false, interactive: true });
  });
});

describe("background work a session started (GH-386)", () => {
  const at = (s: number) => `2026-11-01T19:47:${String(s).padStart(2, "0")}.000Z`;
  const ms = (s: number) => Date.parse(at(s));
  const started = (s: number, toolUseResult: Record<string, unknown>) =>
    entry({
      type: "user",
      timestamp: at(s),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "" }] },
      toolUseResult,
    });
  const notified = (s: number, body: string) =>
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      sessionId: "s1",
      timestamp: at(s),
      content: `<task-notification>\n${body}\n</task-notification>`,
    });
  const shell = started(1, { stdout: "", backgroundTaskId: "b1" });
  const agent = started(2, { isAsync: true, status: "async_launched", agentId: "a1" });
  const monitor = started(3, { taskId: "m1", timeoutMs: 20000, persistent: false });

  it("keeps a background shell, sub-agent or monitor as running from its start", () => {
    expect(fold(user("hi"), shell, agent, monitor).backgroundTasks).toEqual({
      b1: ms(1),
      a1: ms(2),
      m1: ms(3),
    });
  });

  it("drops a task once its completion notice is queued or TaskStop stops it", () => {
    const done = notified(4, "<task-id>b1</task-id>\n<status>completed</status>");
    const stopped = started(5, { message: "Successfully stopped task: a1", task_id: "a1" });
    expect(fold(shell, agent, monitor, done, stopped).backgroundTasks).toEqual({ m1: ms(3) });
  });

  it("keeps the command a background shell runs until it ends (GH-98)", () => {
    const call = (id: string, command: string) =>
      assistant([{ type: "tool_use", id, name: "Bash", input: { command } }]);
    const waiting = fold(call("other", "ls"), call("t", "sleep 600"));
    expect(waiting.callCommands).toEqual({ other: "ls", t: "sleep 600" });
    const open = fold(call("t", "sleep 600"), shell, agent);
    expect(open.callCommands).toEqual({});
    expect(openTasks(open)).toEqual([
      { id: "b1", command: "sleep 600", startedAt: ms(1) },
      { id: "a1", command: null, startedAt: ms(2) },
    ]);
    const done = notified(4, "<task-id>b1</task-id>\n<status>completed</status>");
    expect(fold(call("t", "sleep 600"), shell, done).backgroundCommands).toEqual({});
  });

  it("keeps a monitor running through its event notices, which carry no status", () => {
    const event = notified(4, "<task-id>m1</task-id>\n<event>tick</event>");
    expect(fold(monitor, event).backgroundTasks).toEqual({ m1: ms(3) });
  });

  it("reads a stored state from before the field as none running", () => {
    const { backgroundTasks: _, ...old } = fold(user("hi"));
    expect(parseIngestState(JSON.stringify(old)).backgroundTasks).toEqual({});
  });
});

describe("the account's usage limit (GH-670)", () => {
  // Claude Code 2.1.330's reply when the account hit its limit, as a session wrote it.
  const limitReply = (fields: Record<string, unknown> = {}) =>
    entry({
      type: "assistant",
      message: {
        id: "c6165fef-865a-4871-ab07-6cf1dc15f30a",
        container: null,
        model: "<synthetic>",
        role: "assistant",
        stop_reason: "stop_sequence",
        stop_sequence: "",
        type: "message",
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: null,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          inference_geo: null,
          iterations: null,
          speed: null,
        },
        content: [
          {
            type: "text",
            text: "You've hit your weekly limit · resets Nov 24, 6am (America/Los_Angeles)",
          },
        ],
        context_management: null,
      },
      requestId: "req_011ChGfY3APhHSs4j3knktsy",
      apiError: "usage_limit_reached",
      apiErrorParams: {
        rate_limit_info: { status: "rejected", resetsAt: 1795528800, rateLimitType: "seven_day" },
      },
      error: "rate_limit",
      isApiErrorMessage: true,
      apiErrorStatus: 429,
      ...fields,
    });

  it("keeps the limit and its reset time from Claude Code's limit reply", () => {
    expect(fold(user("hi"), limitReply()).usageLimit).toEqual({ resetsAtMs: 1795528800000 });
  });

  it("keeps the limit with no reset time when the reply names none", () => {
    expect(fold(user("hi"), limitReply({ apiErrorParams: undefined })).usageLimit).toEqual({
      resetsAtMs: null,
    });
  });

  it("drops the limit once a later turn starts or the model answers", () => {
    expect(fold(user("hi"), limitReply(), user("again")).usageLimit).toBeNull();
    expect(fold(limitReply(), assistant([{ type: "text", text: "ok" }])).usageLimit).toBeNull();
    expect(fold(user("hi")).usageLimit).toBeNull();
  });

  it("keeps the limit through a slash command Claude Code runs itself, such as /rename", () => {
    const rename = entry({
      type: "user",
      message: {
        role: "user",
        content:
          "<command-name>/rename</command-name>\n<command-message>rename</command-message>\n<command-args>New</command-args>",
      },
    });
    const renamed = entry({
      type: "system",
      subtype: "local_command",
      content: "<local-command-stdout>Session renamed to: New</local-command-stdout>",
      level: "info",
      isMeta: false,
    });
    expect(fold(user("hi"), limitReply(), rename, renamed).usageLimit).toEqual({
      resetsAtMs: 1795528800000,
    });
  });

  it("reads a stored state from before the field as no limit", () => {
    const { usageLimit: _, ...old } = fold(user("hi"), limitReply());
    expect(parseIngestState(JSON.stringify(old)).usageLimit).toBeNull();
  });
});
