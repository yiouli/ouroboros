import { describe, expect, it } from "vitest";
import { parseUserManagerEnv, sessionEnv } from "./claudeProcess.ts";

describe("sessionEnv", () => {
  it("gives a session no SLACK_ variable at all, token or not", () => {
    const env = sessionEnv({
      PATH: "/usr/bin",
      HOME: "/home/me",
      SLACK_BOT_TOKEN: "x",
      SLACK_APP_TOKEN: "x",
      SLACK_CONFIG_DIR: "/tmp/slack",
      SLACK_API_URL: "https://slack.test/api",
    });
    expect(Object.keys(env).filter((k) => k.startsWith("SLACK_"))).toEqual([]);
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/me" });
  });

  // Claude Code switches Artifacts off by default for a `claude -p` stream session (GH-639).
  it("turns the claude.ai Artifact tools on for every session", () => {
    expect(sessionEnv({ PATH: "/usr/bin" })["CLAUDE_CODE_ARTIFACT"]).toBe("1");
  });

  it("keeps the machine's own CLAUDE_CODE_ARTIFACT, an explicit off included", () => {
    expect(sessionEnv({ CLAUDE_CODE_ARTIFACT: "0" })["CLAUDE_CODE_ARTIFACT"]).toBe("0");
  });

  it("gives a session the desktop's variables the service started without, as a terminal session has", () => {
    const env = sessionEnv(
      { PATH: "/usr/bin", HOME: "/home/me" },
      { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", HOME: "/elsewhere", SLACK_BOT_TOKEN: "x" },
    );
    expect(env).toMatchObject({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", HOME: "/home/me" });
    expect(env["SLACK_BOT_TOKEN"]).toBeUndefined();
  });

  it("keeps the service's PATH first and adds the desktop's other folders after it", () => {
    const env = sessionEnv(
      { PATH: "/node/bin:/usr/bin" },
      { PATH: "/usr/sbin:/usr/bin:/snap/bin" },
    );
    expect(env["PATH"]).toBe("/node/bin:/usr/bin:/usr/sbin:/snap/bin");
  });
});

describe("parseUserManagerEnv", () => {
  it("reads systemctl --user show-environment, its $'...' values included", () => {
    expect(
      parseUserManagerEnv(
        "DISPLAY=:0\nQT_IM_MODULES=$'wayland;ibus'\nDEBUGINFOD_URLS=$'https://d.test '\n",
      ),
    ).toEqual({ DISPLAY: ":0", QT_IM_MODULES: "wayland;ibus", DEBUGINFOD_URLS: "https://d.test " });
  });
});
