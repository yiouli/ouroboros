import type { Messenger } from "@pixie/command-center-relay";
import { dropLegacySlack, legacySlack } from "./ChatDb.ts";

/**
 * The one-time clean-up at connect (quiet-slack design): each dashboard an earlier build pinned is
 * unpinned and deleted, and each session channel archived; then their tables go. A message or
 * channel already gone counts as done; any other failure leaves the tables for the next connect.
 */
export const cleanUpLegacySlack = async (deps: {
  /** chat.db, as `openChatDb` opens it. */
  db: Parameters<typeof legacySlack>[0];
  messenger: Pick<Messenger, "unpin" | "delete" | "archiveChannel">;
  log?: (message: string) => void;
}): Promise<void> => {
  const { dashboards, channels } = legacySlack(deps.db);
  try {
    for (const d of dashboards) {
      if (d.message_id === null) continue;
      const at = { channel: d.channel, id: d.message_id };
      await deps.messenger.unpin(at);
      await deps.messenger.delete(at);
    }
    for (const channel of channels) await deps.messenger.archiveChannel({ id: channel });
  } catch (error) {
    deps.log?.(`clean-up of dashboards and session channels: ${String(error)}`);
    return;
  }
  dropLegacySlack(deps.db);
};
