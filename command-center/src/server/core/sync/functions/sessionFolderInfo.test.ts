import { describe, expect, it } from "vitest";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import { extractSessionFolderInfo } from "./sessionFolderInfo.ts";

const user = (cwd: string, content: string) =>
  JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: "external",
    cwd,
    sessionId: "s1",
    version: "2.1.0",
    gitBranch: "",
    type: "user",
    message: { role: "user", content },
    uuid: crypto.randomUUID(),
    timestamp: "2026-10-25T00:00:00.000Z",
  });

describe("extractSessionFolderInfo", () => {
  it("takes the last cwd, so a session that entered a worktree reports the worktree", () => {
    const content = [user("/repo", "start here"), user("/repo/.claude/worktrees/x", "go on")].join(
      "\n",
    );
    expect(extractSessionFolderInfo(parseJsonl(content)).cwd).toBe("/repo/.claude/worktrees/x");
  });

  it("reports typed text", () => {
    expect(extractSessionFolderInfo(parseJsonl(user("/repo", "fix the bug"))).hasUserText).toBe(
      true,
    );
  });

  it("doesn't count a slash command as typed text", () => {
    const command = user(
      "/repo",
      "<command-message>init</command-message>\n<command-name>/init</command-name>",
    );
    expect(extractSessionFolderInfo(parseJsonl(command)).hasUserText).toBe(false);
  });

  it("is empty for no entries", () => {
    expect(extractSessionFolderInfo([])).toEqual({ cwd: null, hasUserText: false });
  });
});
