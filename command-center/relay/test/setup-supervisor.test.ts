import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setupContext } from "../src/setup/context.js";
import { runSetup, SETUP_USAGE } from "../src/setup/index.js";

/** A scratch state folder and a PATH whose `ob` is the plugin's, as a Claude Code session's Bash sees it. */
function machine(o: { ob?: boolean; file?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cc-setup-supervisor-"));
  const stateDir = join(root, "state");
  const bin = join(root, "plugin", "bin");
  mkdirSync(bin, { recursive: true });
  const ob = join(bin, "ob");
  if (o.ob !== false) {
    writeFileSync(ob, "#!/bin/sh\n");
    chmodSync(ob, 0o755);
  }
  if (o.file !== undefined) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "supervisor.yaml"), o.file);
  }
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, "home") };
  const file = join(stateDir, "supervisor.yaml");
  return { stateDir, ob, file, read: () => readFileSync(file, "utf8"), env };
}

async function run(m: ReturnType<typeof machine>, args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runSetup(["supervisor", ...args, "--json"], {
    ctx: () => setupContext({ stateDir: m.stateDir, env: m.env }),
    out: { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) },
  });
  return { code, json: JSON.parse(stdout || "{}") as Record<string, unknown>, stderr };
}

describe("setup supervisor", () => {
  it("writes the morning summary time into a new supervisor.yaml and prints the file", async () => {
    const m = machine();
    const r = await run(m, ["--morning-summary", "07:45"]);
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(m.read()).toMatch(/^morning_summary: "07:45"$/m);
    expect(r.json.path).toBe(m.file);
    expect(r.json.file).toBe(m.read());
  });

  it("writes the keys asked for and keeps every other line, comments included", async () => {
    const before = '# the owner\'s note\nstall_hours: 3\nmorning_summary: "08:30" # local time\nanswer_minutes: 45\nlater_key: kept\n';
    const m = machine({ file: before });
    const r = await run(m, ["--morning-summary", "off", "--enabled", "false", "--ob", process.execPath]);
    expect(r.code).toBe(0);
    const after = m.read();
    expect(after).toContain("# the owner's note\n");
    expect(after).toContain("stall_hours: 3\n");
    expect(after).toContain("answer_minutes: 45\n");
    expect(after).toContain("later_key: kept\n");
    expect(after).toMatch(/^morning_summary: "off"$/m);
    expect(after).toMatch(/^enabled: false$/m);
    expect(after).toMatch(new RegExp(`^ob: ${process.execPath}$`, "m"));
    expect(after.match(/^morning_summary:/gm)).toHaveLength(1);
    // The rewritten key keeps its place.
    expect(after.indexOf("morning_summary")).toBeLessThan(after.indexOf("answer_minutes"));
  });

  it.each(["8:30", "24:00", "08:60", "noon", "", "08:30pm"])("refuses the time %j and leaves the file alone", async (time) => {
    const m = machine({ file: 'morning_summary: "09:00"\n' });
    const r = await run(m, ["--morning-summary", time]);
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ ok: false, error: "invalid_input" });
    expect(String(r.json.message)).toMatch(/HH:MM or off/);
    expect(m.read()).toBe('morning_summary: "09:00"\n');
  });

  it("refuses an --enabled that isn't true or false", async () => {
    const m = machine();
    const r = await run(m, ["--enabled", "yes"]);
    expect(r.json).toMatchObject({ ok: false, error: "invalid_input" });
    expect(existsSync(m.file)).toBe(false);
  });

  it("writes no ob without --ob, since the supervisor runs the ob beside the command center (GH-885)", async () => {
    const m = machine();
    const r = await run(m, ["--morning-summary", "08:30"]);
    expect(r.code).toBe(0);
    expect(m.read()).not.toMatch(/^ob:/m);
    expect(r.json.warnings).toBeUndefined();
  });

  it("leaves an ob the file names alone without --ob", async () => {
    const m = machine({ file: "ob: /gone/plugin/bin/ob\n" });
    await run(m, ["--morning-summary", "08:30"]);
    expect(m.read()).toMatch(/^ob: \/gone\/plugin\/bin\/ob$/m);
  });

  it("keeps the ob the file names when the caller's PATH has none", async () => {
    const m = machine({ ob: false, file: `ob: ${process.execPath}\n` });
    const r = await run(m, ["--morning-summary", "08:30"]);
    expect(m.read()).toMatch(new RegExp(`^ob: ${process.execPath}$`, "m"));
    expect(r.json.warnings).toBeUndefined();
  });

  it("refuses an --ob that isn't an executable file and leaves the file alone", async () => {
    const m = machine({ file: 'morning_summary: "09:00"\n' });
    const r = await run(m, ["--ob", "/opt/ob/bin/ob-typo"]);
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ ok: false, error: "invalid_input" });
    expect(String(r.json.message)).toContain("/opt/ob/bin/ob-typo");
    expect(m.read()).toBe('morning_summary: "09:00"\n');
  });

  it("writes an --ob path holding $ as it is", async () => {
    const m = machine({ file: "ob: /old/ob\n" });
    const dir = join(m.stateDir, "..", "$1 and $&");
    mkdirSync(dir, { recursive: true });
    const ob = join(dir, "ob");
    writeFileSync(ob, "#!/bin/sh\n");
    chmodSync(ob, 0o755);
    const r = await run(m, ["--ob", ob]);
    expect(r.code).toBe(0);
    expect(m.read()).toBe(`ob: ${ob}\n`);
  });

  it("with no flags and the caller's ob already written, only shows the file", async () => {
    const m = machine();
    mkdirSync(m.stateDir, { recursive: true });
    writeFileSync(m.file, `morning_summary: "06:00"\nob: ${m.ob}\n`);
    const r = await run(m, []);
    expect(r.code).toBe(0);
    expect(r.json.changed).toBe(false);
    expect(r.json.file).toBe(`morning_summary: "06:00"\nob: ${m.ob}\n`);
  });

  it("is listed in the setup usage", () => {
    expect(SETUP_USAGE).toContain("supervisor [--morning-summary <HH:MM|off>] [--enabled <true|false>] [--ob <path>]");
  });
});
