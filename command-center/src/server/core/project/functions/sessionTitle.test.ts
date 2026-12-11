import { describe, expect, it } from "vitest";
import { sessionTitle } from "./sessionTitle.ts";

describe("sessionTitle", () => {
  it("names a session started with a slash command by the command, as the web app does", () => {
    const command = JSON.stringify({
      kind: "command",
      commandName: "/orchestrator",
      commandArgs: "plan the release",
    });
    expect(sessionTitle(null, command)).toBe("/orchestrator plan the release");
    expect(sessionTitle(null, JSON.stringify({ kind: "command", commandName: "/clear" }))).toBe(
      "/clear",
    );
  });

  it("prefers the custom title, then the first typed text cut to 80 characters", () => {
    const text = JSON.stringify({ kind: "text", content: `  ${"x".repeat(100)}` });
    expect(sessionTitle("Fix the login", text)).toBe("Fix the login");
    expect(sessionTitle(null, text)).toBe("x".repeat(80));
    expect(sessionTitle(null, null)).toBeNull();
  });
});
