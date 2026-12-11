import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { RunRecord } from "./RunRecord.ts";
import { SettingsStore } from "./SettingsStore.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const S4 = "44444444-4444-4444-8444-444444444444";
const S5 = "55555555-5555-4555-8555-555555555555";

const stateDir = () => mkdtempSync(join(tmpdir(), "cc-run-record-"));

/** A chat.db with one chat thread, shaped as ChatDb creates it. */
const writeChatDb = (file: string, sessionId: string) => {
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE chat_threads (session_id TEXT NOT NULL, person TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, project_dir TEXT NOT NULL, dormant INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, person))",
  );
  db.prepare(
    "INSERT INTO chat_threads (session_id, person, channel, root, project_dir) VALUES (?, 'U1', 'D1', '1.0', '/work/app')",
  ).run(sessionId);
  // A thread made ahead for the dashboard, never opened: the service didn't run its session.
  db.prepare(
    "INSERT INTO chat_threads (session_id, person, channel, root, project_dir, dormant) VALUES (?, 'U1', 'D1', '3.0', '/work/app', 1)",
  ).run(S5);
  db.exec(
    "CREATE TABLE removed_threads (channel TEXT NOT NULL, root TEXT NOT NULL, session_id TEXT NOT NULL, person TEXT NOT NULL, removed_at INTEGER NOT NULL, PRIMARY KEY (channel, root))",
  );
  db.prepare(
    "INSERT INTO removed_threads (channel, root, session_id, person, removed_at) VALUES ('D1', '2.0', ?, 'U1', 0)",
  ).run(S4);
  db.close();
};

describe("RunRecord", () => {
  it("opens on an empty state folder, with no settings table and no chat.db, as an empty record", () => {
    const dir = stateDir();
    const record = RunRecord.open(join(dir, "runner.db"), join(dir, "chat.db"));
    expect(record.has(S1)).toBe(false);
  });

  it("seeds the sessions of the settings record and the chat threads, removed ones too, once, when it is first created", () => {
    const dir = stateDir();
    const runnerDb = join(dir, "runner.db");
    const chatDb = join(dir, "chat.db");
    const settings = new SettingsStore(runnerDb);
    settings.put(S1, { model: "opus", effort: null, permissionMode: null });
    settings.put(S2, { model: null, effort: null, permissionMode: "auto" });
    settings.close();
    writeChatDb(chatDb, S3);

    const record = RunRecord.open(runnerDb, chatDb);
    // S4's only thread was removed when it was archived.
    expect([S1, S2, S3, S4].map((id) => record.has(id))).toEqual([true, true, true, true]);
    expect(record.has(S5)).toBe(false);

    // Emptied after its creation, the record is not seeded again.
    const db = new DatabaseSync(runnerDb);
    db.exec("DELETE FROM run_sessions");
    db.close();
    const again = RunRecord.open(runnerDb, chatDb);
    expect([S1, S2, S3].map((id) => again.has(id))).toEqual([false, false, false]);
  });

  it("keeps an added session across a new record on the same file, and tells listeners only of a new one", () => {
    const dir = stateDir();
    const runnerDb = join(dir, "runner.db");
    const record = RunRecord.open(runnerDb, null);
    const added: string[] = [];
    record.onAdd((id) => added.push(id));
    record.add(S1, "web");
    record.add(S1, "chat");
    expect(added).toEqual([S1]);
    expect(RunRecord.open(runnerDb, null).has(S1)).toBe(true);
  });

  it("lists every session it holds with when it first ran, for the supervisor", () => {
    const record = RunRecord.open(join(stateDir(), "runner.db"), null);
    const before = Date.now();
    record.add(S1, "web");
    record.add(S2, "chat");
    const entries = record.entries();
    expect(entries.map((e) => e.sessionId).toSorted()).toEqual([S1, S2]);
    for (const e of entries) expect(e.firstRunAt).toBeGreaterThanOrEqual(before);
  });
});
