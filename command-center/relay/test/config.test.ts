import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { loadSettings, migrateSettings, parseSettings, removeProject, slackSettings, watchConfig, writeProject } from "../src/config.js";

// The command center's settings file (docs/command-center/design.yaml §5).

const slack = { app_token: "env:SLACK_APP_TOKEN", bot_token: "env:SLACK_BOT_TOKEN", team_id: "T0123" };
const dir = () => mkdtempSync(join(tmpdir(), "settings-"));

describe("parseSettings", () => {
  it("fills the defaults the design names", () => {
    const { config, warnings } = parseSettings({ slack, owners: ["U1"] });
    const machine = hostname().split(".")[0];
    expect(config.machine).toBe(machine);
    expect(config.slack?.app_name).toBe(`Ouroboros ${machine}`);
    expect(config.web).toEqual({ port: 3400 });
    expect(config.sessions).toEqual({ max_running: 16, idle_end_hours: 4, cross_session_messages: false });
    expect(config.projects).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("reads a Discord command center's bot, server and channel, naming the channel after the machine by default", () => {
    const discord = { bot_token: "env:DISCORD_BOT_TOKEN", guild_id: "158" };
    const { config } = parseSettings({ discord, owners: ["158231"], machine: "Yol-Desk" });
    expect(config.discord).toEqual({ ...discord, channel_name: "cc-yol-desk" });
    expect(config.slack).toBeUndefined();
    expect(parseSettings({ discord: { ...discord, channel_name: "builds" }, owners: ["1"] }).config.discord?.channel_name).toBe("builds");
    expect(() => slackSettings(config)).toThrow(/uses Discord/);
  });

  it("refuses settings with both chat apps, or neither", () => {
    expect(() => parseSettings({ slack, discord: { bot_token: "x", guild_id: "1" }, owners: ["U1"] })).toThrow(/exactly one of slack and discord/);
    expect(() => parseSettings({ owners: ["U1"] })).toThrow(/exactly one of slack and discord/);
  });

  it("turns automatic updates on unless the file says otherwise (GH-462)", () => {
    expect(parseSettings({ slack, owners: ["U1"] }).config.updates).toEqual({ auto: true });
    expect(parseSettings({ slack, owners: ["U1"], updates: { auto: false } }).config.updates).toEqual({ auto: false });
    expect(() => parseSettings({ slack, owners: ["U1"], updates: { auto: "no" } })).toThrow(/updates\.auto/);
    expect(() => parseSettings({ slack, owners: ["U1"], updates: { every: 5 } })).toThrow(/updates\.every/);
  });

  it("reads no permission mode: the command center picks a session's own (GH-449)", () => {
    const { config, warnings } = parseSettings({ slack, owners: ["U1"], sessions: { permission_mode: "default", max_running: 2 } });
    expect(config.sessions).toEqual({ max_running: 2, idle_end_hours: 4, cross_session_messages: false });
    expect(warnings).toEqual(["legacy key sessions.permission_mode: no longer read by the command center; remove it"]);
  });

  it("shortens a long machine name to fit Slack's limit", () => {
    const { config } = parseSettings({ slack, owners: ["U1"], machine: "a-very-long-machine-name-over-the-limit" });
    expect(config.slack?.app_name).toBe("Ouroboros a-very-long-machine-name-");
    expect(config.slack?.app_name.length).toBeLessThanOrEqual(35);
  });

  it("reads projects, realpaths their folders, names them from the folder, and ignores a channel an earlier release wrote", () => {
    const a = dir();
    const { config } = parseSettings({
      slack,
      owners: ["U1"],
      machine: "box",
      projects: [{ dir: a, channel: "C0123ABCD" }, { dir: "/nowhere/notes", name: "my notes" }],
    });
    expect(config.projects[0]).toEqual({ dir: a, name: a.split("/").pop() });
    expect(config.projects[1]).toEqual({ dir: "/nowhere/notes", name: "my notes" });
  });

  it("warns about a missing project folder instead of failing", () => {
    const { warnings } = parseSettings({ slack, owners: ["U1"], projects: [{ dir: "/nowhere/x" }] });
    expect(warnings).toContain("projects[0].dir: /nowhere/x does not exist");
  });

  it("refuses duplicate folders and unknown keys", () => {
    const base = { slack, owners: ["U1"] };
    expect(() => parseSettings({ ...base, projects: [{ dir: "/a" }, { dir: "/a" }] })).toThrow("projects[1].dir");
    expect(() => parseSettings({ ...base, colour: "red" })).toThrow("colour: unknown key");
    expect(() => parseSettings({ slack, owners: [] })).toThrow("owners");
  });

  it("takes exactly one owner", () => {
    expect(parseSettings({ slack, owners: ["U1"] }).config.owners).toEqual(["U1"]);
    for (const owners of [[], ["U1", "U2"]]) {
      expect(() => parseSettings({ slack, owners })).toThrow("config: owners: exactly one owner is required");
    }
  });

  it("never reads the keys of earlier releases, and warns once for each", () => {
    const old = {
      slack,
      owners: ["U1"],
      owner_destination: "dm:U1",
      workspaces: { default: { dir: "/w" } },
      launch: { start: "viewer", viewer: { command: ["node", "main.js"] } },
      projects: { enabled: true, exclude: [] },
    };
    const parsed = parseSettings(old);
    expect(parsed.config.projects).toEqual([]);
    expect(Object.keys(parsed)).toEqual(["config", "warnings"]);
    expect(parsed.warnings).toHaveLength(4);
    expect(parsed.warnings[0]).toMatch(/^legacy key owner_destination/);
  });
});

describe("migrateSettings", () => {
  it("removes the keys of earlier releases from the file, keeping its comments and the rest", () => {
    const file = join(dir(), "config.yaml");
    writeFileSync(
      file,
      "# my notes\nslack:\n  app_token: env:SLACK_APP_TOKEN\n  bot_token: env:SLACK_BOT_TOKEN\n  team_id: T0123\nowners: [U1]\nowner_destination: dm:U1\nworkspaces:\n  default:\n    dir: /w\nprojects:\n  enabled: true\nweb:\n  port: 3500\n",
    );
    expect(migrateSettings(file)).toEqual(["owner_destination", "workspaces", "projects"]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# my notes");
    expect(text).not.toContain("workspaces");
    expect(loadSettings(file)).toMatchObject({ config: { web: { port: 3500 }, projects: [] }, warnings: [] });
    expect(migrateSettings(file)).toEqual([]);
  });

  it("removes the permission mode an earlier setup wrote, and a sessions block it empties (GH-449)", () => {
    const file = join(dir(), "config.yaml");
    writeFileSync(file, "slack: { app_token: a, bot_token: b, team_id: T }\nowners: [U1]\nsessions:\n  permission_mode: default\n");
    expect(migrateSettings(file)).toEqual(["sessions.permission_mode"]);
    expect(readFileSync(file, "utf8")).not.toContain("sessions");
    const kept = join(dir(), "config.yaml");
    writeFileSync(kept, "slack: { app_token: a, bot_token: b, team_id: T }\nowners: [U1]\nsessions:\n  permission_mode: auto\n  max_running: 2\n");
    expect(migrateSettings(kept)).toEqual(["sessions.permission_mode"]);
    expect(loadSettings(kept)).toMatchObject({ config: { sessions: { max_running: 2 } }, warnings: [] });
  });

  it("keeps a projects list", () => {
    const file = join(dir(), "config.yaml");
    writeFileSync(file, "slack: { app_token: a, bot_token: b, team_id: T }\nowners: [U1]\nrules: { timeout_seconds: 2 }\nprojects:\n  - dir: /a\n    channel: C1\n");
    expect(migrateSettings(file)).toEqual(["rules"]);
    expect(loadSettings(file).config.projects).toEqual([{ dir: "/a", name: "a" }]);
  });
});


describe("writeProject and removeProject", () => {
  it("add, replace and remove an entry by folder, keeping comments", () => {
    const path = join(dir(), "config.yaml");
    writeFileSync(path, "# my settings\nslack:\n  app_token: env:SLACK_APP_TOKEN # from the launcher\n  bot_token: env:SLACK_BOT_TOKEN\n  team_id: T0123\nowners: [U1]\n");
    writeProject(path, { dir: "/a" });
    writeProject(path, { dir: "/b", name: "bee" });
    writeProject(path, { dir: "/a", name: "ay" });
    let text = readFileSync(path, "utf8");
    expect(text).toContain("# my settings");
    expect(text).toContain("# from the launcher");
    expect(parseSettings(parseYaml(text)).config.projects.map((p) => [p.dir, p.name])).toEqual([
      ["/a", "ay"],
      ["/b", "bee"],
    ]);
    removeProject(path, "/a");
    text = readFileSync(path, "utf8");
    expect(parseSettings(parseYaml(text)).config.projects.map((p) => p.dir)).toEqual(["/b"]);
  });
});

describe("watchConfig", () => {
  it("applies a valid save and keeps the previous settings on an invalid one", async () => {
    const d = dir();
    const path = join(d, "config.yaml");
    writeFileSync(path, "slack: {app_token: a, bot_token: b, team_id: T1}\nowners: [U1]\n");
    const seen: string[] = [];
    const errors: string[] = [];
    const stop = watchConfig(path, (next) => seen.push(next.config.owners.join(",")), { debounceMs: 20, onError: (e) => errors.push(e) });
    try {
      writeFileSync(path, "slack: {app_token: a, bot_token: b, team_id: T1}\nowners: [U2]\n");
      await waitFor(() => seen.length === 1);
      writeFileSync(path, "slack: {app_token: a, bot_token: b, team_id: T1}\nowners: []\n");
      await waitFor(() => errors.length === 1);
      expect(seen).toEqual(["U2"]);
      expect(errors[0]).toMatch(/^config: owners/);
    } finally {
      stop();
    }
  });
});

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
