import { z } from "zod";
import { ConversationSchema } from "../../../../lib/conversation-schema/index.ts";
import type { ErrorJsonl, ExtendedConversation } from "../../types.ts";

/**
 * The `type` values some member of the schema accepts, or null when a member's `type` is not a
 * literal. A line of any other type fails the schema, and finding that out through `safeParse`
 * means trying every member and building their issues, which costs more than reading the line.
 */
export const literalTypesOf = (schema: unknown): ReadonlySet<unknown> | null => {
  if (schema instanceof z.ZodUnion) {
    const all = new Set<unknown>();
    for (const option of schema.options) {
      const types = literalTypesOf(option);
      if (types === null) return null;
      for (const type of types) all.add(type);
    }
    return all;
  }
  if (schema instanceof z.ZodObject) {
    const type: unknown = schema.shape["type"];
    return type instanceof z.ZodLiteral ? new Set(type.values) : null;
  }
  return null;
};

const knownTypes = literalTypesOf(ConversationSchema);

const hasKnownType = (parsed: unknown): boolean =>
  knownTypes === null ||
  (typeof parsed === "object" &&
    parsed !== null &&
    "type" in parsed &&
    knownTypes.has(parsed.type));

export const parseJsonl = (content: string): ExtendedConversation[] => {
  const lines = content
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "");

  return lines.map((line, index) => {
    // First, try to parse the JSON
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const errorData: ErrorJsonl = {
        type: "x-error",
        line,
        lineNumber: index + 1,
      };
      return errorData;
    }

    // Then validate with Zod schema
    const result = hasKnownType(parsed)
      ? ConversationSchema.safeParse(parsed)
      : { success: false as const };
    if (!result.success) {
      const errorData: ErrorJsonl = {
        type: "x-error",
        line,
        lineNumber: index + 1,
      };
      return errorData;
    }

    return result.data;
  });
};
