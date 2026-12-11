import { Worker } from "node:worker_threads";
import { Context, Effect, Layer } from "effect";
import { DrizzleService } from "../../lib/db/DrizzleService.ts";
import type { IndexRequest, IngestRequest, IngestResult } from "./ingestCore.ts";

type Reply =
  | { id: number; ok: true; result: IngestResult | null }
  | { id: number; ok: false; message: string };

// From source the worker is this folder's ingestWorker.ts; built, it is dist/ingestWorker.js.
const workerUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./ingestWorker.ts" : "./ingestWorker.js",
  import.meta.url,
);

/**
 * Sends the transcript store's writes to the index worker, the only writer of `transcripts.db`, so no
 * index write runs on the event loop (design §6.3). Its replies arrive once the writes committed.
 */
const LayerImpl = Effect.gen(function* () {
  const { rawDb, transcriptsDbPath } = yield* DrizzleService;
  if (transcriptsDbPath === null) {
    return yield* Effect.dieMessage(
      "TranscriptStore needs a transcripts.db file, not an in-memory one",
    );
  }
  const mainFile = rawDb
    .prepare("PRAGMA database_list")
    .all()
    .find((row) => row["name"] === "main")?.["file"];
  const cacheDbPath = typeof mainFile === "string" && mainFile !== "" ? mainFile : undefined;

  let worker: Worker | undefined;
  let nextId = 0;
  const pending = new Map<number, (reply: Reply) => void>();

  const failAll = (message: string) => {
    for (const [id, resume] of pending) resume({ id, ok: false, message });
    pending.clear();
  };

  // While a worker runs it checkpoints the cache's write-ahead log, so a commit on the event loop
  // never runs a checkpoint and its fsync (design §6.6). Once it exits, the cache checkpoints
  // its own log again, so the log can't grow without bound while no worker runs.
  const workerFor = (): Worker => {
    if (worker !== undefined) return worker;
    const started = new Worker(workerUrl, {
      workerData: { dbPath: transcriptsDbPath, cacheDbPath },
    });
    rawDb.exec("PRAGMA wal_autocheckpoint = 0");
    started.on("message", (reply: Reply) => {
      const resume = pending.get(reply.id);
      pending.delete(reply.id);
      resume?.(reply);
    });
    started.on("error", (error: Error) => failAll(`index worker failed: ${error.message}`));
    // A worker that exits fails what it holds; the next request starts a new one.
    started.on("exit", (code) => {
      if (worker === started) worker = undefined;
      if (worker === undefined) rawDb.exec("PRAGMA wal_autocheckpoint = 1000");
      failAll(`index worker exited with code ${code}`);
    });
    worker = started;
    return started;
  };

  const send = (request: IndexRequest): Effect.Effect<IngestResult | null, Error> =>
    Effect.async<IngestResult | null, Error>((resume) => {
      const id = nextId++;
      pending.set(id, (reply) =>
        resume(reply.ok ? Effect.succeed(reply.result) : Effect.fail(new Error(reply.message))),
      );
      workerFor().postMessage({ id, request });
    });

  workerFor();

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const running = worker;
      worker = undefined;
      await running?.terminate();
    }),
  );

  return {
    /** Reads a file from where the last read stopped, indexes it, and returns what it folded. */
    ingest: (request: IngestRequest): Effect.Effect<IngestResult, Error> =>
      send({ op: "ingest", ...request }).pipe(
        Effect.flatMap((result) =>
          result === null
            ? Effect.fail(new Error(`index worker sent no result for ${request.filePath}`))
            : Effect.succeed(result),
        ),
      ),
    /** Removes the sessions' read records. */
    deleteSessions: (sessionIds: string[]): Effect.Effect<void, Error> =>
      sessionIds.length === 0
        ? Effect.void
        : Effect.asVoid(send({ op: "deleteSessions", sessionIds })),
  };
});

export type ITranscriptStore = Effect.Effect.Success<typeof LayerImpl>;

export class TranscriptStore extends Context.Tag("TranscriptStore")<
  TranscriptStore,
  ITranscriptStore
>() {
  static readonly Live = Layer.scoped(this, LayerImpl);
}
