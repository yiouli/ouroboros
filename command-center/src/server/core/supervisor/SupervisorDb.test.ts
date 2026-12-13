import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    db.keepAnswers(new Set(["work:w2 " + OPENED]));
    expect(db.answerOf("work:w1", "later")).toBeNull();
    expect(db.answerOf("work:w2", OPENED)?.words).toBe("No");
    db.close();
  });
});
