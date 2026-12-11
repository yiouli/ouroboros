import type { z } from "zod";
import type { permissionModeSchema } from "../schema.ts";

/** Claude Code's permission modes, as the web app offers them. */
export type PermissionMode = z.infer<typeof permissionModeSchema>;

/** The lines of `claude -p --output-format stream-json` the web app's session state reads. */
export type StreamMessage =
  | { type: "system"; subtype: "init"; session_id: string }
  | { type: "assistant"; session_id?: string }
  | {
      type: "result";
      subtype: string;
      session_id: string;
      result?: string;
      is_error: boolean;
    }
  | { type: "other" };

/** Reads one parsed output line as a StreamMessage; lines the state ignores read as "other". */
export const toStreamMessage = (line: Record<string, unknown>): StreamMessage => {
  const sessionId = typeof line["session_id"] === "string" ? line["session_id"] : "";
  if (line["type"] === "system" && line["subtype"] === "init")
    return { type: "system", subtype: "init", session_id: sessionId };
  if (line["type"] === "assistant") return { type: "assistant", session_id: sessionId };
  if (line["type"] === "result")
    return {
      type: "result",
      subtype: typeof line["subtype"] === "string" ? line["subtype"] : "",
      session_id: sessionId,
      ...(typeof line["result"] === "string" ? { result: line["result"] } : {}),
      is_error: line["is_error"] === true,
    };
  return { type: "other" };
};
