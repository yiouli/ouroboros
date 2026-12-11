import { extractFirstUserMessage } from "../../session/functions/isValidFirstMessage.ts";
import type { ExtendedConversation } from "../../types.ts";

export type SessionFolderInfo = {
  /**
   * The session's working folder: the last `cwd` its transcript records. Claude Code files the
   * transcript under this folder, and moves it there when the session enters a worktree.
   */
  cwd: string | null;
  /** Whether a person typed a message, as opposed to only commands or nothing. */
  hasUserText: boolean;
};

export const extractSessionFolderInfo = (
  conversations: readonly ExtendedConversation[],
): SessionFolderInfo => {
  let cwd: string | null = null;
  let hasUserText = false;
  for (const conversation of conversations) {
    if ("cwd" in conversation && typeof conversation.cwd === "string" && conversation.cwd !== "") {
      cwd = conversation.cwd;
    }
    if (!hasUserText && extractFirstUserMessage(conversation)?.kind === "text") hasUserText = true;
  }
  return { cwd, hasUserText };
};
