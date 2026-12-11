import { describe, expect, it } from "vitest";
import { answerFor, type QueueRequest, viewOf, withoutDead, zombie } from "./queueState.ts";

const request = (id: string, pid: number): QueueRequest => ({
  id,
  pid,
  label: `job ${id}`,
  repo: "/work/app",
  session: null,
  at: "2026-12-10T10:00:00.000Z",
});

describe("answerFor", () => {
  const queue = [request("a", 1), request("b", 2), request("c", 3)];

  it("grants the first request in line", () => {
    expect(answerFor(queue, "a")).toEqual({ id: "a", state: "granted" });
  });

  it("tells a later request how many are ahead of it and who holds the resource", () => {
    expect(answerFor(queue, "c")).toEqual({
      id: "c",
      state: "waiting",
      ahead: 2,
      holder: {
        pid: 1,
        label: "job a",
        repo: "/work/app",
        session: null,
        at: "2026-12-10T10:00:00.000Z",
      },
    });
  });

  it("says a request no longer in line is gone", () => {
    expect(answerFor(queue, "z")).toEqual({ id: "z", state: "gone" });
  });
});

describe("withoutDead", () => {
  it("drops each request whose process has exited, so the next one in line holds the resource", () => {
    const queue = [request("a", 1), request("b", 2), request("c", 3)];
    const left = withoutDead(queue, (pid) => pid !== 1);
    expect(left.map((r) => r.id)).toEqual(["b", "c"]);
    expect(answerFor(left, "b").state).toBe("granted");
  });
});

describe("zombie", () => {
  it("reads the state after the command, even when the command holds a paren and a space", () => {
    expect(zombie("4242 (node) Z 1 4242 4242 0 -1")).toBe(true);
    expect(zombie("4242 (sh -c (x) y) S 1 4242 4242 0 -1")).toBe(false);
  });
});

describe("viewOf", () => {
  it("names the holder and the waiters in order, without their ids", () => {
    const view = viewOf([request("a", 1), request("b", 2)]);
    expect(view.holder?.label).toBe("job a");
    expect(view.waiting.map((w) => w.label)).toEqual(["job b"]);
    expect(JSON.stringify(view)).not.toContain('"id"');
  });

  it("has no holder when nobody is in line", () => {
    expect(viewOf([])).toEqual({ holder: null, waiting: [] });
  });
});
