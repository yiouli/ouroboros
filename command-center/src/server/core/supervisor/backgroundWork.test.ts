/* oxlint-disable no-restricted-imports */
/* Exception: these tests run real background commands, as Claude Code does. */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type BackgroundFacts, pgrepWait, readBackground } from "./backgroundWork.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

const started: ChildProcess[] = [];
const end = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
      return resolve();
    child.once("exit", () => resolve());
    // The command and everything it started.
    process.kill(-child.pid, "SIGKILL");
  });
afterEach(async () => {
  await Promise.all(started.splice(0).map(end));
});

let n = 0;
/** Runs `command` as Claude Code runs a background shell: its output goes to `tasks/<id>.output`. */
const background = async (command: string) => {
  const dir = join(mkdtempSync(join(tmpdir(), "cc-background-")), "tasks");
  mkdirSync(dir);
  const id = `btest${process.pid}x${n++}`;
  const out = openSync(join(dir, `${id}.output`), "w");
  // The second command keeps bash from replacing itself with a lone one.
  const child = spawn("bash", ["-c", `${command}\ntrue`], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  started.push(child);
  await sleep(300);
  return { child, task: { id, command, startedAt: T0 } };
};
const states = (facts: BackgroundFacts[]) => facts.map((f) => [f.state, f.since]);

describe("pgrepWait", () => {
  it("gives the pattern of a loop that waits until pgrep -f finds nothing", () => {
    expect(
      pgrepWait('while pgrep -f "run.mjs build.*--case a" >/dev/null 2>&1; do sleep 60; done'),
    ).toBe("run.mjs build.*--case a");
    expect(pgrepWait("cd x && until ! pgrep -f 'a b'; do\n  sleep 5\ndone; cat log")).toBe("a b");
    expect(pgrepWait("while pgrep -f build.mjs; do sleep 1; done")).toBe("build.mjs");
  });

  it("gives none for a loop that can end another way, a search it can't repeat, or another command", () => {
    for (const command of [
      "while pgrep -f build; do sleep 1; [ -e done ] && break; done",
      'while pgrep -f "$name"; do sleep 1; done',
      "while pgrep -f build | grep -v $$; do sleep 1; done",
      "while pgrep build; do sleep 1; done",
      "pgrep -f build",
      "sleep 60",
    ])
      expect(pgrepWait(command)).toBeNull();
  });
});

describe.runIf(process.platform === "linux")("readBackground (GH-98)", () => {
  it("says a loop waiting on its own command line is stuck, and not while what it waits for runs", async () => {
    const name = `cc-job-${process.pid}`;
    const job = await background(`exec -a ${name} sleep 60`);
    const wait = await background(`while pgrep -f "${name}" >/dev/null; do sleep 1; done`);
    const first = await readBackground([wait.task], [], T0);
    expect(states(first)).toEqual([["quiet", T0]]);
    await end(job.child);
    expect(states(await readBackground([wait.task], first, T0 + MINUTE))).toEqual([
      ["stuck", T0 + MINUTE],
    ]);
  });

  it("says a command that uses the processor or writes output is running", async () => {
    const busy = await background(`node -e "for(;;);"`);
    const writes = await background("while :; do echo tick; sleep 0.1; done");
    const tasks = [busy.task, writes.task];
    const first = await readBackground(tasks, [], T0);
    await sleep(300);
    expect((await readBackground(tasks, first, T0 + MINUTE)).map((f) => f.state)).toEqual([
      "running",
      "running",
    ]);
  });

  it("tells a plain sleep from a loop and a program that only wait, and keeps since when they do", async () => {
    const timed = await background("sleep 60; echo waited for it");
    const polls = await background("until [ -e /nowhere/done ]; do sleep 60; done");
    const still = await background("tail -f /dev/null");
    const tasks = [timed.task, polls.task, still.task];
    const first = await readBackground(tasks, [], T0);
    const second = await readBackground(tasks, first, T0 + MINUTE);
    expect(states(await readBackground(tasks, second, T0 + 2 * MINUTE))).toEqual([
      ["timed", T0],
      ["quiet", T0],
      ["quiet", T0 + MINUTE],
    ]);
  });

  it("says a command whose process ended is gone, and one that never showed a process is unknown", async () => {
    const { child, task } = await background("sleep 60; true");
    const agent = { id: "a0", command: null, startedAt: T0 };
    const first = await readBackground([task, agent], [], T0);
    await end(child);
    const second = await readBackground([task, agent], first, T0 + MINUTE);
    expect(states(second)).toEqual([
      ["gone", T0 + MINUTE],
      ["unknown", T0],
    ]);
    expect(states(await readBackground([task], second, T0 + 2 * MINUTE))).toEqual([
      ["gone", T0 + MINUTE],
    ]);
  });
});
