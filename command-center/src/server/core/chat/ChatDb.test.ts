import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  dropLegacySlack,
  Inbox,
  legacySlack,
  openChatDb,
  relaySessionIds,
  TakeoverPrompts,
  Threads,
  type ThreadRow,
} from "./ChatDb.ts";

const row = (session: string, extra: Partial<ThreadRow> = {}): ThreadRow => ({
  session_id: session,
  person: "U0OWNER",
  channel: "D1",
  root: `${session}.0`,
  project_dir: "/w/app",
  mirrored_entry: null,
  pending_start: false,
  status_message: null,
  ...extra,
});

describe("chat_threads (design §9, §11.1)", () => {
  it("adds link and dormant to a file an earlier build made, keeping its rows as opened threads", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db");
    const old = new DatabaseSync(file);
    old.exec(
      "CREATE TABLE chat_threads (session_id TEXT NOT NULL, person TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, project_dir TEXT NOT NULL, mirrored_entry TEXT, mirrored_at INTEGER, pending_start INTEGER NOT NULL DEFAULT 0, status_message TEXT, PRIMARY KEY (session_id, person)); PRAGMA user_version = 1;",
    );
    old
      .prepare(
        "INSERT INTO chat_threads (session_id, person, channel, root, project_dir) VALUES ('s1', 'U0OWNER', 'D1', '1.0', '/w/app')",
      )
      .run();
    old.close();
    const threads = new Threads(openChatDb(file));
    expect(threads.get("s1", "U0OWNER")).toMatchObject({ dormant: false, link: null });
    expect(threads.forSession("s1")).toHaveLength(1);
    // Opening it twice adds nothing twice.
    expect(new Threads(openChatDb(file)).get("s1", "U0OWNER")?.root).toBe("1.0");
  });

  it("keeps dormant threads out of the opened-thread reads, and opens them", () => {
    const threads = new Threads(
      openChatDb(join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db")),
    );
    expect(threads.insert(row("s1", { dormant: true, link: "https://x/1" }))).toBe(true);
    expect(threads.insert(row("s1"))).toBe(false);
    threads.insert(row("s2", { status_message: "9.0" }));
    expect(threads.forSession("s1")).toEqual([]);
    expect(threads.allThreads().map((r) => r.session_id)).toEqual(["s2"]);
    expect(threads.withStatusLine().map((r) => r.session_id)).toEqual(["s2"]);
    expect(threads.everyFor("s1").map((r) => r.dormant)).toEqual([true]);
    threads.markOpened("s1", "U0OWNER");
    expect(threads.forSession("s1")).toHaveLength(1);
  });

  it("finds a project's ready New session thread", () => {
    const threads = new Threads(
      openChatDb(join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db")),
    );
    expect(threads.readyNewSession("/w/app", "U0OWNER")).toBeNull();
    threads.insert(row("n1", { pending_start: true, dormant: true, link: "https://x/n1" }));
    threads.insert(row("n0", { pending_start: true }));
    expect(threads.readyNewSession("/w/app", "U0OWNER")?.session_id).toBe("n1");
    expect(threads.readyNewSession("/w/other", "U0OWNER")).toBeNull();
  });
});

describe("an earlier build's dashboards and session channels (quiet-slack)", () => {
  it("keeps them in a file an earlier build made for the clean-up, until it drops them", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db");
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE dashboards (project_dir TEXT PRIMARY KEY, channel TEXT NOT NULL, message_id TEXT);
      INSERT INTO dashboards VALUES ('/w/app', 'C1', '1.1');
      CREATE TABLE session_channels (session_id TEXT PRIMARY KEY, channel TEXT NOT NULL);
      INSERT INTO session_channels VALUES ('s1', 'G1');
      PRAGMA user_version = 1;
    `);
    old.close();
    const db = openChatDb(file);
    expect(legacySlack(db)).toEqual({
      dashboards: [{ channel: "C1", message_id: "1.1" }],
      channels: ["G1"],
    });
    dropLegacySlack(db);
    expect(legacySlack(openChatDb(file))).toEqual({ dashboards: [], channels: [] });
  });

  it("finds none in a new file", () => {
    const db = openChatDb(join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db"));
    expect(legacySlack(db)).toEqual({ dashboards: [], channels: [] });
  });
});

describe("take-over questions (GH-717)", () => {
  const queued = (message_id: string, queued_at: number) => ({
    message_id,
    session_id: "s1",
    channel: "G1",
    root: "",
    queued_at,
  });

  it("adds takeover and text to an earlier build's queued_messages, keeping its rows", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db");
    const old = new DatabaseSync(file);
    old.exec(
      "CREATE TABLE queued_messages (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL, queued_at INTEGER NOT NULL); PRAGMA user_version = 1;",
    );
    old
      .prepare(
        "INSERT INTO queued_messages (message_id, session_id, channel, root, queued_at) VALUES ('m0', 's1', 'G1', '', 1)",
      )
      .run();
    old.close();
    const inbox = new Inbox(openChatDb(file));
    expect(inbox.queuedFor("s1")).toEqual([{ ...queued("m0", 1), takeover: false, text: null }]);
    // Opening it again adds nothing twice.
    expect(new Inbox(openChatDb(file)).queuedFor("s1")).toHaveLength(1);
  });

  it("keeps a held message's text under the question, out of the queue Claude Code's replays drain", () => {
    const db = openChatDb(join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db"));
    const inbox = new Inbox(db);
    inbox.addQueued(queued("m2", 20));
    inbox.addQueued(queued("m1", 10));
    inbox.holdForTakeOver("m2", "second");
    inbox.holdForTakeOver("m1", "first");
    inbox.addQueued(queued("m3", 30));
    expect(inbox.takeoverFor("s1").map((m) => [m.message_id, m.text])).toEqual([
      ["m1", "first"],
      ["m2", "second"],
    ]);
    inbox.dropOldestQueued("s1");
    expect(inbox.queuedFor("s1").map((m) => m.message_id)).toEqual(["m1", "m2"]);
    // Released for its re-send after Stop it and send: still waiting, no longer on the question.
    inbox.releaseTakeOver("m1");
    expect(inbox.takeoverFor("s1").map((m) => m.message_id)).toEqual(["m2"]);
    expect(inbox.queuedFor("s1").find((m) => m.message_id === "m1")?.takeover).toBe(false);
  });

  it("keeps one open question per session until it is taken", () => {
    const prompts = new TakeoverPrompts(
      openChatDb(join(mkdtempSync(join(tmpdir(), "cc-chatdb-")), "chat.db")),
    );
    expect(prompts.put("s1", { channel: "G1", id: "7.0" }, 5)).toBe(true);
    expect(prompts.put("s1", { channel: "G1", id: "8.0" }, 6)).toBe(false);
    expect(prompts.get("s1")).toEqual({ channel: "G1", id: "7.0" });
    expect(prompts.all()).toEqual([{ sessionId: "s1", at: { channel: "G1", id: "7.0" } }]);
    expect(prompts.take("s1")).toEqual({ channel: "G1", id: "7.0" });
    expect(prompts.take("s1")).toBeNull();
    expect(prompts.get("s1")).toBeNull();
  });
});

describe("relays, left in files an earlier build made", () => {
  it("names the relay sessions it holds, and none when the table is missing", () => {
    const db = openChatDb(join(mkdtempSync(join(tmpdir(), "chatdb-")), "chat.db"));
    expect(relaySessionIds(db)).toEqual(new Set());
    db.exec(
      "CREATE TABLE relays (target_session_id TEXT PRIMARY KEY, relay_session_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
    db.prepare("INSERT INTO relays VALUES ('target', 'relay', 0)").run();
    expect(relaySessionIds(db)).toEqual(new Set(["relay"]));
    db.close();
  });
});
