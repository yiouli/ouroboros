import { readFileSync } from "node:fs";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setupContext, type Exec, type SetupContext } from "../src/setup/context.js";
import { SetupFailure } from "../src/setup/result.js";
import { autoUpdateCheck, isBusy, readAutoUpdateRecord, takeUpdateLock } from "../src/setup/autoUpdate.js";
import type { ServiceStatus } from "../src/setup/verify.js";
import { update } from "../src/setup/update.js";
import { version, type VersionResult } from "../src/setup/version.js";

const FROM = "a".repeat(40);
const TO = "1111111111111111-22222222";
const OLD = "c".repeat(40);
const ENTRY = join("command-center", "relay", "dist", "bin", "command-center.js");

/** Lays a build out: the relay's command and the build stamp, a release's commit or a copy's version, and a copy's native library and runner plugin. */
function layOut(dir: string, id: string) {
  mkdirSync(join(dir, "command-center", "relay", "dist", "bin"), { recursive: true });
  writeFileSync(join(dir, ENTRY), "");
  mkdirSync(join(dir, "command-center", "dist"), { recursive: true });
  const copy = id.length !== 40;
  writeFileSync(join(dir, "command-center", "dist", "build-info.json"), JSON.stringify(copy ? { version: id, bundle: id.slice(0, 16) } : { commit: id, dirty: false, built_at: "x" }));
  if (copy) {
    mkdirSync(join(dir, "command-center", "native"), { recursive: true });
    writeFileSync(join(dir, "command-center", "native", "ruspty.linux-x64.node"), "");
    mkdirSync(join(dir, "command-center", "plugin", ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, "command-center", "plugin", ".claude-plugin", "plugin.json"), "{}");
  }
}

/**
 * A state folder whose install root holds the running release FROM (`current` points at it), an older
 * release OLD, the offered copy TO and a file that isn't a build, and a fake exec for a build's own command.
 * `checkoutInstall` runs this command from a checkout outside the install root instead.
 */
function world(
  o: {
    fail?: "install_service";
    brokenCopy?: "no_native" | "other_stamp";
    neverAnswers?: boolean;
    restoreFails?: boolean;
    checkoutInstall?: boolean;
    defaultStateDir?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "relay-update-"));
  const stateDir = join(root, "state");
  const installRoot = join(stateDir, "install");
  mkdirSync(installRoot, { recursive: true });
  layOut(join(installRoot, OLD), OLD);
  layOut(join(installRoot, TO), TO);
  if (o.brokenCopy === "no_native") rmSync(join(installRoot, TO, "command-center", "native"), { recursive: true });
  if (o.brokenCopy === "other_stamp") writeFileSync(join(installRoot, TO, "command-center", "dist", "build-info.json"), JSON.stringify({ version: "9999999999999999-99999999" }));
  writeFileSync(join(installRoot, "notes.txt"), "keep\n");
  let install: string;
  if (o.checkoutInstall) {
    install = join(root, "checkout");
    layOut(install, FROM);
  } else {
    layOut(join(installRoot, FROM), FROM);
    symlinkSync(FROM, join(installRoot, "current"));
    install = join(installRoot, "current");
  }
  const calls: string[] = [];
  let running: string | null = FROM;
  let serviceUp = true;
  let removed = 0;
  const exec: Exec = async (cmd, args, opts) => {
    const line = [cmd === process.execPath ? "node" : cmd, ...args].join(" ");
    calls.push(opts?.timeoutMs !== undefined ? `${line} [${opts.timeoutMs}]` : line);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
    if (cmd === process.execPath && args.slice(1, 4).join(" ") === "setup service install") {
      const entry = args[0]!;
      const isNew = entry === join(installRoot, TO, ENTRY);
      if (isNew && o.fail === "install_service") return fail("systemctl --user start failed");
      if (!isNew && o.restoreFails) return fail("systemctl --user start failed again");
      serviceUp = true;
      running = isNew ? (o.neverAnswers ? OLD : TO) : FROM;
      return ok(JSON.stringify({ ok: true, active: true }));
    }
    return fail(`unexpected ${line}`);
  };
  const env = o.defaultStateDir ? { PIXIE_RELAY_STATE_DIR: stateDir } : {};
  const base = setupContext({ stateDir, env });
  let t = 0;
  const ctx: SetupContext = { ...base, install, exec, platform: "linux", arch: "x64", sleep: async () => {}, now: () => (t += 2000) };
  const status = async () => (serviceUp && running ? { connected: true, build: running.length === 40 ? { commit: running, built_at: "x" } : { version: running, commit: null, built_at: null } } : undefined);
  const removeService = async () => {
    removed++;
    serviceUp = false;
    calls.push("remove_service");
    return { unit: "u", active: false };
  };
  const current = () => readlinkSync(join(installRoot, "current"));
  return { root, stateDir, installRoot, install, ctx, calls, status, removeService, removed: () => removed, current };
}

/** An offer of a copy, as `readOffers` gives it. */
const offerOf = (version: string) => ({ version, plugin_folder: `/cache/${version}`, plugin_installed_at: "2026-11-01T00:00:00Z", offered_at: "2026-11-01T00:00:00Z" });

/** The version check's answer for the world: FROM installed and running, TO the newest offered copy. */
const v =
  (state: VersionResult["state"], extra: Partial<VersionResult> = {}): (() => Promise<VersionResult>) =>
  async () => ({
    install: "/i",
    platform: "linux-x64",
    installed: { id: FROM },
    running: { id: FROM },
    newest: offerOf(TO),
    state,
    auto_update: { enabled: true, updater_installed: true, last: null },
    ...extra,
  });

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof SetupFailure) return e;
    throw e;
  }
  throw new Error("expected a SetupFailure");
};

/** An update's leftovers: partial folders and the half-made link. */
const leftovers = (installRoot: string) => readdirSync(installRoot).filter((n) => n.endsWith(".partial") || n === "current.next");

describe("setup update", () => {
  it("checks the offered copy, moves the service onto it, then points current at it", async () => {
    const w = world();
    const r = await update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService });
    expect(r).toMatchObject({ updated: true, from: FROM, to: TO, slack_connected: true });
    expect(r.updated && r.steps.map((s) => s.name)).toEqual(["check", "remove_service", "install_service", "wait", "switch"]);
    expect(r.updated && r.steps.every((s) => s.ok)).toBe(true);
    expect(w.calls.some((c) => c.startsWith("gh ") || c.startsWith("tar "))).toBe(false);
    expect(w.calls[0]).toBe("remove_service");
    expect(w.calls[1]).toBe(`node ${join(w.installRoot, TO, ENTRY)} setup service install --json --state-dir ${w.stateDir} [${15 * 60_000}]`);
    expect(w.current()).toBe(TO);
    expect(realpathSync(join(w.installRoot, "current"))).toBe(realpathSync(join(w.installRoot, TO)));
    expect(leftovers(w.installRoot)).toEqual([]);
    // The running build's folder (current's old target) is kept; older builds are pruned; other files stay.
    expect(existsSync(join(w.installRoot, FROM, ENTRY))).toBe(true);
    expect(existsSync(join(w.installRoot, OLD))).toBe(false);
    expect(existsSync(join(w.installRoot, "notes.txt"))).toBe(true);
  });

  it("leaves --state-dir out for the default state folder", async () => {
    const w = world({ defaultStateDir: true });
    await update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService });
    expect(w.calls.find((c) => c.startsWith("node "))).toBe(`node ${join(w.installRoot, TO, ENTRY)} setup service install --json [${15 * 60_000}]`);
  });

  it("never deletes a checkout the command runs from outside the install root", async () => {
    const w = world({ checkoutInstall: true });
    const r = await update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService });
    expect(r.updated).toBe(true);
    expect(existsSync(join(w.install, ENTRY))).toBe(true);
    expect(w.current()).toBe(TO);
    // The successful update leaves its record beside the builds (GH-462).
    expect(readdirSync(w.installRoot).sort()).toEqual([TO, "auto-update.json", "current", "notes.txt"].sort());
    expect(lstatSync(join(w.installRoot, "current")).isSymbolicLink()).toBe(true);
  });

  it("fails before the service stops when the copy isn't whole or holds another version, and deletes it", async () => {
    for (const brokenCopy of ["no_native", "other_stamp"] as const) {
      const w = world({ brokenCopy });
      const e = await failure(update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService }));
      expect(e.code).toBe("update_failed");
      expect(e.details).toMatchObject({ failed_step: "check", rolled_back: true, from: FROM, to: TO });
      expect((e.details.steps as { name: string }[]).map((s) => s.name)).toEqual(["check"]);
      expect(w.removed()).toBe(0);
      expect(w.calls.some((c) => c.startsWith("node"))).toBe(false);
      expect(w.current()).toBe(FROM);
      expect(existsSync(join(w.installRoot, TO))).toBe(false);
      expect(leftovers(w.installRoot)).toEqual([]);
    }
  });

  it("restores the service through the running install when the new build never answers, and leaves current alone", async () => {
    const w = world({ neverAnswers: true });
    const e = await failure(update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService }));
    expect(e.code).toBe("update_failed");
    expect(e.details).toMatchObject({ failed_step: "wait", rolled_back: true, from: FROM, to: TO });
    const names = (e.details.steps as { name: string }[]).map((s) => s.name);
    expect(names.slice(0, 4)).toEqual(["check", "remove_service", "install_service", "wait"]);
    expect(names).toContain("restore");
    expect(names).not.toContain("switch");
    expect(w.calls.filter((c) => c.startsWith("node ")).at(-1)).toMatch(new RegExp(`^node ${w.install}/${ENTRY.replace(/\./g, "\\.")} setup service install --json`));
    expect(w.current()).toBe(FROM);
    expect(existsSync(join(w.installRoot, OLD))).toBe(true);
  });

  it("restores the service when the new build's service install fails", async () => {
    const w = world({ fail: "install_service" });
    const e = await failure(update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService }));
    expect(e.details).toMatchObject({ failed_step: "install_service", rolled_back: true });
    expect(e.message).toContain("systemctl --user start failed");
    expect(w.current()).toBe(FROM);
  });

  it("says the service is stopped, and how to start it, when the restore fails too", async () => {
    const w = world({ fail: "install_service", restoreFails: true });
    const e = await failure(update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService }));
    expect(e.code).toBe("update_failed");
    expect(e.details).toMatchObject({ failed_step: "install_service", rolled_back: false });
    expect(e.message).toContain("install_service");
    expect(e.message).toMatch(/stopped/);
    expect(e.message).toContain("command-center setup service install");
    expect(w.current()).toBe(FROM);
  });

  it("only removes, installs and waits through the running install when a restart is needed", async () => {
    const w = world();
    const r = await update(w.ctx, { version: v("restart_needed", { newest: offerOf(FROM), running: { id: OLD } }), status: w.status, removeService: w.removeService });
    expect(r).toMatchObject({ updated: true, from: OLD, to: FROM });
    expect(r.updated && r.steps.map((s) => s.name)).toEqual(["remove_service", "install_service", "wait"]);
    expect(w.calls.some((c) => c.startsWith("gh") || c.startsWith("tar"))).toBe(false);
    expect(w.calls.find((c) => c.startsWith("node "))).toContain(`node ${join(w.install, ENTRY)} setup service install --json`);
    expect(w.current()).toBe(FROM);
    expect(existsSync(join(w.installRoot, OLD))).toBe(true);
  });

  it("takes from as the installed build when the service is stopped", async () => {
    const w = world();
    const r = await update(w.ctx, { version: v("update_available", { running: null }), status: w.status, removeService: w.removeService });
    expect(r).toMatchObject({ updated: true, from: FROM, to: TO });
  });

  it("does nothing when current", async () => {
    const w = world();
    expect(await update(w.ctx, { version: v("current"), status: w.status, removeService: w.removeService })).toEqual({ updated: false, state: "current" });
    expect(w.calls).toEqual([]);
  });

  it("refuses when blocked, before any service command", async () => {
    const w = world();
    const e = await failure(update(w.ctx, { version: v("blocked", { reason: "unsupported_platform", platform: null }), status: w.status, removeService: w.removeService }));
    expect(e.code).toBe("update_blocked");
    expect(e.details).toMatchObject({ reason: "unsupported_platform" });
    expect(w.removed()).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it("refuses inside a session the service runs, before anything else", async () => {
    const w = world();
    w.ctx.env = { CC_SESSION_TOKEN: "t" };
    let checked = false;
    const e = await failure(update(w.ctx, { version: async () => ((checked = true), v("update_available")()), status: w.status, removeService: w.removeService }));
    expect(e.code).toBe("update_blocked");
    expect(e.details).toMatchObject({ reason: "inside_service" });
    expect(checked).toBe(false);
    expect(w.removed()).toBe(0);
    expect(w.calls).toEqual([]);
  });
});

describe("setup update --auto (GH-462)", () => {
  const NEWER = "5555555555555555-66666666";
  type Activity = NonNullable<ServiceStatus["activity"]>;
  const quiet: Activity = { open_turns: 0, last_turn_ended_at: null };
  /** A world whose settings say `updates.auto`, and whose service answers with `activity`. */
  const auto = (o: Parameters<typeof world>[0] & { autoOn?: boolean; activity?: Activity | null } = {}) => {
    const w = world(o);
    writeFileSync(
      w.ctx.configPath,
      `slack: { app_token: xapp-1, bot_token: xoxb-1, team_id: T1 }\nowners: [U1]\nupdates: { auto: ${o.autoOn !== false} }\n`,
    );
    let activity: Activity | null = o.activity === undefined ? quiet : o.activity;
    const status = async (): Promise<ServiceStatus | undefined> => {
      const s = await w.status();
      return s && activity !== null ? { ...s, activity } : s;
    };
    const run = (version = v("update_available")) => update(w.ctx, { version, status, removeService: w.removeService }, { auto: true });
    const record = () => readAutoUpdateRecord(w.stateDir);
    return { ...w, run, record, setActivity: (a: Activity | null) => (activity = a) };
  };
  const moved = (calls: string[]) => calls.filter((c) => c === "remove_service");

  it("waits, touching nothing, for each reason the design names", async () => {
    const cases: [ReturnType<typeof auto>, Parameters<ReturnType<typeof auto>["run"]>[0], string][] = [
      [auto({ autoOn: false }), v("update_available"), "off"],
      [auto(), v("current"), "current"],
      [auto(), v("restart_needed"), "other_build"],
      [auto(), v("update_available", { running: { id: OLD } }), "other_build"],
      [auto(), v("update_available", { running: null }), "stopped"],
      [auto({ activity: { open_turns: 1, last_turn_ended_at: null } }), v("update_available"), "busy"],
      [auto({ activity: null }), v("update_available"), "busy"],
    ];
    for (const [w, version, waited] of cases) {
      expect(await w.run(version)).toMatchObject({ updated: false, waited });
      expect(moved(w.calls)).toEqual([]);
      expect(w.removed()).toBe(0);
      expect(w.record()).toMatchObject({ outcome: "waited", waited });
    }
  });

  it("updates as soon as no turn is open, however recently the last one ended (GH-972)", async () => {
    const w = auto({ activity: { open_turns: 0, last_turn_ended_at: "2026-11-02T09:59:00.000Z" } });
    w.ctx.now = (() => {
      let t = Date.parse("2026-11-02T10:00:00.000Z");
      return () => (t += 2000);
    })();
    expect(await w.run()).toMatchObject({ updated: true, to: TO });
  });

  it("updates a quiet service and records it", async () => {
    const w = auto();
    const r = await w.run();
    expect(r).toMatchObject({ updated: true, from: FROM, to: TO });
    expect(w.current()).toBe(TO);
    expect(w.record()).toMatchObject({ outcome: "updated", from: FROM, to: TO });
  });

  it("stops before removing the service when a turn starts during the check", async () => {
    const w = auto();
    let asked = 0;
    const status = async (): Promise<ServiceStatus | undefined> => {
      asked++;
      const s = await w.status();
      return s && { ...s, activity: asked === 1 ? quiet : { open_turns: 1, last_turn_ended_at: null } };
    };
    const r = await update(w.ctx, { version: v("update_available"), status, removeService: w.removeService }, { auto: true });
    expect(r).toMatchObject({ updated: false, waited: "busy" });
    expect(w.removed()).toBe(0);
    expect(w.current()).toBe(FROM);
  });

  it("doesn't retry a version whose automatic update failed, and does try a newer one", async () => {
    const w = auto({ neverAnswers: true });
    expect((await failure(w.run())).code).toBe("update_failed");
    expect(w.record()).toMatchObject({ outcome: "failed", to: TO });
    expect(await w.run()).toMatchObject({ waited: "failed_before" });
    expect(await w.run()).toMatchObject({ waited: "failed_before" });
    expect(w.record()).toMatchObject({ waited: "failed_before", previous: { outcome: "failed", to: TO } });
    layOut(join(w.installRoot, NEWER), NEWER);
    const before = w.removed();
    await w.run(v("update_available", { newest: offerOf(NEWER) })).catch(() => undefined);
    expect(w.removed()).toBe(before + 1);
  });

  it("refuses while another update holds the lock, and takes over a dead one's", async () => {
    const w = auto();
    // A live process that took the lock just now (the world's clock starts near 0).
    writeFileSync(join(w.installRoot, ".update.lock"), `${process.pid} 0`);
    const busy = await failure(w.run());
    expect(busy.code).toBe("update_blocked");
    expect(busy.details).toMatchObject({ reason: "update_running" });
    expect((await failure(update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService }))).code).toBe("update_blocked");
    writeFileSync(join(w.installRoot, ".update.lock"), "999999999 0");
    expect(await w.run()).toMatchObject({ updated: true });
    expect(existsSync(join(w.installRoot, ".update.lock"))).toBe(false);
  });

  it("takes over a lock older than an hour, whose process id may name another process after a reboot", async () => {
    const w = auto();
    writeFileSync(join(w.installRoot, ".update.lock"), `${process.pid} 0`);
    let t = 2 * 60 * 60_000;
    w.ctx.now = () => (t += 2000);
    expect(await w.run()).toMatchObject({ updated: true });
    expect(readdirSync(w.installRoot).filter((n) => n.startsWith(".update.lock"))).toEqual([]);
  });

  it("leaves a lock alone that another process took after its own", async () => {
    const w = auto();
    const unlock = takeUpdateLock(w.stateDir);
    writeFileSync(join(w.installRoot, ".update.lock"), "4242 1");
    unlock();
    expect(readFileSync(join(w.installRoot, ".update.lock"), "utf8")).toBe("4242 1");
  });

  it("is busy only while a turn is open, or when the service reports no activity (GH-972)", () => {
    expect(isBusy({ connected: true, activity: { open_turns: 1, last_turn_ended_at: null } })).toBe(true);
    expect(isBusy({ connected: true })).toBe(true);
    expect(isBusy({ connected: true, activity: { open_turns: 0, last_turn_ended_at: "yesterday" } })).toBe(false);
    expect(isBusy({ connected: true, activity: { open_turns: 0, last_turn_ended_at: new Date().toISOString() } })).toBe(false);
  });

  it("an operator's successful update records it, which clears the skip", async () => {
    const w = auto();
    await update(w.ctx, { version: v("update_available"), status: w.status, removeService: w.removeService });
    expect(w.record()).toMatchObject({ outcome: "updated", to: TO });
  });

  it("the version check and doctor's check report the automatic update", async () => {
    const w = auto({ neverAnswers: true });
    await w.run().catch(() => undefined);
    const ver = await version(w.ctx, { status: async () => undefined });
    expect(ver.auto_update).toMatchObject({ enabled: true, updater_installed: false, last: { outcome: "failed", to: TO } });
    expect(await autoUpdateCheck(w.ctx)).toMatchObject({ name: "auto_update", ok: true, warning: true });
  });
});
