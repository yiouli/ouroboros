import type { ParsedUserMessage } from "../../claude-code/functions/parseUserMessage.ts";
import { calculateTokenCost } from "../../session/functions/calculateSessionCost.ts";
import { extractFirstUserMessage } from "../../session/functions/isValidFirstMessage.ts";
import {
  isImageOnly,
  isLocalCommandOutput,
  isTypedCommand,
  typedText,
} from "../../session/functions/typedText.ts";
import type { ExtendedConversation } from "../../types.ts";

type PrLink = { prNumber: number; prUrl: string; prRepository: string };

/** What the transcript's last entry was, for a session's status (design §6.1). */
export type LastEntryKind = "user" | "assistant_end" | "assistant_tool";

/**
 * The account's usage limit, set when a turn ended on Claude Code's limit reply, with when the
 * limit resets (null when the reply names no time), until the next turn (GH-670).
 */
export type UsageLimit = { resetsAtMs: number | null };

/** Token and cost sums, which add over new lines. */
export type UsageSums = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  inputTokensUsd: number;
  outputTokensUsd: number;
  cacheCreationUsd: number;
  cacheReadUsd: number;
};

/**
 * What the sync keeps about one transcript, folded over its lines in order, so a change only
 * folds the lines added since the last read (docs/command-center/design.yaml §6.3).
 */
export type IngestState = {
  /** The Claude session id on the first line, which names the session's subagent files. */
  sessionId: string | null;
  firstUserMessage: ParsedUserMessage | null;
  hasUserText: boolean;
  cwd: string | null;
  customTitle: string | null;
  aiTitle: string | null;
  /** Content of the latest away_summary system entry. */
  awaySummary: string | null;
  /** Null until an entry sets it. */
  lastEntryKind: LastEntryKind | null;
  /** When a person last typed a message, or a slash command that starts a turn (design §6.5). */
  lastTypedAtMs: number | null;
  /** The values before a typed slash command, put back when Claude Code ran it locally. */
  beforeCommand: {
    lastEntryKind: LastEntryKind | null;
    lastTypedAtMs: number | null;
    usageLimit?: UsageLimit | null;
  } | null;
  /** Set once a program sent a turn, or an entry with no turn origin was started by `claude -p` or an Agent SDK (design §6.5). */
  headless: boolean;
  /** Set once a person typed a turn, in a terminal or an editor. */
  interactive: boolean;
  prLinks: Record<string, PrLink>;
  /** Background shells, sub-agents and monitors the session started and hasn't seen end, by task id, with when each started (GH-386). */
  backgroundTasks: Record<string, number>;
  /** The command of each background task that runs one, by task id (GH-98). */
  backgroundCommands: Record<string, string>;
  /** The commands of tool calls with no result yet, by tool call id, for when one goes to the background. */
  callCommands: Record<string, string>;
  usageLimit: UsageLimit | null;
  usage: UsageSums;
  modelName: string;
};

const DEFAULT_MODEL = "claude-3.5-sonnet";

export const emptyUsage = (): UsageSums => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  inputTokensUsd: 0,
  outputTokensUsd: 0,
  cacheCreationUsd: 0,
  cacheReadUsd: 0,
});

export const emptyIngestState = (): IngestState => ({
  sessionId: null,
  firstUserMessage: null,
  hasUserText: false,
  cwd: null,
  customTitle: null,
  aiTitle: null,
  awaySummary: null,
  lastEntryKind: null,
  lastTypedAtMs: null,
  beforeCommand: null,
  headless: false,
  interactive: false,
  prLinks: {},
  backgroundTasks: {},
  backgroundCommands: {},
  callCommands: {},
  usageLimit: null,
  usage: emptyUsage(),
  modelName: DEFAULT_MODEL,
});

/** A stored state, or an empty one if it can't be read, which makes the next read start over. */
export const parseIngestState = (json: string): IngestState => {
  const parsed: unknown = JSON.parse(json);
  const isState = (v: unknown): v is IngestState =>
    typeof v === "object" && v !== null && "usage" in v && "prLinks" in v && "modelName" in v;
  // A state stored before a field existed reads with that field's empty value.
  return isState(parsed) ? { ...emptyIngestState(), ...parsed } : emptyIngestState();
};

/**
 * Whether a stored state predates the last typed time, so the file is read again from the start
 * to fill it (design §6.5).
 */
export const needsReread = (json: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed !== "object" || parsed === null || !("lastTypedAtMs" in parsed);
  } catch {
    return true;
  }
};

/**
 * How an entry changes the last entry kind, or null when it leaves it as it was: a user entry
 * counts only when a person typed it, by the mirror's rule (design §6.1).
 */
const entryKind = (conversation: ExtendedConversation): LastEntryKind | null => {
  if (conversation.type === "assistant")
    return conversation.message.content.some((block) => block.type === "tool_use")
      ? "assistant_tool"
      : "assistant_end";
  if (conversation.type !== "user") return null;
  const content = conversation.message.content;
  if (
    typeof content !== "string" &&
    content.every((block) => typeof block !== "string" && block.type === "tool_result")
  )
    return "assistant_tool";
  return typedText(conversation) !== null ||
    isTypedCommand(conversation) ||
    isImageOnly(conversation)
    ? "user"
    : null;
};

/** The limit a turn ended on, from Claude Code's limit reply, or null for any other entry (GH-670). */
const usageLimitOf = (conversation: ExtendedConversation): UsageLimit | null => {
  if (conversation.type !== "assistant" || conversation.error !== "rate_limit") return null;
  const resetsAt = conversation.apiErrorParams?.rate_limit_info?.resetsAt;
  return { resetsAtMs: resetsAt === undefined ? null : resetsAt * 1000 };
};

const timeOf = (conversation: ExtendedConversation): number | null => {
  const at = "timestamp" in conversation ? Date.parse(String(conversation.timestamp)) : Number.NaN;
  return Number.isNaN(at) ? null : at;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The background task a tool result started: a shell run in (or moved to) the background, a
 * background sub-agent, or a monitor (GH-386).
 */
const startedTask = (result: Record<string, unknown>): string | null => {
  if (typeof result["backgroundTaskId"] === "string") return result["backgroundTaskId"];
  if (result["status"] === "async_launched" && typeof result["agentId"] === "string")
    return result["agentId"];
  if (typeof result["taskId"] === "string" && "timeoutMs" in result) return result["taskId"];
  return null;
};

/** The tool calls a user entry holds the results of. */
const resultIds = (conversation: Extract<ExtendedConversation, { type: "user" }>): string[] => {
  const content = conversation.message.content;
  return typeof content === "string"
    ? []
    : content.flatMap((block) =>
        typeof block !== "string" && block.type === "tool_result" ? [block.tool_use_id] : [],
      );
};

/** The task a queued notice says ended; a monitor's event notices carry no status and end nothing. */
const endedTask = (notice: string): string | null => {
  if (!notice.startsWith("<task-notification>") || !notice.includes("<status>")) return null;
  return /<task-id>([^<]+)<\/task-id>/.exec(notice)?.[1] ?? null;
};

/** When the latest still-running background task started, or null when none runs (GH-386). */
export const backgroundSince = (state: IngestState): number | null => {
  const starts = Object.values(state.backgroundTasks);
  return starts.length === 0 ? null : Math.max(...starts);
};

/** A background task a session started and hasn't seen end; `command` null for one that runs none, or read before GH-98. */
export type BackgroundTask = { id: string; command: string | null; startedAt: number };

export const openTasks = (state: IngestState): BackgroundTask[] =>
  Object.entries(state.backgroundTasks).map(([id, startedAt]) => ({
    id,
    command: state.backgroundCommands[id] ?? null,
    startedAt,
  }));

/** Folds parsed lines into a state; `firstIndex` is the line number of the first one. */
export const foldConversations = (
  previous: IngestState,
  conversations: readonly ExtendedConversation[],
  firstIndex: number,
): { state: IngestState } => {
  const state: IngestState = {
    ...previous,
    prLinks: { ...previous.prLinks },
    backgroundTasks: { ...previous.backgroundTasks },
    backgroundCommands: { ...previous.backgroundCommands },
    callCommands: { ...previous.callCommands },
    usage: { ...previous.usage },
  };
  const endTask = (task: string): void => {
    delete state.backgroundTasks[task];
    delete state.backgroundCommands[task];
  };
  conversations.forEach((conversation, i) => {
    if (
      firstIndex + i === 0 &&
      "sessionId" in conversation &&
      typeof conversation.sessionId === "string"
    ) {
      state.sessionId = conversation.sessionId;
    }
    if ("cwd" in conversation && typeof conversation.cwd === "string" && conversation.cwd !== "") {
      state.cwd = conversation.cwd;
    }
    if (state.firstUserMessage === null || !state.hasUserText) {
      const message = extractFirstUserMessage(conversation);
      if (message !== undefined) {
        state.firstUserMessage ??= message;
        if (message.kind === "text") state.hasUserText = true;
      }
    }
    // Who sent the turn decides; a session started from inside VS Code inherits VS Code's
    // entrypoint, so the entrypoint counts only where no turn names its origin (design §6.5).
    if (conversation.type === "user" && conversation.turnOrigin !== undefined) {
      if (conversation.turnOrigin === "human") state.interactive = true;
      if (conversation.turnOrigin === "sdk") state.headless = true;
    } else if (
      "entrypoint" in conversation &&
      typeof conversation.entrypoint === "string" &&
      conversation.entrypoint.startsWith("sdk-")
    ) {
      state.headless = true;
    }
    const kind = entryKind(conversation);
    if (kind !== null) {
      const command = isTypedCommand(conversation);
      state.beforeCommand = command
        ? {
            lastEntryKind: state.lastEntryKind,
            lastTypedAtMs: state.lastTypedAtMs,
            usageLimit: state.usageLimit,
          }
        : null;
      state.lastEntryKind = kind;
      state.usageLimit = usageLimitOf(conversation);
      if (kind === "user") state.lastTypedAtMs = timeOf(conversation) ?? state.lastTypedAtMs;
    }
    // A command Claude Code ran itself, such as /rename, took no turn: put back what it changed.
    if (isLocalCommandOutput(conversation) && state.beforeCommand !== null) {
      state.lastEntryKind = state.beforeCommand.lastEntryKind;
      state.lastTypedAtMs = state.beforeCommand.lastTypedAtMs;
      state.usageLimit = state.beforeCommand.usageLimit ?? null;
      state.beforeCommand = null;
    }
    if (conversation.type === "user" && isRecord(conversation.toolUseResult)) {
      const result = conversation.toolUseResult;
      const task = startedTask(result);
      const at = timeOf(conversation);
      if (task !== null && at !== null) {
        state.backgroundTasks[task] = at;
        const command = resultIds(conversation)
          .map((id) => state.callCommands[id])
          .find((c) => c !== undefined);
        if (command !== undefined) state.backgroundCommands[task] = command;
      }
      // TaskStop's result: a stopped task queues no completion notice.
      if (typeof result["task_id"] === "string") endTask(result["task_id"]);
    }
    if (conversation.type === "user")
      for (const id of resultIds(conversation)) delete state.callCommands[id];
    if (conversation.type === "assistant")
      for (const block of conversation.message.content)
        if (block.type === "tool_use" && typeof block.input["command"] === "string")
          state.callCommands[block.id] = block.input["command"];
    if (
      conversation.type === "queue-operation" &&
      conversation.operation === "enqueue" &&
      typeof conversation.content === "string"
    ) {
      const task = endedTask(conversation.content);
      if (task !== null) endTask(task);
    }
    if (conversation.type === "system" && conversation.subtype === "away_summary")
      state.awaySummary = conversation.content;
    if (conversation.type === "custom-title") state.customTitle = conversation.customTitle;
    if (conversation.type === "ai-title") state.aiTitle = conversation.aiTitle;
    if (conversation.type === "pr-link") {
      state.prLinks[`${conversation.prRepository}#${conversation.prNumber}`] = {
        prNumber: conversation.prNumber,
        prUrl: conversation.prUrl,
        prRepository: conversation.prRepository,
      };
    }
    if (conversation.type === "assistant") {
      const messageUsage = conversation.message.usage;
      const entryUsage = conversation.usage;
      const inputTokens = messageUsage?.input_tokens ?? entryUsage?.input_tokens ?? 0;
      const outputTokens = messageUsage?.output_tokens ?? entryUsage?.output_tokens ?? 0;
      const cacheCreationTokens = messageUsage?.cache_creation_input_tokens ?? 0;
      const cacheReadTokens = messageUsage?.cache_read_input_tokens ?? 0;
      const modelName = conversation.message.model ?? state.modelName;
      const cost = calculateTokenCost(
        {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_creation_input_tokens: cacheCreationTokens,
          cache_read_input_tokens: cacheReadTokens,
        },
        modelName,
      );
      state.usage.inputTokens += inputTokens;
      state.usage.outputTokens += outputTokens;
      state.usage.cacheCreationTokens += cacheCreationTokens;
      state.usage.cacheReadTokens += cacheReadTokens;
      state.usage.inputTokensUsd += cost.breakdown.inputTokensUsd;
      state.usage.outputTokensUsd += cost.breakdown.outputTokensUsd;
      state.usage.cacheCreationUsd += cost.breakdown.cacheCreationUsd;
      state.usage.cacheReadUsd += cost.breakdown.cacheReadUsd;
      state.modelName = modelName;
    }
  });
  return { state };
};

export const addUsage = (a: UsageSums, b: UsageSums): UsageSums => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  inputTokensUsd: a.inputTokensUsd + b.inputTokensUsd,
  outputTokensUsd: a.outputTokensUsd + b.outputTokensUsd,
  cacheCreationUsd: a.cacheCreationUsd + b.cacheCreationUsd,
  cacheReadUsd: a.cacheReadUsd + b.cacheReadUsd,
});

/** The session row's cost columns, in the shape `calculateTokenCost` returns. */
export const costOf = (usage: UsageSums) => ({
  totalUsd:
    usage.inputTokensUsd + usage.outputTokensUsd + usage.cacheCreationUsd + usage.cacheReadUsd,
  breakdown: {
    inputTokensUsd: usage.inputTokensUsd,
    outputTokensUsd: usage.outputTokensUsd,
    cacheCreationUsd: usage.cacheCreationUsd,
    cacheReadUsd: usage.cacheReadUsd,
  },
  tokenUsage: {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
  },
});
