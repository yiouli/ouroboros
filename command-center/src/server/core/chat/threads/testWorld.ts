/* oxlint-disable no-restricted-imports */
/* Exception: the thread tests open chat.db in a temp folder, as the service does. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StatusLine as Status } from "@pixie/command-center-relay";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { openChatDb, Threads } from "../ChatDb.ts";
import { StatusLine } from "./StatusLine.ts";

/** A fake messenger, a chat.db in a temp folder and a status line over them, for the thread tests. */
export const threadWorld = (
  statusOf: (sessionId: string) => Status = () => ({ status: "idle", since: 1 }),
) => {
  const messenger = new FakeMessenger();
  const db = openChatDb(join(mkdtempSync(join(tmpdir(), "cc-threads-")), "chat.db"));
  const threads = new Threads(db);
  const status = new StatusLine({ messenger, threads, statusOf });
  return { messenger, threads, status, db };
};

export const OWNER = { id: "U0OWNER" };
export const PROJECT = { id: "p1", dir: "/w/app", name: "app" };
