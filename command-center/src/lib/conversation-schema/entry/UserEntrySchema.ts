import { z } from "zod";
import { UserMessageSchema } from "../message/UserMessageSchema.ts";
import { BaseEntrySchema } from "./BaseEntrySchema.ts";

export const UserEntrySchema = BaseEntrySchema.extend({
  // discriminator
  type: z.literal("user"),

  // required
  message: UserMessageSchema,

  // optional: who sent it; a message from another session carries its text as sent in `body`
  origin: z.object({ kind: z.string(), body: z.string().optional() }).optional(),

  // optional: where the turn came from: "human" typed by a person, "sdk" sent by a program, and
  // others ("peer", "task_notification", "system", "scheduled") from no one in particular
  turnOrigin: z.string().optional(),
});

export type UserEntry = z.infer<typeof UserEntrySchema>;
