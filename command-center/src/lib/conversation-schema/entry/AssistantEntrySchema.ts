import { z } from "zod";
import { AssistantMessageSchema } from "../message/AssistantMessageSchema.ts";
import { BaseEntrySchema } from "./BaseEntrySchema.ts";

export const AssistantEntrySchema = BaseEntrySchema.extend({
  // discriminator
  type: z.literal("assistant"),

  // required
  message: AssistantMessageSchema,

  // optional
  requestId: z.string().optional(),
  isApiErrorMessage: z.boolean().optional(),
  /** Why the turn failed, on an error reply, such as `authentication_failed` (GH-492). */
  error: z.string().optional(),
  /** What the failed request returned, such as when a usage limit resets, in seconds (GH-670). */
  apiErrorParams: z
    .looseObject({
      rate_limit_info: z.looseObject({ resetsAt: z.number().optional() }).optional(),
    })
    .optional(),
  usage: z
    .object({
      input_tokens: z.number(),
      output_tokens: z.number(),
    })
    .optional(),
});

export type AssistantEntry = z.infer<typeof AssistantEntrySchema>;
