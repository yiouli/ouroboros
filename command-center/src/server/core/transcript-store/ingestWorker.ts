/* oxlint-disable no-restricted-imports */
/* Exception: a worker thread's entry point has no Effect runtime; it talks to the main thread through node:worker_threads. */
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { createIngester, type IndexRequest } from "./ingestCore.ts";
import { openTranscriptsDb } from "./schema.ts";

// The index worker (design §6.3): the only writer of transcripts.db. Requests arrive in order and are
// handled one at a time, so a delete and a later read of the same session can't cross.

type Envelope = { id: number; request: IndexRequest };

/** How often the worker checkpoints the cache's write-ahead log for the main thread. */
const CHECKPOINT_MS = 5000;

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TranscriptStore passes these
const { dbPath, cacheDbPath } = workerData as { dbPath: string; cacheDbPath?: string };
const ingester = createIngester(openTranscriptsDb(dbPath));

// The main thread's connection runs no checkpoints of its own; a passive one here never waits on
// it, and copies what its commits wrote into cache.db off the event loop. It runs on a timer and
// between requests, since one long transcript holds the timer back.
const cache =
  cacheDbPath !== undefined && cacheDbPath !== "" ? new DatabaseSync(cacheDbPath) : undefined;
let lastCheckpoint = 0;
const checkpointCache = () => {
  if (cache === undefined || Date.now() - lastCheckpoint < CHECKPOINT_MS) return;
  lastCheckpoint = Date.now();
  try {
    cache.exec("PRAGMA wal_checkpoint(PASSIVE)");
  } catch {
    // The next attempt tries again.
  }
};
if (cache !== undefined) setInterval(checkpointCache, CHECKPOINT_MS);

parentPort?.on("message", ({ id, request }: Envelope) => {
  try {
    parentPort?.postMessage({ id, ok: true, result: ingester.handle(request) });
    checkpointCache();
  } catch (error) {
    parentPort?.postMessage({
      id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
