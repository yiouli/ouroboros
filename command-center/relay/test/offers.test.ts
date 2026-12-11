import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setupContext, type Exec, type SetupContext } from "../src/setup/context.js";
import { copyVersion, installFrom, offer, readOffers } from "../src/setup/offers.js";
import { SetupFailure } from "../src/setup/result.js";
import { update } from "../src/setup/update.js";
import { version } from "../src/setup/version.js";

const RELEASE = "a".repeat(40);
const OLDER = "c".repeat(40);
const ENTRY = join("command-center", "relay", "dist", "bin", "command-center.js");

/** A plugin folder as Claude Code keeps one version of ob: its bin/ and the command center's bundle. */
function pluginFolder(root: string, name: string, o: { bundle: string; ob?: string; installedAt: Date; noNative?: boolean }) {
  const dir = join(root, "cache", name);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "ob"), o.ob ?? "ob 1");
  mkdirSync(join(dir, "command-center", "relay", "dist", "bin"), { recursive: true });
  writeFileSync(join(dir, ENTRY), "");
  mkdirSync(join(dir, "command-center", "dist"), { recursive: true });
  writeFileSync(join(dir, "command-center", "dist", "build-info.json"), JSON.stringify({ version: o.bundle }));
  mkdirSync(join(dir, "command-center", "plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, "command-center", "plugin", ".claude-plugin", "plugin.json"), "{}");
  mkdirSync(join(dir, "command-center", "native"), { recursive: true });
  writeFileSync(join(dir, "command-center", "native", "ruspty.linux-x64.node"), "native");
  utimesSync(dir, o.installedAt, o.installedAt);
  return dir;
}

/** A state folder whose `current` names a GitHub release, and a fake exec for a build's `setup service install`. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "relay-offers-"));
  const stateDir = join(root, "state");
  const installRoot = join(stateDir, "install");
  const release = join(installRoot, RELEASE);
  mkdirSync(join(release, "command-center", "relay", "dist", "bin"), { recursive: true });
  writeFileSync(join(release, ENTRY), "");
  mkdirSync(join(release, "command-center", "dist"), { recursive: true });
  writeFileSync(join(release, "command-center", "dist", "build-info.json"), JSON.stringify({ commit: RELEASE, dirty: false, built_at: "x" }));
  symlinkSync(RELEASE, join(installRoot, "current"));
  mkdirSync(join(installRoot, OLDER, "command-center"), { recursive: true });
  let running: string | null = RELEASE;
  let removed = 0;
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd === process.execPath ? "node" : cmd, ...args].join(" "));
    if (cmd === process.execPath && args.slice(1, 4).join(" ") === "setup service install") {
      const entry = args[0]!;
      running = entry.startsWith(join(installRoot, RELEASE)) ? RELEASE : entry.split("/install/")[1]!.split("/")[0]!;
      return { code: 0, stdout: JSON.stringify({ ok: true, active: true }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  const base = setupContext({ stateDir, env: {} });
  let t = 0;
  const ctx: SetupContext = { ...base, install: join(installRoot, "current"), exec, platform: "linux", arch: "x64", sleep: async () => {}, now: () => (t += 2000) };
  const status = async () => (running ? { connected: true, build: running.length === 40 ? { commit: running, built_at: "x" } : { version: running, commit: null, built_at: null } } : undefined);
  const removeService = async () => {
    removed++;
    calls.push("remove_service");
    return { unit: "u", active: false };
  };
  return { root, stateDir, installRoot, ctx, status, removeService, removed: () => removed, calls };
}

describe("setup offer", () => {
  it("copies a plugin folder once under its copy's version and records the offer", async () => {
    const w = world();
    const folder = pluginFolder(w.root, "v1", { bundle: "bundle1", installedAt: new Date("2026-11-01T00:00:00Z") });
    const id = copyVersion(folder)!;
    expect(id).toMatch(/^bundle1-[0-9a-f]{8}$/);

    const first = await offer(w.ctx, folder);
    expect(first).toMatchObject({ version: id, copied: true });
    expect(existsSync(join(w.installRoot, id, "bin", "ob"))).toBe(true);
    expect(readOffers(w.stateDir)).toEqual([expect.objectContaining({ version: id, plugin_folder: folder, plugin_installed_at: "2026-11-01T00:00:00.000Z" })]);

    expect(await offer(w.ctx, folder)).toMatchObject({ version: id, copied: false });
    expect(readOffers(w.stateDir)).toHaveLength(1);
  });

  it("names a copy anew when only the plugin's bin/ changes, so the supervisor's ob is always its own", () => {
    const w = world();
    const a = pluginFolder(w.root, "a", { bundle: "bundle1", ob: "ob 1", installedAt: new Date("2026-11-01T00:00:00Z") });
    const b = pluginFolder(w.root, "b", { bundle: "bundle1", ob: "ob 2", installedAt: new Date("2026-11-02T00:00:00Z") });
    expect(copyVersion(a)).not.toBe(copyVersion(b));
  });

  it("keeps the newer plugin version newest when an older session offers its folder after it", async () => {
    const w = world();
    const newer = pluginFolder(w.root, "new", { bundle: "bundle2", installedAt: new Date("2026-11-02T00:00:00Z") });
    const older = pluginFolder(w.root, "old", { bundle: "bundle1", installedAt: new Date("2026-11-01T00:00:00Z") });
    await offer(w.ctx, newer);
    await offer(w.ctx, older);
    expect(readOffers(w.stateDir)[0]!.version).toBe(copyVersion(newer));
    expect((await version(w.ctx, { status: async () => undefined })).newest?.version).toBe(copyVersion(newer));
  });

  it("the first install offers the folder and points current at it", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-install-"));
    const ctx = setupContext({ stateDir: join(root, "state"), env: {} });
    const folder = pluginFolder(root, "v1", { bundle: "bundle1", installedAt: new Date("2026-11-01T00:00:00Z") });
    const r = await installFrom(ctx, folder);
    expect(r).toMatchObject({ ok: true, version: copyVersion(folder) });
    expect(readlinkSync(join(root, "state", "install", "current"))).toBe(copyVersion(folder));
  });
});

describe("setup update from offers", () => {
  it("moves a service on a GitHub release onto the newest offered copy, keeps the release it moved from and removes an older one", async () => {
    const w = world();
    const folder = pluginFolder(w.root, "v1", { bundle: "bundle1", installedAt: new Date("2026-11-01T00:00:00Z") });
    await offer(w.ctx, folder);
    const id = copyVersion(folder)!;

    const r = await update(w.ctx, { status: w.status, removeService: w.removeService });
    expect(r).toMatchObject({ updated: true, from: RELEASE, to: id });
    expect(readlinkSync(join(w.installRoot, "current"))).toBe(id);
    expect(existsSync(join(w.installRoot, RELEASE))).toBe(true);
    expect(existsSync(join(w.installRoot, OLDER))).toBe(false);
    expect(w.calls.some((c) => c.startsWith("gh "))).toBe(false);
  });

  it("deletes a copy that fails its check, with its offer, and never stops the service", async () => {
    const w = world();
    const folder = pluginFolder(w.root, "v1", { bundle: "bundle1", installedAt: new Date("2026-11-01T00:00:00Z") });
    await offer(w.ctx, folder);
    const id = copyVersion(folder)!;
    // The copy loses its native library after it was offered.
    rmSync(join(w.installRoot, id, "command-center", "native"), { recursive: true });
    const err = await update(w.ctx, { status: w.status, removeService: w.removeService }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    expect((err as SetupFailure).details).toMatchObject({ failed_step: "check", rolled_back: true });
    expect(w.removed()).toBe(0);
    expect(existsSync(join(w.installRoot, id))).toBe(false);
    expect(readOffers(w.stateDir).some((o) => o.version === id)).toBe(false);
  });
});
