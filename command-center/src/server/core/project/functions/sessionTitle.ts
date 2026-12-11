import { parsedUserMessageSchema } from "../../claude-code/functions/parseUserMessage.ts";

const TITLE_MAX = 80;

/** A session's title: its custom title, else its first typed message or command, cut to 80 characters. */
export const sessionTitle = (
  customTitle: string | null,
  firstUserMessageJson: string | null,
): string | null => {
  if (customTitle !== null && customTitle !== "") return customTitle.slice(0, TITLE_MAX);
  if (firstUserMessageJson === null) return null;
  const parsed = parsedUserMessageSchema.safeParse(JSON.parse(firstUserMessageJson));
  if (!parsed.success) return null;
  if (parsed.data.kind === "command") {
    const args = parsed.data.commandArgs?.trim() ?? "";
    return `${parsed.data.commandName}${args === "" ? "" : ` ${args}`}`.slice(0, TITLE_MAX);
  }
  if (parsed.data.kind !== "text") return null;
  return parsed.data.content.trim().slice(0, TITLE_MAX);
};
