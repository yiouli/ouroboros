/**
 * `pixie-env lock`: the run waits for the turn up to its limit, runs the command only while it holds the turn,
 * stops the command when the turn is lost, and gives the turn back however the command ends.
 */
import { describe, expect, it } from "vitest";
import { LOCK_TIMEOUT_CODE, runLocked, type LockDeps } from "../src/lock.js";
import type { LockTurn } from "../src/protocol/control.js";

const free: LockTurn = { held: true, holder: { machine: "me", since: 0 }, ahead: 0 };
const busy: LockTurn = { held: false, holder: { machine: "other", since: 0 }, ahead: 0 };

function fake(turns: LockTurn[], exit = 0) {
  let now = 0;
  const log: string[] = [];
  const events: string[] = [];
  let tick: (() => void) | undefined;
  let finish!: (code: number) => void;
  let signal: ((s: NodeJS.Signals) => void) | undefined;
  const deps: LockDeps = {
    ask: async () => { events.push("ask"); return turns.length > 1 ? turns.shift()! : turns[0]!; },
    release: async () => void events.push("release"),
    spawn: () => {
      events.push("spawn");
      const done = new Promise<number>((r) => (finish = r));
      if (exit >= 0) queueMicrotask(() => finish(exit));
      return { done, kill: (s) => { events.push(`kill ${s}`); finish(143); } };
    },
    onSignal: (h) => { signal = h; return () => (signal = undefined); },
    every: (_ms, fn) => { tick = fn; return () => (tick = undefined); },
    sleep: async (ms) => void (now += ms),
    now: () => now,
    log: (m) => void log.push(m),
  };
  return { deps, log, events, tick: () => tick?.(), signal: (s: NodeJS.Signals) => signal?.(s) };
}

describe("pixie-env lock", () => {
  it("waits while another run holds the turn, then runs the command and gives the turn back", async () => {
    const f = fake([busy, busy, free], 3);
    expect(await runLocked(f.deps, { name: "slack", argv: ["x"], waitMs: 60_000 })).toBe(3);
    expect(f.events).toEqual(["ask", "ask", "ask", "spawn", "release"]);
    expect(f.log[0]).toMatch(/waiting for the turn, held by other/);
  });

  it("gives up after the wait without running the command", async () => {
    const f = fake([busy]);
    expect(await runLocked(f.deps, { name: "slack", argv: ["x"], waitMs: 5_000 })).toBe(LOCK_TIMEOUT_CODE);
    expect(f.events).not.toContain("spawn");
    expect(f.events.at(-1)).toBe("release");
  });

  it("stops the command when a renewal finds the turn lost", async () => {
    const f = fake([free, busy], -1);
    const run = runLocked(f.deps, { name: "slack", argv: ["x"], waitMs: 0 });
    await new Promise((r) => setTimeout(r, 0));
    f.tick();
    expect(await run).toBe(143);
    expect(f.events).toEqual(["ask", "spawn", "ask", "kill SIGTERM", "release"]);
  });

  it("passes SIGTERM to the command and still gives the turn back", async () => {
    const f = fake([free], -1);
    const run = runLocked(f.deps, { name: "slack", argv: ["x"], waitMs: 0 });
    await new Promise((r) => setTimeout(r, 0));
    f.signal("SIGTERM");
    expect(await run).toBe(143);
    expect(f.events).toEqual(["ask", "spawn", "kill SIGTERM", "release"]);
  });
});
