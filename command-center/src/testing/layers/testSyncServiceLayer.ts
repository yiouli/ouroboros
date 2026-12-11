import { Effect, Layer } from "effect";
import { type ISyncService, SyncService } from "../../server/core/sync/services/SyncService";

/** A SyncService whose methods do nothing unless a test overrides them. */
export const testSyncServiceLayer = (overrides?: Partial<ISyncService>) =>
  Layer.succeed(SyncService, {
    track: () => Effect.void,
    untrackAllBut: () => Effect.void,
    syncSessionFile: () => Effect.succeed(null),
    projectOfFolder: () => Effect.succeed(null),
    applySettings: () => Effect.succeed({ gained: [], lost: [] }),
    projectOfCwd: () => Effect.succeed(null),
    matchingFolders: () => Effect.succeed([]),
    folderMatches: () => Effect.succeed(false),
    ...overrides,
  });
