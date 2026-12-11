import { DatabaseSync } from "node:sqlite";
import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Either, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import { DrizzleService, initDbAtPath } from "../../lib/db/DrizzleService.ts";
import { emptyIngestState } from "../sync/functions/ingestState.ts";
import { TranscriptStore } from "./TranscriptStore.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";

const line = (text: string) =>
  `${JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    cwd: "/repo",
    sessionId: SESSION,
    version: "2.1.0",
    gitBranch: "",
    type: "user",
    message: { role: "user", content: text },
    uuid: crypto.randomUUID(),
    timestamp: "2026-10-25T00:00:00.000Z",
  })}\n`;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const drizzle = initDbAtPath(path.join(root, "cache.db"), path.join(root, "transcripts.db"));
  const filePath = path.join(root, `${SESSION}.jsonl`);
  yield* fs.writeFileString(filePath, line("find the needle") + line("and the haystack"));
  const layer = TranscriptStore.Live.pipe(Layer.provide(Layer.succeed(DrizzleService, drizzle)));
  // The lines the store's record says it folded, read through the cache's connection; 0 for none.
  const rows = () =>
    Number(
      drizzle.rawDb
        .prepare("SELECT line_count FROM ingest_records WHERE session_id = ?")
        .get(SESSION)?.["line_count"] ?? 0,
    );
  const request = { filePath, kind: "session" as const, sessionId: SESSION };
  return { drizzle, filePath, layer, rows, request };
});

// Each test starts the index worker from its TypeScript source, about 2 s on an idle machine; with the
// whole suite running in parallel that start alone can pass the default 5 s.
const WORKER_TEST_TIMEOUT_MS = 20_000;

describe(
  "TranscriptStore (docs/command-center/design.yaml §6.3)",
  { timeout: WORKER_TEST_TIMEOUT_MS },
  () => {
    it.scoped("the cache's connection reads the store and can't write it", () =>
      Effect.gen(function* () {
        const { drizzle, layer, rows, request } = yield* setup;
        const result = yield* Effect.flatMap(TranscriptStore, (index) =>
          index.ingest(request),
        ).pipe(Effect.provide(layer));
        expect(result.lineCount).toBe(2);
        expect(rows()).toBe(2);
        expect(() => drizzle.rawDb.exec("DELETE FROM ingest_records")).toThrow(/readonly/);
      }).pipe(Effect.provide(NodeContext.layer)),
    );

    it.scoped(
      "keeps an old search store's read records and deletes the store with its full-text rows",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const filePath = path.join(root, `${SESSION}.jsonl`);
          const text = line("already read") + line("by the old store");
          yield* fs.writeFileString(filePath, text);
          const old = new DatabaseSync(path.join(root, "search.db"));
          old.exec(`CREATE TABLE ingest_records (file_path TEXT PRIMARY KEY, session_id TEXT NOT NULL,
            kind TEXT NOT NULL, inode INTEGER NOT NULL, ingested_bytes INTEGER NOT NULL,
            line_count INTEGER NOT NULL, state_json TEXT NOT NULL)`);
          old.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(session_id UNINDEXED, content)");
          old.exec("INSERT INTO messages_fts VALUES ('s', 'old search row')");
          const { ino } = yield* fs.stat(filePath);
          // The record says 7 lines: a store that kept it reads nothing again and still says 7.
          old
            .prepare("INSERT INTO ingest_records VALUES (?, ?, 'session', ?, ?, 7, ?)")
            .run(
              filePath,
              SESSION,
              Number(Option.getOrElse(ino, () => 0)),
              text.length,
              JSON.stringify(emptyIngestState()),
            );
          old.close();

          const drizzle = initDbAtPath(
            path.join(root, "cache.db"),
            path.join(root, "transcripts.db"),
          );
          expect(yield* fs.exists(path.join(root, "search.db"))).toBe(false);
          const again = yield* Effect.flatMap(TranscriptStore, (store) =>
            store.ingest({ filePath, kind: "session", sessionId: SESSION }),
          ).pipe(
            Effect.provide(
              TranscriptStore.Live.pipe(Layer.provide(Layer.succeed(DrizzleService, drizzle))),
            ),
          );
          expect(again.lineCount).toBe(7);
        }).pipe(Effect.provide(NodeContext.layer)),
    );

    it.scoped("checkpoints the cache from the worker while it runs, and hands it back after", () =>
      Effect.gen(function* () {
        const { drizzle, layer } = yield* setup;
        const autocheckpoint = () =>
          drizzle.rawDb.prepare("PRAGMA wal_autocheckpoint").get()?.["wal_autocheckpoint"];
        yield* Effect.flatMap(TranscriptStore, () =>
          Effect.sync(() => expect(autocheckpoint()).toBe(0)),
        ).pipe(Effect.provide(layer));
        expect(autocheckpoint()).toBe(1000);
      }).pipe(Effect.provide(NodeContext.layer)),
    );

    it.scoped(
      "reads a file again from the start when its record predates the last typed time",
      () =>
        Effect.gen(function* () {
          const { layer, rows, request } = yield* setup;
          const path = yield* Path.Path;
          yield* Effect.gen(function* () {
            const index = yield* TranscriptStore;
            yield* index.ingest(request);
            // A build before the field stored its state without it.
            const store = new DatabaseSync(
              path.join(path.dirname(request.filePath), "transcripts.db"),
            );
            const stored = store
              .prepare("SELECT state_json FROM ingest_records WHERE file_path = ?")
              .get(request.filePath);
            const state: unknown = JSON.parse(String(stored?.["state_json"]));
            const old = typeof state === "object" && state !== null ? { ...state } : {};
            Reflect.deleteProperty(old, "lastTypedAtMs");
            store
              .prepare("UPDATE ingest_records SET state_json = ? WHERE file_path = ?")
              .run(JSON.stringify(old), request.filePath);
            store.close();
            const again = yield* index.ingest(request);
            expect(again.state.lastTypedAtMs).toBe(Date.parse("2026-10-25T00:00:00.000Z"));
            expect(rows()).toBe(2);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeContext.layer)),
    );

    it.scoped("applies requests in the order sent", () =>
      Effect.gen(function* () {
        const { layer, rows, request } = yield* setup;
        yield* Effect.gen(function* () {
          const index = yield* TranscriptStore;
          yield* index.ingest(request);
          // A delete sent before a read: the read starts again from the start, with no duplicates.
          yield* Effect.all([index.deleteSessions([SESSION]), index.ingest(request)], {
            concurrency: "unbounded",
          });
          expect(rows()).toBe(2);
          // A read sent before a delete: nothing is left.
          yield* Effect.all([index.ingest(request), index.deleteSessions([SESSION])], {
            concurrency: "unbounded",
          });
          expect(rows()).toBe(0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeContext.layer)),
    );

    it.scoped("fails a request the worker can't do, and goes on to the next", () =>
      Effect.gen(function* () {
        const { layer, rows, request } = yield* setup;
        yield* Effect.gen(function* () {
          const index = yield* TranscriptStore;
          const missing = yield* Effect.either(
            index.ingest({ ...request, filePath: `${request.filePath}.gone` }),
          );
          expect(Either.isLeft(missing)).toBe(true);
          yield* index.ingest(request);
          expect(rows()).toBe(2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeContext.layer)),
    );
  },
);
