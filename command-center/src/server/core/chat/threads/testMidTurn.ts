/** Test fixtures: transcript lines from a real session (GH-717 live run). */
/** A message written mid-turn, as Claude Code 2.1.330 records it: a queue operation, then a `queued_command` attachment, never a user entry. */
export const MID_TURN_CHECK =
  "From the command center's supervisor, not the owner, at 22:26: your work in this session has had no update since 22:24. In one short paragraph, say what you are doing, whether anything blocks you, and what you will do next. Then carry on.";
export const midTurnLines = [
  {
    type: "queue-operation",
    operation: "enqueue",
    timestamp: "2026-11-23T06:26:09.049Z",
    sessionId: "82f9fa9a-ac55-4142-8589-6452795e955b",
    content: MID_TURN_CHECK,
  },
  {
    parentUuid: "8e7f8adf-f599-404f-9633-0d528ec90d11",
    isSidechain: false,
    attachment: {
      type: "queued_command",
      prompt: MID_TURN_CHECK,
      source_uuid: "4accfdd1-f116-4d1b-8cb5-f477fd3b1900",
      delivery_id: "b183548b-93eb-4b73-aee1-28ebfcf3a1dc",
      commandMode: "prompt",
      timestamp: "2026-11-23T06:26:09.048Z",
      hostsOwnTurn: true,
    },
    type: "attachment",
    uuid: "266dd634-e2d4-4e38-ad31-dcec5eab6a40",
    timestamp: "2026-11-23T06:26:09.048Z",
    rendered: [
      {
        content: `<system-reminder>\nThe user sent a new message while you were working:\n${MID_TURN_CHECK}\n</system-reminder>`,
      },
    ],
    userType: "external",
    entrypoint: "sdk-cli",
    cwd: "/home/yol/repo/gh-717-cc-design",
    sessionId: "82f9fa9a-ac55-4142-8589-6452795e955b",
    version: "2.1.330",
  },
  {
    type: "queue-operation",
    operation: "remove",
    timestamp: "2026-11-23T06:26:24.113Z",
    sessionId: "82f9fa9a-ac55-4142-8589-6452795e955b",
    content: MID_TURN_CHECK,
    reason: "absorbed_mid_turn",
    commandUuid: "4accfdd1-f116-4d1b-8cb5-f477fd3b1900",
    deliveryId: "b183548b-93eb-4b73-aee1-28ebfcf3a1dc",
  },
];

/** The session's answer to that check, the next assistant text it wrote (real line, trimmed). */
export const midTurnAnswer = {
  parentUuid: "6db55a14-e286-4750-97d3-954526c0f601",
  isSidechain: false,
  message: {
    model: "claude-haiku-5-5",
    id: "msg_011ChKPDfq99HJtY88thuo9M",
    type: "message",
    role: "assistant",
    content: [
      {
        type: "text",
        text: "I'm reading the 110 decision files in docs/command-center/decisions one at a time with the Read tool, to give you one line per file. Nothing blocks me. About 55 files are left, and once they're all read I'll reply with the full list of decision ids and the first five words of each text.",
      },
    ],
    container: null,
    stop_reason: "tool_use",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 2,
      output_tokens: 805,
    },
    input_transformations: [],
    diagnostics: null,
    context_management: null,
  },
  apiBlockIndex: 1,
  requestId: "req_011ChKPDfdVD6gu7hoXeAt5d",
  requestedModel: "claude-haiku-5-5",
  promptCacheRequested: "1h",
  type: "assistant",
  uuid: "35fcdcbd-d91f-46fd-9eba-484396ac9d0e",
  timestamp: "2026-11-23T06:26:28.294Z",
  effort: "medium",
  perTurnEffort: "medium",
  madeBy: "model",
  userType: "external",
  entrypoint: "sdk-cli",
  cwd: "/home/yol/repo/gh-717-cc-design",
  sessionId: "82f9fa9a-ac55-4142-8589-6452795e955b",
  version: "2.1.330",
};
