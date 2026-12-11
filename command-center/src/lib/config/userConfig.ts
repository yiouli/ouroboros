import z from "zod";
import { localeSchema } from "../i18n/schema.ts";

export const userConfigSchema = z.object({
  enterKeyBehavior: z
    .enum(["shift-enter-send", "enter-send", "command-enter-send"])
    .optional()
    .default("shift-enter-send"),
  locale: localeSchema.optional().default("en"),
  theme: z.enum(["light", "dark", "system"]).optional().default("system"),
  findHotkey: z.enum(["ctrl-f", "command-f"]).optional().default("command-f"),
  autoScheduleContinueOnRateLimit: z.boolean().optional().default(false),
  modelChoices: z.array(z.string()).optional().default(["default", "haiku", "sonnet", "opus"]),
});

export const defaultUserConfig = userConfigSchema.parse({});

export type UserConfig = z.infer<typeof userConfigSchema>;
