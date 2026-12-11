/* oxlint-disable no-restricted-imports */
/* Exception: this runs in the index worker, outside any Effect layer, and reads transcripts with node:fs's synchronous calls, which block only the worker. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parseJsonl } from "../claude-code/functions/parseJsonl.ts";
import {
  emptyIngestState,
  foldConversations,
  type IngestState,
  needsReread,
  parseIngestState,
} from "../sync/functions/ingestState.ts";

/** The most transcript one commit covers (design §6.3). */
const READ_CHUNK = 1024 * 1024;

export type IngestRequest = {
  filePath: string;
  kind: "session" | "agent";
  sessionId: string;
};

export type IngestResult = { state: IngestState; lineCount: number };

export type IndexRequest =
  | ({ op: "ingest" } & IngestRequest)
  | { op: "deleteSessions"; sessionIds: string[] };

const NEWLINE = 0x0a;

const isCompleteJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

type RecordRow = { inode: number; ingested_bytes: number; line_count: number; state_json: string };

/** The store's writes, against a connection to `transcripts.db`; every call is synchronous. */
export const createIngester = (db: DatabaseSync) => {
  const selectRecord = db.prepare(
    "SELECT inode, ingested_bytes, line_count, state_json FROM ingest_records WHERE file_path = ?",
  );
  const upsertRecord = db.prepare(
    `INSERT INTO ingest_records (file_path, session_id, kind, inode, ingested_bytes, line_count, state_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (file_path) DO UPDATE SET session_id = excluded.session_id, kind = excluded.kind,
         inode = excluded.inode, ingested_bytes = excluded.ingested_bytes,
         line_count = excluded.line_count, state_json = excluded.state_json`,
  );
  const deleteSessionRecords = db.prepare("DELETE FROM ingest_records WHERE session_id = ?");

  const inTransaction = (write: () => void) => {
    db.exec("BEGIN");
    try {
      write();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  /**
   * Reads a file from where the last read stopped and folds the new complete lines, saving
   * the read record after each piece, so an interrupted read
   * resumes where it stopped.
   */
  const ingest = ({ filePath, kind, sessionId }: IngestRequest): IngestResult => {
    const fd = openSync(filePath, "r");
    try {
      const stat = fstatSync(fd);
      const size = stat.size;
      const inode = stat.ino;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the row's columns are the SELECT's
      const previous = selectRecord.get(filePath) as RecordRow | undefined;
      // A shorter or replaced file is no longer the one already folded: read it from the start.
      // So is one folded by a build before the last typed time (design §6.5).
      const restart =
        previous === undefined ||
        previous.inode !== inode ||
        size < previous.ingested_bytes ||
        needsReread(previous.state_json);
      let offset = restart ? 0 : previous.ingested_bytes;
      let lineCount = restart ? 0 : previous.line_count;
      let state = restart ? emptyIngestState() : parseIngestState(previous.state_json);
      const saveRecord = () =>
        upsertRecord.run(
          filePath,
          sessionId,
          kind,
          inode,
          offset,
          lineCount,
          JSON.stringify(state),
        );

      let want = READ_CHUNK;
      while (offset < size) {
        const buffer = new Uint8Array(Math.min(want, size - offset));
        const n = readSync(fd, buffer, 0, buffer.length, offset);
        if (n === 0) break;
        const bytes = buffer.subarray(0, n);
        const last = bytes.lastIndexOf(NEWLINE);
        let consumed = last + 1;
        let text = consumed > 0 ? new TextDecoder().decode(bytes.subarray(0, consumed)) : "";
        if (consumed === 0) {
          if (offset + n < size) {
            // One line longer than the piece: read a larger piece from the same place.
            want *= 2;
            continue;
          }
          // The end of the file without a newline: a complete entry counts, a half-written one waits.
          const tail = new TextDecoder().decode(bytes);
          if (!isCompleteJson(tail)) break;
          text = tail;
          consumed = n;
        }
        const conversations = parseJsonl(text);
        const folded = foldConversations(state, conversations, lineCount);
        state = folded.state;
        lineCount += conversations.length;
        offset += consumed;
        want = READ_CHUNK;
        saveRecord();
      }
      // A file with nothing to fold still gets a record, so it isn't taken for unread.
      if (restart) saveRecord();
      return { state, lineCount };
    } finally {
      closeSync(fd);
    }
  };

  const deleteSessions = (sessionIds: string[]) =>
    inTransaction(() => {
      for (const sessionId of sessionIds) {
        deleteSessionRecords.run(sessionId);
      }
    });

  const handle = (request: IndexRequest): IngestResult | null => {
    switch (request.op) {
      case "ingest":
        return ingest(request);
      case "deleteSessions":
        deleteSessions(request.sessionIds);
        return null;
      default:
        return request satisfies never;
    }
  };

  return { ingest, deleteSessions, handle };
};
