import type { DocumentBlockParam, ImageBlockParam } from "@anthropic-ai/sdk/resources";
import type { UserContent } from "../../runner/claudeProcess.ts";

export type UserMessageInput = {
  text: string;
  images?: readonly ImageBlockParam[];
  documents?: readonly DocumentBlockParam[];
};

/** A message from the web app as the content of a `claude -p` user turn: text, or text with attachments. */
export const toUserContent = (input: UserMessageInput): UserContent => {
  const { images = [], documents = [] } = input;
  if (images.length === 0 && documents.length === 0) return input.text;
  return [{ type: "text", text: input.text }, ...images, ...documents];
};
