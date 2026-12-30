import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SupervisorDb } from "./SupervisorDb.ts";

const T0 = new Date(2026, 11, 13, 9, 0).getTime();
const OPENED = "2026-12-13T08:00:00.000Z";

describe("a blocker's answer state", () => {
  it("keeps the owner's words and the state, updates it in place, and survives reopening the database", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-answers-")), "supervisor.db");
    const db = SupervisorDb.open(file);
    expect(db.answerOf("work:w1", OPENED)).toBeNull();
    db.setAnswer("work:w1", OPENED, "Staging", "sent", T0);
    db.setAnswer("work:w1", OPENED, "Staging", "delivered", T0 + 1000);
    db.close();
    const again = SupervisorDb.open(file);
    expect(again.answerOf("work:w1", OPENED)).toEqual({
      work_key: "work:w1",
      opened_at: OPENED,
      words: "Staging",
      state: "delivered",
      at: T0 + 1000,
    });
    again.close();
  });

  it("forgets one answer when its delivery fails, and every answer whose blocker is no longer open", () => {
    const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "cc-answers-")), "s.db"));
    db.setAnswer("work:w1", OPENED, "Staging", "sent", T0);
    db.setAnswer("work:w1", "later", "Yes", "delivered", T0);
    db.setAnswer("work:w2", OPENED, "No", "delivered", T0);
    db.removeAnswer("work:w1", OPENED);
    expect(db.answerOf("work:w1", OPENED)).toBeNull();
    db.keepAnswers(new Set(["work:w2 " + OPENED]), new Set(["work:w1", "work:w2"]));
    expect(db.answerOf("work:w1", "later")).toBeNull();
    expect(db.answerOf("work:w2", OPENED)?.words).toBe("No");
    db.close();
  });
});

describe("a build's root", () => {
  it("takes the build its card shows when the database opens, as a row an earlier release left on the ticket's first build", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-roots-")), "supervisor.db");
    const db = SupervisorDb.open(file);
    const root = (ts: string, text: string) =>
      db.addSent({ workKey: "work:w1", kind: "root", channel: "D1", ts, sentAt: T0, text });
    root("1", JSON.stringify({ workKey: "work:w2" }));
    root("2", "a root from before status cards");
    root("3", JSON.stringify({ name: "GH-3" }));
    db.close();
    const again = SupervisorDb.open(file);
    expect(again.roots().map((r) => r.work_key)).toEqual(["work:w2", "work:w1", "work:w1"]);
    again.close();
  });
});

describe("the owner's handled messages", () => {
  it("reads the newest by the time it was sent, also from a database an earlier release wrote with Slack's ids alone", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-handled-")), "supervisor.db");
    const old = new DatabaseSync(file);
    old.exec(
      "CREATE TABLE handled (ts TEXT PRIMARY KEY, thread_ts TEXT, handled_at INTEGER NOT NULL)",
    );
    old
      .prepare("INSERT INTO handled (ts, thread_ts, handled_at) VALUES (?, NULL, ?)")
      .run("1800000000.000100", T0);
    old.close();
    const db = SupervisorDb.open(file);
    expect(db.newestHandled()).toBe(1_800_000_000_000);
    db.markHandled("1594312336180519035", null, T0, 1_800_000_500_000);
    expect(db.newestHandled()).toBe(1_800_000_500_000);
    db.close();
  });
});
