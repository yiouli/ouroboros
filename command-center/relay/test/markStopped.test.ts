import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { readStatusLines } from "../src/chat/stopped.js";
import { slackMarkStopped } from "../src/slack/markStopped.js";

describe("readStatusLines (GH-413, design §12)", () => {
  it("reads the status lines of the chat threads", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cc-stopped-"));
    const db = new DatabaseSync(join(stateDir, "chat.db"));
    db.exec(
      "CREATE TABLE chat_threads (session_id TEXT, person TEXT, channel TEXT, root TEXT, project_dir TEXT, status_message TEXT); CREATE TABLE session_channels (session_id TEXT, channel TEXT, status_message TEXT);",
    );
    db.exec("INSERT INTO chat_threads VALUES ('s1', 'U', 'D1', '1.0', '/w', '5.0'); INSERT INTO session_channels VALUES ('s2', 'G1', '6.0'), ('s3', 'G2', NULL);");
    db.close();
    expect(readStatusLines(stateDir)).toEqual([{ channel: "D1", id: "5.0" }]);
  });
});

describe("slackMarkStopped", () => {
  it("edits the Slack message to say the command center is not running", async () => {
    const updates: { channel: string; ts: string; text: string }[] = [];
    await slackMarkStopped(async (a) => {
      updates.push(a);
    })({ channel: "D1", id: "5.0" });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ channel: "D1", ts: "5.0" });
    expect(updates[0]?.text).toContain(":red_circle: Disconnected");
  });
});
