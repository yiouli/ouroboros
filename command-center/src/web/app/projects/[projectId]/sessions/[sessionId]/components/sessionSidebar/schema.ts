import { z } from "zod";

export const tabSchema = z.enum([
  "sessions",
  "context",
  "work",
  "mcp",
  "tasks",
  "scheduler",
  "settings",
  "system-info",
]);

export type Tab = z.infer<typeof tabSchema>;
