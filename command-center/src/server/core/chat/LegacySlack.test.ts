import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeMessenger } from "@pixie/command-center-relay/testing";
import { describe, expect, it } from "vitest";
import { legacySlack, openChatDb } from "./ChatDb.ts";
import { cleanUpLegacySlack } from "./LegacySlack.ts";

/** chat.db as an earlier build left it, with two dashboards and two session channels. */
const earlierDb = () => {
  const db = openChatDb(join(mkdtempSync(join(tmpdir(), "cc-legacy-")), "chat.db"));
  db.exec(`
    CREATE TABLE dashboards (project_dir TEXT PRIMARY KEY, channel TEXT NOT NULL, message_id TEXT);
    INSERT INTO dashboards VALUES ('/w/app', 'C1', '1.1'), ('/w/new', 'C2', NULL);
    CREATE TABLE session_channels (session_id TEXT PRIMARY KEY, channel TEXT NOT NULL);
    INSERT INTO session_channels VALUES ('s1', 'G1'), ('s2', 'G2');
    CREATE TABLE archived_channels (channel TEXT PRIMARY KEY, session_id TEXT NOT NULL);
  `);
  return db;
};

const tables = (db: ReturnType<typeof openChatDb>) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => String(r["name"]));

describe("the one-time clean-up of dashboards and session channels", () => {
  it("unpins and deletes each dashboard, archives each session channel, then drops their tables", async () => {
    const db = earlierDb();
    const messenger = new FakeMessenger();
    await cleanUpLegacySlack({ db, messenger });
    expect(messenger.calls.filter((c) => c.method === "unpin").map((c) => c.args[0])).toEqual([
      { channel: "C1", id: "1.1" },
    ]);
    expect(messenger.deleted).toEqual([{ channel: "C1", id: "1.1" }]);
    expect(messenger.archived).toEqual(["G1", "G2"]);
    expect(tables(db)).not.toContain("dashboards");
    expect(tables(db)).not.toContain("session_channels");
    expect(tables(db)).not.toContain("archived_channels");
    // The next connect finds nothing to clean.
    await cleanUpLegacySlack({ db, messenger });
    expect(messenger.archived).toHaveLength(2);
  });

  it("keeps the tables for the next connect when Slack fails", async () => {
    const db = earlierDb();
    const messenger = new FakeMessenger();
    messenger.archiveChannel = () => Promise.reject(new Error("ratelimited"));
    const logged: string[] = [];
    await cleanUpLegacySlack({ db, messenger, log: (m) => logged.push(m) });
    expect(legacySlack(db).channels).toEqual(["G1", "G2"]);
    expect(logged.join("\n")).toContain("ratelimited");
  });
});
