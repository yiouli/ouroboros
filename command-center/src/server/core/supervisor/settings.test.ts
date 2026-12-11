import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  loadSupervisorSettings,
  obCommand,
  parseSupervisorSettings,
} from "./settings.ts";

describe("supervisor settings", () => {
  it("are every default when supervisor.yaml is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-supervisor-settings-"));
    expect(loadSupervisorSettings(dir)).toEqual({ settings: DEFAULT_SETTINGS, problems: [] });
    expect(DEFAULT_SETTINGS).toEqual({
      enabled: true,
      morningSummary: "08:30",
      stallHours: 0.25,
      answerMinutes: 30,
    });
  });

  it("read the file's keys, comments and quotes", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-supervisor-settings-"));
    writeFileSync(
      join(dir, "supervisor.yaml"),
      `# <state dir>/supervisor.yaml
enabled: false            # off on this machine
morning_summary: "09:15"
stall_hours: 0.02
answer_minutes: 5
ob: /opt/ob/bin/ob
`,
    );
    expect(loadSupervisorSettings(dir)).toEqual({
      settings: {
        enabled: false,
        morningSummary: "09:15",
        stallHours: 0.02,
        answerMinutes: 5,
        ob: "/opt/ob/bin/ob",
      },
      problems: [],
    });
  });

  it("keep the default for a value they can't read, and say which", () => {
    expect(
      parseSupervisorSettings(
        "morning_summary: 25:00\nstall_hours: soon\nenabled: maybe\nother: 1\n",
      ),
    ).toEqual({
      settings: DEFAULT_SETTINGS,
      problems: [
        "morning_summary: expected HH:MM or off",
        "stall_hours: expected a positive number",
        "enabled: expected true or false",
      ],
    });
    expect(parseSupervisorSettings("morning_summary: off\n").settings.morningSummary).toBe("off");
  });
});

describe("the ob the supervisor runs (GH-885)", () => {
  /** A plugin copy as the install folder holds one: bin/ob beside the command center's bundle. */
  const copy = () => {
    const root = mkdtempSync(join(tmpdir(), "cc-supervisor-copy-"));
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "bin", "ob"), "");
    mkdirSync(join(root, "command-center", "dist"), { recursive: true });
    return root;
  };

  it("runs the bin/ob of the plugin copy its command center runs from, with no setting", () => {
    const root = copy();
    const { settings } = parseSupervisorSettings("");
    expect(settings.ob).toBeUndefined();
    expect(obCommand(settings, join(root, "command-center", "dist"))).toBe(join(root, "bin", "ob"));
  });

  it("runs a checkout's plugins/ouroboros/bin/ob for a command center built in it", () => {
    const repo = mkdtempSync(join(tmpdir(), "cc-supervisor-checkout-"));
    mkdirSync(join(repo, "plugins", "ouroboros", "bin"), { recursive: true });
    writeFileSync(join(repo, "plugins", "ouroboros", "bin", "ob"), "");
    mkdirSync(join(repo, "command-center", "dist"), { recursive: true });
    expect(
      obCommand(parseSupervisorSettings("").settings, join(repo, "command-center", "dist")),
    ).toBe(join(repo, "plugins", "ouroboros", "bin", "ob"));
  });

  it("ignores an ob an earlier setup saved from Claude Code's plugin cache, and keeps one set elsewhere", () => {
    const root = copy();
    const cached = parseSupervisorSettings(
      "ob: /home/u/.claude/plugins/cache/x/ob/old/bin/ob\n",
    ).settings;
    expect(obCommand(cached, join(root, "command-center", "dist"))).toBe(join(root, "bin", "ob"));
    const own = parseSupervisorSettings("ob: /opt/ob/bin/ob\n").settings;
    expect(obCommand(own, join(root, "command-center", "dist"))).toBe("/opt/ob/bin/ob");
  });
});
