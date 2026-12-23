import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Spawn, SpawnResult } from "./ai.ts";
import { peerName, peerPrompt, sendToPeer } from "./peers.ts";

/** A folder of live-session files as Claude Code keeps them, one per running process. */
const sessionsDir = (...files: object[]) => {
  const dir = mkdtempSync(join(tmpdir(), "cc-peers-"));
  files.forEach((f, i) => writeFileSync(join(dir, `${i}.json`), JSON.stringify(f)));
  return dir;
};

const live = { pid: process.pid, sessionId: "s1", name: "pixie-swe-6f" };

const world = (result: Partial<SpawnResult>, ...files: object[]) => {
  const calls: { args: string[]; input: string }[] = [];
  const spawn: Spawn = (_command, args, options) => {
    calls.push({ args, input: options.input });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...result });
  };
  const deps = {
    sessionsDir: sessionsDir(...files),
    claudeCommand: () => "claude",
    cwd: "/",
    spawn,
    nameWaitMs: 0,
  };
  return { deps, calls };
};

describe("finding a live session to message", () => {
  it("names the live session a running process holds", () => {
    expect(peerName(sessionsDir({ pid: 1, sessionId: "other", name: "x" }, live), "s1")).toBe(
      "pixie-swe-6f",
    );
  });

  it("finds none for a session whose process ended, or with no file", () => {
    expect(peerName(sessionsDir({ ...live, pid: 2 ** 22 + 1 }), "s1")).toBeNull();
    expect(peerName(sessionsDir(), "s1")).toBeNull();
    expect(peerName("/no/such/folder", "s1")).toBeNull();
  });
});

describe("sending a nudge between sessions (SV-R53)", () => {
  it("has a one-shot claude, allowed only SendMessage, send the nudge to the session by name, word for word", async () => {
    const w = world({ stdout: JSON.stringify({ result: "sent" }) }, live);
    expect(await sendToPeer(w.deps, "s1", "the nudge")).toBeNull();
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]?.args).toEqual(expect.arrayContaining(["--allowedTools", "SendMessage"]));
    expect(w.calls[0]?.input).toBe(peerPrompt("pixie-swe-6f", "the nudge"));
    expect(w.calls[0]?.input).toContain("<<<\nthe nudge\n>>>");
  });

  it("makes the folder the one-shot claude runs in, which a machine's first message finds missing (GH-98)", async () => {
    const w = world({ stdout: JSON.stringify({ result: "sent" }) }, live);
    const cwd = join(w.deps.sessionsDir, "state", "supervisor");
    expect(await sendToPeer({ ...w.deps, cwd }, "s1", "the nudge")).toBeNull();
    expect(existsSync(cwd)).toBe(true);
  });

  it("says why when no live session holds it, without spawning", async () => {
    const w = world({});
    expect(await sendToPeer(w.deps, "s1", "the nudge")).toBe(
      "no live Claude Code session to message",
    );
    expect(w.calls).toEqual([]);
  });

  it("waits for the live name of a session whose process is just starting (SV-R66)", async () => {
    const w = world({ stdout: JSON.stringify({ result: "sent" }) });
    setTimeout(
      () => writeFileSync(join(w.deps.sessionsDir, "late.json"), JSON.stringify(live)),
      600,
    );
    expect(await sendToPeer({ ...w.deps, nameWaitMs: 5000 }, "s1", "the nudge")).toBeNull();
    expect(w.calls[0]?.input).toBe(peerPrompt("pixie-swe-6f", "the nudge"));
  });

  it("says why when the send failed or timed out", async () => {
    const failed = world({ stdout: JSON.stringify({ result: "failed: no such peer" }) }, live);
    expect(await sendToPeer(failed.deps, "s1", "x")).toBe("failed: no such peer");
    const slow = world({ timedOut: true, code: null }, live);
    expect(await sendToPeer(slow.deps, "s1", "x")).toBe("the message between sessions timed out");
  });
});
