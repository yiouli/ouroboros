import { parseUserMessage } from "../../claude-code/functions/parseUserMessage.ts";
import type { ExtendedConversation } from "../../types.ts";

export const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b: unknown) =>
      typeof b === "object" &&
      b !== null &&
      "type" in b &&
      b.type === "text" &&
      "text" in b &&
      typeof b.text === "string"
        ? [b.text]
        : [],
    )
    .join("\n\n");
};

/**
 * Who may send a turn a person typed: a person in a Claude Code client, or the command center's
 * runner for the web app and chat. Another session (a sub-agent's hand-back included), a finished
 * task, Claude Code itself and a schedule send the others (GH-438).
 */
const TYPED_ORIGINS = new Set(["human", "sdk"]);

/**
 * A slash command that starts a model turn as the line typed, such as `/ob:fix the tests`, or null.
 * Claude Code writes such a command with `<command-message>` first; one it runs itself, such as
 * `/rename`, with `<command-name>` first, after its caveat (GH-453).
 */
const typedCommand = (text: string): string | null => {
  if (!text.startsWith("<command-message>")) return null;
  const parsed = parseUserMessage(text);
  if (parsed.kind !== "command") return null;
  const args = parsed.commandArgs?.trim() ?? "";
  return args === "" ? parsed.commandName : `${parsed.commandName} ${args}`;
};

/**
 * The text a person typed in a user entry, or null for anything else (design §6.5): never a turn
 * another session, a task, Claude Code or a schedule sent, a tool result, a meta entry, the summary
 * Claude Code writes after compacting, or a command's caveat or output, which Claude Code records in
 * tags. A slash command that starts a turn is the command line typed.
 */
export const typedText = (c: ExtendedConversation): string | null => {
  if (c.type !== "user") return null;
  if (c.turnOrigin !== undefined && !TYPED_ORIGINS.has(c.turnOrigin)) return null;
  if (c.origin !== undefined && c.origin.kind !== "human") return null;
  if (("isMeta" in c && c.isMeta === true) || c.isCompactSummary === true) return null;
  const text = textOf(c.message.content).trim();
  // Claude Code writes this one itself when a person interrupts a turn.
  if (text.startsWith("[Request interrupted")) return null;
  if (text.startsWith("<")) return typedCommand(text);
  return text === "" ? null : text;
};

/** A message a person sent that is only pictures: no words, at least one image. */
export const isImageOnly = (c: ExtendedConversation): boolean => {
  if (c.type !== "user" || ("isMeta" in c && c.isMeta === true)) return false;
  const content = c.message.content;
  return (
    Array.isArray(content) &&
    textOf(content).trim() === "" &&
    content.some(
      (b: unknown) => typeof b === "object" && b !== null && "type" in b && b.type === "image",
    )
  );
};

/**
 * The output of a command Claude Code ran itself, with no model turn: a `system` `local_command`
 * entry, or a user entry holding `<local-command-stdout>` or `<local-command-stderr>`.
 */
export const isLocalCommandOutput = (c: ExtendedConversation): boolean => {
  if (c.type === "system") return c.subtype === "local_command";
  if (c.type !== "user") return false;
  return /^<local-command-(stdout|stderr)>/.test(textOf(c.message.content).trimStart());
};

/**
 * A slash command a person typed, which Claude Code records in `<command-…>` tags, its
 * `<command-name>` first or after its `<command-message>`.
 */
export const isTypedCommand = (c: ExtendedConversation): boolean => {
  if (c.type !== "user" || ("isMeta" in c && c.isMeta === true)) return false;
  const text = textOf(c.message.content).trimStart();
  return text.startsWith("<command-") && text.includes("<command-name>");
};
