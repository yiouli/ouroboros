/* oxlint-disable no-restricted-imports */
/* Exception: node:sqlite is required by drizzle node-sqlite driver; node:url fileURLToPath is required for cross-platform file-URL-to-path conversion (URL.pathname produces "/C:/..." on Windows which fs APIs then resolve to "C:\\C:\\..."). */
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FileSystem, Path } from "@effect/platform";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { Context, Effect, Layer } from "effect";
import { ApplicationContext } from "../../core/platform/services/ApplicationContext.ts";
import { attachTranscriptsDb } from "../../core/transcript-store/schema.ts";
import { indexDirectory } from "./indexDir.ts";
import * as schema from "./schema.ts";

const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url));
/**
 * Opens the cache at `cacheDbPath` and attaches the transcript store at `transcriptsDbPath`, which
 * only the index worker writes (design §6.3).
 */
export const initDbAtPath = (
  cacheDbPath: string,
  transcriptsDbPath: string,
): { db: DrizzleDb; rawDb: DatabaseSync; transcriptsDbPath: string } => {
  const sqlite = new DatabaseSync(cacheDbPath);
  sqlite.exec("PRAGMA journal_mode = WAL");
  // node:sqlite commits on the event loop. With FULL every commit waits for an fsync, which takes
  // 100 ms or more on a busy disk. In WAL mode NORMAL never corrupts the file; a power loss can drop
  // only the last commits, and this cache rebuilds whatever it lost from the transcripts.
  sqlite.exec("PRAGMA synchronous = NORMAL");
  // After a checkpoint resets the write-ahead log, cut it back to 64 MiB instead of keeping the
  // largest size it ever reached.
  sqlite.exec("PRAGMA journal_size_limit = 67108864");
  sqlite.exec("PRAGMA foreign_keys = ON");

  const db = drizzle({ client: sqlite, schema });
  migrate(db, { migrationsFolder });
  attachTranscriptsDb(sqlite, transcriptsDbPath);

  return { db, rawDb: sqlite, transcriptsDbPath };
};

export type DrizzleDb = NodeSQLiteDatabase<typeof schema>;

export class DrizzleService extends Context.Tag("DrizzleService")<
  DrizzleService,
  {
    readonly db: DrizzleDb;
    readonly rawDb: DatabaseSync;
    /** The attached transcript store's file, or null for an in-memory cache. */
    readonly transcriptsDbPath: string | null;
  }
>() {
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const context = yield* ApplicationContext;
      const claudeCodePaths = yield* context.claudeCodePaths;

      const homeDirectory = path.dirname(claudeCodePaths.globalClaudeDirectoryPath);
      const dbDirPath = indexDirectory(homeDirectory);
      const dbPath = path.resolve(dbDirPath, "cache.db");
      const transcriptsDbPath = path.resolve(dbDirPath, "transcripts.db");

      yield* fs.makeDirectory(dbDirPath, { recursive: true });

      const dbResult = yield* Effect.either(
        Effect.try({
          try: () => initDbAtPath(dbPath, transcriptsDbPath),
          catch: (error) => error,
        }),
      );

      if (dbResult._tag === "Right") {
        return dbResult.right;
      }

      const error = dbResult.left;
      yield* Effect.logWarning(
        `[DrizzleService] Migration failed, recreating cache DB: ${error instanceof Error ? error.message : String(error)}`,
      );

      try {
        new DatabaseSync(dbPath).close();
      } catch {
        // ignore
      }

      for (const suffix of ["", "-wal", "-shm"]) {
        yield* fs
          .remove(`${dbPath}${suffix}`, { force: true })
          .pipe(Effect.catchAll(() => Effect.void));
      }

      return initDbAtPath(dbPath, transcriptsDbPath);
    }),
  );
}
