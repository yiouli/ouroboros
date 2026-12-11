import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ClaudeProcess, claudeArgs } from "./claudeProcess.ts";

/** A child process over in-memory pipes: what the session writes, and a way to print to it. */
const fakeChild = () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    pid: 1,
    kill: () => true,
  });
  const written: Record<string, unknown>[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue;
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null)
        written.push(Object.fromEntries(Object.entries(parsed)));
    }
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the pipes and events are used
  return { child: child as unknown as ChildProcess, stdout, written };
};

describe("a session's questions (GH-437)", () => {
  it("starts Claude Code as an SDK host does, which offers AskUserQuestion", () => {
    const args = claudeArgs({ pluginDir: "/plugin" });
    expect(args).toContain("--permission-prompt-tool");
    expect(args[args.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
  });

  it("turns on Claude in Chrome for a new and a resumed session, which `-p` leaves off", () => {
    expect(claudeArgs({ pluginDir: "/plugin", newSessionId: "s1" })).toContain("--chrome");
    expect(claudeArgs({ pluginDir: "/plugin", resumeId: "s1" })).toContain("--chrome");
  });

  it("denies a permission prompt that reaches the pipe, as a headless session did, so no turn waits on it", async () => {
    const { child, stdout, written } = fakeChild();
    new ClaudeProcess(child);
    stdout.write(
      `${JSON.stringify({
        type: "control_request",
        request_id: "req-7",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(written).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "req-7",
          response: {
            behavior: "deny",
            message: "No answer: the command center asks only through its plugin",
          },
        },
      },
    ]);
  });
});
