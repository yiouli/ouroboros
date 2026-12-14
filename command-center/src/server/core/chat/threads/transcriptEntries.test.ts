import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import { MID_TURN_CHECK as CHECK, midTurnLines } from "./testMidTurn.ts";
import {
  contextWindowEntries,
  type MirrorEntry,
  readTranscriptTail,
  toMirrorEntries,
} from "./transcriptEntries.ts";

describe("toMirrorEntries", () => {
  it("does not take the summary Claude Code writes after compacting a session for text a person typed", () => {
    // The shape Claude Code 2.1.314 writes when a session runs out of context and continues.
    const summary = {
      parentUuid: "77bb4581-d6d5-40f7-a695-808431b54a95",
      isSidechain: false,
      type: "user",
      isVisibleInTranscriptOnly: true,
      isCompactSummary: true,
      uuid: "7014bca3-a84c-4ab7-b4f6-febca27a60d5",
      timestamp: "2026-10-30T19:29:18.511Z",
      userType: "external",
      cwd: "/repo",
      sessionId: "s1",
      version: "2.1.314",
      message: {
        role: "user",
        content:
          "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Agent, Bash</tools-used-before-summary>\n</system-reminder>",
      },
    };
    const typed = {
      ...summary,
      uuid: "68597b97-b53d-485a-8d55-a53f657d61b1",
      isVisibleInTranscriptOnly: undefined,
      isCompactSummary: undefined,
      message: { role: "user", content: "Resume" },
    };
    const entries = toMirrorEntries(
      parseJsonl([summary, typed].map((e) => JSON.stringify(e)).join("\n")),
    );
    expect(entries).toMatchObject([
      { uuid: "7014bca3-a84c-4ab7-b4f6-febca27a60d5", kind: "other" },
      { uuid: "68597b97-b53d-485a-8d55-a53f657d61b1", kind: "user", text: "Resume" },
    ]);
    // Catch-up keeps the last 24 hours by each entry's own time (GH-413).
    expect(entries[1]?.at).toBe(Date.parse(typed.timestamp));
  });
});

describe("toMirrorEntries, only what a person typed (GH-438)", () => {
  /** A user entry with the fields Claude Code 2.1.314 to 2.1.316 writes. */
  const userEntry = (uuid: string, content: string, fields: Record<string, unknown>) =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: "user",
      uuid,
      timestamp: "2026-11-01T20:42:51.597Z",
      userType: "external",
      entrypoint: "claude-vscode",
      cwd: "/repo",
      sessionId: "s1",
      version: "2.1.314",
      message: { role: "user", content },
      ...fields,
    });

  it("does not take a sub-agent's hand-back for text a person typed", () => {
    // The shape Claude Code 2.1.314 writes when a background sub-agent reports back.
    const handback = userEntry(
      "b9745f0b-b408-4318-9137-555a5f2ac58b",
      'Another Claude session sent a message:\n<agent-message from="a77c50b49626c42c6">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to.\n  #388 is not merged.\n</agent-message>',
      {
        isMeta: true,
        promptSource: "system",
        turnOrigin: "peer",
        origin: {
          kind: "peer",
          from: "a77c50b49626c42c6",
          senderTaskId: "a77c50b49626c42c6",
          name: "ob:lander",
          body: "[Subagent hand-back] The text below is the final report of a subagent this session delegated to.",
          handback: true,
          handbackReportText: "#388 is not merged.",
        },
      },
    );
    expect(toMirrorEntries(parseJsonl(handback))).toMatchObject([
      { uuid: "b9745f0b-b408-4318-9137-555a5f2ac58b", kind: "peer" },
    ]);
  });

  it("does not take a message another session sent, a relayed one included, for text a person typed", () => {
    // The shape Claude Code 2.1.316 writes for a message a relay session sent (GH-338).
    const peer = userEntry(
      "5c1f6a3e-1111-4c2b-9a77-1d0f3b2e4a10",
      'Another Claude session sent a message:\n<cross-session-message from="uds:/run/user/1000/cc-socks/1.sock" from-name="relay-62" from-mode="prompting">\nPlease also update the changelog.\n</cross-session-message>\n\nThis came from another Claude session.',
      {
        turnOrigin: "peer",
        origin: {
          kind: "peer",
          name: "relay-62",
          fromMode: "prompting",
          body: "Please also update the changelog.",
        },
      },
    );
    expect(toMirrorEntries(parseJsonl(peer))).toEqual([
      {
        uuid: "5c1f6a3e-1111-4c2b-9a77-1d0f3b2e4a10",
        kind: "peer",
        text: "Please also update the changelog.",
        at: expect.any(Number),
      },
    ]);
  });

  it("takes plain text only from a turn a person or the command center sent", () => {
    const turn = (uuid: string, turnOrigin: string, content: string) =>
      userEntry(uuid, content, { turnOrigin });
    const entries = toMirrorEntries(
      parseJsonl(
        [
          turn("00000000-0000-4000-8000-000000000001", "human", "fix the tests"),
          turn("00000000-0000-4000-8000-000000000002", "sdk", "sent from the web app"),
          turn(
            "00000000-0000-4000-8000-000000000003",
            "system",
            "Continue from where you left off.",
          ),
          turn(
            "00000000-0000-4000-8000-000000000004",
            "scheduled",
            "Continue writing the design doc.",
          ),
          turn("00000000-0000-4000-8000-000000000005", "task_notification", "The task finished."),
        ].join("\n"),
      ),
    );
    expect(entries.map((e) => e.kind)).toEqual(["user", "user", "other", "other", "other"]);
  });
});

describe("toMirrorEntries, a slash command a person typed (GH-453)", () => {
  /** A user entry with the fields Claude Code 2.1.316 writes. */
  const userEntry = (uuid: string, content: string, fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: "user",
      uuid,
      timestamp: "2026-11-02T08:32:38.052Z",
      userType: "external",
      entrypoint: "claude-vscode",
      cwd: "/repo",
      sessionId: "s1",
      version: "2.1.316",
      message: { role: "user", content },
      ...fields,
    });

  it("takes a command that starts a turn, such as a session's opening /ob:fix, as the command line typed", () => {
    // The shape Claude Code 2.1.316 writes when a person opens a session with a skill command:
    // the command in tags, then the skill's text as a meta entry.
    const entries = toMirrorEntries(
      parseJsonl(
        [
          userEntry(
            "141ad652-04c9-423a-b4c4-4e17a8a77888",
            "<command-message>ob:fix</command-message>\n<command-name>/ob:fix</command-name>\n<command-args>the opening message is not relayed</command-args>",
            { turnOrigin: "human", origin: { kind: "human" } },
          ),
          userEntry(
            "f417cb05-5cb2-4121-a830-02ca3643ce96",
            "Base directory for this skill: /skills/fix\n\n# /ob:fix",
            { isMeta: true },
          ),
          userEntry(
            "00000000-0000-4000-8000-000000000003",
            "<command-message>ob:help</command-message>\n<command-name>/ob:help</command-name>",
            { turnOrigin: "human" },
          ),
        ].join("\n"),
      ),
    );
    expect(entries).toMatchObject([
      {
        uuid: "141ad652-04c9-423a-b4c4-4e17a8a77888",
        kind: "user",
        text: "/ob:fix the opening message is not relayed",
      },
      { uuid: "f417cb05-5cb2-4121-a830-02ca3643ce96", kind: "other" },
      { uuid: "00000000-0000-4000-8000-000000000003", kind: "user", text: "/ob:help" },
    ]);
  });

  it("does not take a command Claude Code runs itself, such as /rename, or a scheduled one", () => {
    // A local command: its caveat, then the command with <command-name> first and no turnOrigin.
    const entries = toMirrorEntries(
      parseJsonl(
        [
          userEntry(
            "00000000-0000-4000-8000-000000000011",
            "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>",
            { isMeta: true },
          ),
          userEntry(
            "00000000-0000-4000-8000-000000000012",
            "<command-name>/rename</command-name>\n            <command-message>rename</command-message>\n            <command-args>new name</command-args>",
          ),
          userEntry(
            "00000000-0000-4000-8000-000000000013",
            "<command-message>ob:build</command-message>\n<command-name>/ob:build</command-name>",
            { turnOrigin: "scheduled" },
          ),
        ].join("\n"),
      ),
    );
    expect(entries.map((e) => e.kind)).toEqual(["other", "other", "other"]);
  });
});

/** Entry uuids by name: the schema takes only real uuids. */
const names = new Map<string, string>();
const U = (name: string) => {
  const hex = Buffer.from(name, "utf8").toString("hex");
  const id = `00000000-0000-4000-8000-${hex.slice(-12).padStart(12, "0")}`;
  names.set(id, name);
  return id;
};
const named = (entries: readonly MirrorEntry[]) =>
  entries.map((e) => ({ ...e, uuid: names.get(e.uuid) ?? e.uuid }));

const line = (name: string, type: "user" | "assistant", text: string) =>
  JSON.stringify({
    type,
    uuid: U(name),
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    cwd: "/repo",
    sessionId: "s1",
    version: "2.1.314",
    timestamp: "2026-10-31T09:00:00.000Z",
    message:
      type === "user"
        ? { role: "user", content: text }
        : {
            id: `m-${name}`,
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
  });

/** A long session: an early request, `filler` replies of `fillerBytes` each, then a recent turn. */
const longTranscript = (filler: number, fillerBytes: number) => {
  const file = join(mkdtempSync(join(tmpdir(), "cc-tail-")), "s.jsonl");
  const pad = "x".repeat(fillerBytes);
  const lines = [line("first", "user", "start the work")];
  for (let i = 0; i < filler; i++) lines.push(line(`old-${i}`, "assistant", `${i} ${pad}`));
  lines.push(line("anchor", "assistant", "Mirrored so far."));
  lines.push(line("last-typed", "user", "now fix the tests"));
  lines.push(line("r1", "assistant", "Fixing."));
  lines.push(line("r2", "assistant", "Tests pass."));
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
};

describe("readTranscriptTail", () => {
  it("reads only the end of a long transcript to find what came after a thread's place (GH-291)", () => {
    // 40 MB of history before the thread's place: reading it all froze the process past Slack's ping.
    const file = longTranscript(4_000, 10_000);
    const tail = readTranscriptTail(file, U("anchor"));
    expect(named(tail.entries).map((e) => e.uuid)).toEqual(["last-typed", "r1", "r2"]);
    expect(tail.bytesRead).toBeLessThan(1_100_000);
  });

  it("for a thread with no place yet, reads back only to the last message the owner typed (GH-291)", () => {
    const file = longTranscript(4_000, 10_000);
    const tail = readTranscriptTail(file, null);
    expect(named(tail.entries)).toMatchObject([
      { uuid: "last-typed", kind: "user", text: "now fix the tests" },
      { uuid: "r1", kind: "reply", text: "Fixing." },
      { uuid: "r2", kind: "reply", text: "Tests pass." },
    ]);
    // A summary of them covers the period from that message, not from the session's start.
    expect(tail.from).toBe(Date.UTC(2026, 9, 31, 9));
    expect(tail.bytesRead).toBeLessThan(1_100_000);
  });

  it("returns the newest entries within its budget when the thread's place is further back than that", () => {
    const file = longTranscript(4_000, 10_000);
    const tail = readTranscriptTail(file, U("first"));
    expect(named(tail.entries).at(-1)?.uuid).toBe("r2");
    expect(named(tail.entries).some((e) => e.uuid === "first")).toBe(false);
    expect(tail.bytesRead).toBeLessThan(1_100_000);
  });

  it("reads a short transcript whole, from its first entry", () => {
    const file = longTranscript(3, 10);
    expect(named(readTranscriptTail(file, U("first")).entries).map((e) => e.uuid)).toEqual([
      "old-0",
      "old-1",
      "old-2",
      "anchor",
      "last-typed",
      "r1",
      "r2",
    ]);
    expect(readTranscriptTail(file, U("missing")).entries).toHaveLength(8);
  });

  it("still returns a newest entry larger than its budget rather than nothing", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-tail-")), "s.jsonl");
    const lines = [
      line("first", "user", "start the work"),
      line("anchor", "assistant", "Mirrored so far."),
      line("huge", "assistant", "y".repeat(3_000_000)),
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    expect(named(readTranscriptTail(file, U("anchor")).entries).map((e) => e.uuid)).toEqual([
      "huge",
    ]);
  });

  it("returns what came after a place whose line is longer than one read", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-tail-")), "s.jsonl");
    // The place's uuid moved to the end of its 300 KB line, so the line starts a read earlier.
    const id = U("anchor");
    const anchor = line("anchor", "assistant", "w".repeat(300_000))
      .replace(`"uuid":"${id}",`, "")
      .replace(/}$/, `,"uuid":"${id}"}`);
    const lines = [
      line("first", "user", "start the work"),
      line("old", "assistant", "z".repeat(400_000)),
      anchor,
      line("r1", "assistant", "Fixing."),
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    expect(named(readTranscriptTail(file, id).entries).map((e) => e.uuid)).toEqual(["r1"]);
  });

  it("is empty for a missing transcript", () => {
    expect(readTranscriptTail("/nonexistent/s.jsonl", null)).toEqual({
      entries: [],
      bytesRead: 0,
      from: null,
    });
  });
});

describe("toMirrorEntries, a turn Claude Code could not run (GH-492)", () => {
  /** The error reply Claude Code 2.1.318 writes in place of an answer, trimmed to what it sets. */
  const errorReply = (uuid: string, error: string, text: string) =>
    JSON.stringify({
      parentUuid: "a217c8f4-3a61-44a1-91a0-e52b8327a07b",
      isSidechain: false,
      type: "assistant",
      uuid,
      timestamp: "2026-11-12T23:53:41.279Z",
      message: {
        diagnostics: null,
        id: "44fa81aa-a96f-4c9c-a7e8-f8e5e34af567",
        container: null,
        model: "<synthetic>",
        role: "assistant",
        stop_details: null,
        stop_reason: "stop_sequence",
        stop_sequence: "",
        type: "message",
        usage: {
          output_tokens_details: null,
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
          fallback_credit: null,
        },
        context_management: null,
        content: [{ type: "text", text }],
      },
      error,
      isApiErrorMessage: true,
      failedResponseHadNoToolCall: true,
      userType: "external",
      entrypoint: "sdk-cli",
      cwd: "/repo",
      sessionId: "df202f22-dcf6-4b06-9264-c385256aa255",
      version: "2.1.318",
      gitBranch: "main",
    });

  it("posts a failed sign-in as a warning that says how to check and renew it", () => {
    const entries = toMirrorEntries(
      parseJsonl(
        errorReply(
          "deaf41f4-d66d-4057-bceb-5cef2609723d",
          "authentication_failed",
          "Failed to authenticate: OAuth session expired and could not be refreshed",
        ),
      ),
    );
    expect(entries).toEqual([
      {
        uuid: "deaf41f4-d66d-4057-bceb-5cef2609723d",
        kind: "reply",
        text:
          ":warning: **Claude Code could not sign in on this machine**, so this session cannot answer. " +
          "Check its sign-in there with `claude auth status`, sign in again with `claude auth login` if it has expired, then send your message again.\n\n" +
          "> Failed to authenticate: OAuth session expired and could not be refreshed",
        at: Date.parse("2026-11-12T23:53:41.279Z"),
      },
    ]);
  });

  it("posts nothing for the placeholder Claude Code writes after a cut-off turn", () => {
    // Same synthetic shape, not an error: Claude Code 2.1.318 writes it when a turn is killed.
    const placeholder = errorReply(
      "e9fd2d12-3f5e-451a-a354-907653ba50a5",
      "unused",
      "No response requested.",
    )
      .replace('"error":"unused",', "")
      .replace('"isApiErrorMessage":true', '"isApiErrorMessage":false');
    expect(toMirrorEntries(parseJsonl(placeholder))).toMatchObject([
      { uuid: "e9fd2d12-3f5e-451a-a354-907653ba50a5", kind: "other" },
    ]);
  });

  it("posts any other error as a warning with Claude Code's own words", () => {
    const entries = toMirrorEntries(
      parseJsonl(
        errorReply(
          "5e0e7a51-1f43-4c5e-9a43-3c0b1f6f2a10",
          "server_error",
          "API Error: 500 Internal server error",
        ),
      ),
    );
    expect(entries).toMatchObject([
      {
        kind: "reply",
        text: ":warning: **Claude Code could not answer.**\n\n> API Error: 500 Internal server error",
      },
    ]);
  });

  it("posts the account's usage limit as a warning that says the session waits for the reset (GH-670)", () => {
    const entries = toMirrorEntries(
      parseJsonl(
        errorReply(
          "795d0a64-f957-4955-99a8-a4b72dc87d3e",
          "rate_limit",
          "You've hit your weekly limit · resets Nov 24, 6am (America/Los_Angeles)",
        ),
      ),
    );
    expect(entries).toMatchObject([
      {
        kind: "reply",
        text:
          ":no_entry_sign: **The Claude Code account on this machine hit its usage limit**, so this session cannot answer until the limit resets. " +
          "Send your message again after that.\n\n" +
          "> You've hit your weekly limit · resets Nov 24, 6am (America/Los_Angeles)",
      },
    ]);
  });
});

describe("toMirrorEntries, a message written mid-turn (GH-717)", () => {
  it("reads a queued_command attachment as a queued message with its prompt, not as text a person typed", () => {
    const entries = toMirrorEntries(
      parseJsonl(midTurnLines.map((e) => JSON.stringify(e)).join("\n")),
    );
    expect(entries).toEqual([
      {
        uuid: "266dd634-e2d4-4e38-ad31-dcec5eab6a40",
        kind: "queued",
        text: CHECK,
        at: Date.parse("2026-11-23T06:26:09.048Z"),
      },
    ]);
  });
});

describe("contextWindowEntries", () => {
  /** The boundary and summary Claude Code 2.1.314 writes when it compacts a session. */
  const compaction = (name: string, pad = "") => [
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
      level: "info",
      uuid: U(`${name}-boundary`),
      parentUuid: null,
      logicalParentUuid: U("before"),
      isSidechain: false,
      userType: "external",
      cwd: "/repo",
      sessionId: "s1",
      version: "2.1.314",
      timestamp: "2026-10-31T09:00:00.000Z",
      compactMetadata: { trigger: "auto", preTokens: 160_000 },
    }),
    JSON.stringify({
      ...JSON.parse(line(`${name}-summary`, "user", `This session is being continued. ${pad}`)),
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
    }),
  ];
  const write = (lines: string[]) => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-window-")), "s.jsonl");
    writeFileSync(file, lines.join("\n") + "\n");
    return file;
  };

  it("starts after the last compaction and leaves out its summary", () => {
    const file = write([
      line("q1", "user", "start the work"),
      line("a1", "assistant", "Started."),
      ...compaction("c1"),
      line("q2", "user", "go on"),
      line("a2", "assistant", "Going on."),
      ...compaction("c2"),
      line("q3", "user", "fix the tests"),
      line("a3", "assistant", "Tests pass."),
    ]);
    expect(named(contextWindowEntries(file)).map((e) => [e.uuid, e.kind])).toEqual([
      ["q3", "user"],
      ["a3", "reply"],
    ]);
  });

  it("reads back past long entries to the compaction, and no further", () => {
    const pad = "x".repeat(10_000);
    const before = Array.from({ length: 200 }, (_, i) => line(`old-${i}`, "assistant", pad));
    const after = Array.from({ length: 100 }, (_, i) => line(`new-${i}`, "assistant", pad));
    const file = write([...before, ...compaction("c1", pad), ...after]);
    const entries = named(contextWindowEntries(file));
    expect(entries).toHaveLength(100);
    expect(entries[0]?.uuid).toBe("new-0");
  });

  it("is the whole transcript when the session was never compacted", () => {
    const file = write([line("q1", "user", "start the work"), line("a1", "assistant", "Started.")]);
    expect(named(contextWindowEntries(file)).map((e) => e.uuid)).toEqual(["q1", "a1"]);
  });

  it("is empty for a missing transcript", () => {
    expect(contextWindowEntries("/nowhere/s.jsonl")).toEqual([]);
  });
});
