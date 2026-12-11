import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueHook } from "../src/hooks.js";
import type { QueueView } from "../src/queue.js";

/** A repo set up for ob whose profile names `pnpm test` and `pixie-env up` as heavy commands. */
function repo(commands = ["\\bpnpm (test|build)\\b", "\\bpixie-env up\\b"]): string {
  const root = mkdtempSync(join(tmpdir(), "ob-queue-hook-"));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, ".ouroboros"));
  const queue = commands.length ? ["queue:", "  commands:", ...commands.map((c) => `    - '${c}'`)] : [];
  const lines = ["schema_version: 8", ...queue, ""];
  writeFileSync(join(root, ".ouroboros", "profile.yaml"), lines.join("\n"));
  return root;
}

function machine(commandCenter: boolean): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "ob-queue-hook-cc-"));
  if (commandCenter) writeFileSync(join(dir, "config.yaml"), "web:\n  port: 1\n");
  return { ...process.env, PIXIE_RELAY_STATE_DIR: dir };
}

const free: QueueView = { holder: null, waiting: [] };
const busy: QueueView = {
  holder: { pid: 42, label: "pnpm test in api", repo: "/work/api", session: null, at: new Date(Date.now() - 30_000).toISOString() },
  waiting: [{ pid: 43, label: "evals hello", repo: "/work/ob", session: null, at: new Date().toISOString() }],
};

const bash = (cwd: string, command: string, background = false) =>
  ({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command, ...(background ? { run_in_background: true } : {}) } });

describe("ob hook queue", () => {
  const root = repo();
  const env = machine(true);

  it("refuses a heavy command run without the queue, and says how to run it through the queue", () => {
    const r = queueHook(bash(root, "cd api && pnpm test"), { env, view: () => free });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("ob queue run --label");
    expect(r.stderr).toContain("bash -c 'cd api && pnpm test'");
  });

  it("lets the same command through when it runs through the queue", () => {
    expect(queueHook(bash(root, `ob queue run --label "api tests" -- bash -c 'cd api && pnpm test'`), { env, view: () => free }).code).toBe(0);
    expect(queueHook(bash(root, `"/plugin/bin/ob" queue run -- pnpm test`), { env, view: () => free }).code).toBe(0);
  });

  it("lets a light command through", () => {
    expect(queueHook(bash(root, "ls && git status"), { env, view: () => busy }).code).toBe(0);
  });

  it("refuses a queued call in the foreground while someone else holds the queue, and says to run it in the background", () => {
    const r = queueHook(bash(root, "ob queue run -- pnpm test"), { env, view: () => busy });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("pnpm test in api holds it");
    expect(r.stderr).toContain("1 more waiting");
    expect(r.stderr).toContain("run_in_background");
  });

  it("lets a queued call through in the background while the queue is busy, and in the foreground while it is free", () => {
    expect(queueHook(bash(root, "ob queue run -- pnpm test", true), { env, view: () => busy }).code).toBe(0);
    expect(queueHook(bash(root, "ob queue run -- pnpm test"), { env, view: () => free }).code).toBe(0);
  });

  it("lets everything through on a machine without a command center", () => {
    expect(queueHook(bash(root, "pnpm test"), { env: machine(false), view: () => busy }).code).toBe(0);
  });

  it("lets everything through in a project that names no heavy commands", () => {
    expect(queueHook(bash(repo([]), "pnpm test"), { env, view: () => free }).code).toBe(0);
  });
});
