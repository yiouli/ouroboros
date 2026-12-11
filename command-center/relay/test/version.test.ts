import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setupContext, type Exec, type SetupContext } from "../src/setup/context.js";
import { runSetup } from "../src/setup/index.js";
import type { ServiceStatus } from "../src/setup/verify.js";
import { buildId, readInstalled, version } from "../src/setup/version.js";

const A = "a".repeat(40);
const B = "1111111111111111-22222222";
const C = "3333333333333333-44444444";

/** An install folder with an optional build stamp, and the offers sessions made, as `[version, plugin installed at]`. */
function world(o: { installed?: string | null | "none"; offers?: [string, string][]; platform?: NodeJS.Platform; arch?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "relay-version-"));
  const install = join(root, "install", "current");
  if (o.installed !== "none") {
    const dist = join(install, "command-center", "dist");
    mkdirSync(dist, { recursive: true });
    const id = o.installed === undefined ? A : o.installed;
    writeFileSync(join(dist, "build-info.json"), JSON.stringify(id !== null && id.length !== 40 ? { version: id } : { commit: id, dirty: false, built_at: "2026-10-31T00:00:00Z" }));
  }
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "install"), { recursive: true });
  const offers = (o.offers ?? []).map(([version, at]) => ({ version, plugin_folder: `/cache/${version}`, plugin_installed_at: at, offered_at: at }));
  writeFileSync(join(stateDir, "install", "offers.json"), JSON.stringify(offers));
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  const base = setupContext({ stateDir, env: {} });
  const ctx: SetupContext = { ...base, install, exec, platform: o.platform ?? "linux", arch: o.arch ?? "x64" };
  return { ctx, calls, install };
}

const answering = (id: string | null | undefined) => async (): Promise<ServiceStatus> =>
  id === undefined ? { connected: true } : { connected: true, build: id !== null && id.length !== 40 ? { version: id, commit: null, built_at: null } : { commit: id, built_at: "x" } };
const stopped = async () => undefined;

describe("setup version", () => {
  it("is blocked on a platform the bundle carries no native library for", async () => {
    for (const [platform, arch] of [["win32", "x64"], ["linux", "arm64"]] as const) {
      const w = world({ platform, arch, offers: [[B, "2026-11-01T00:00:00Z"]] });
      expect(await version(w.ctx, { status: answering(A) })).toMatchObject({ state: "blocked", reason: "unsupported_platform", platform: null });
    }
  });

  it("offers an update when the newest offered copy differs from the installed build", async () => {
    const w = world({ installed: A, offers: [[B, "2026-11-01T00:00:00Z"]] });
    expect(await version(w.ctx, { status: answering(A) })).toMatchObject({
      state: "update_available",
      platform: "linux-x64",
      installed: { id: A },
      running: { id: A },
      newest: { version: B },
    });
  });

  it("offers an update when nothing is installed", async () => {
    const w = world({ installed: "none", offers: [[B, "2026-11-01T00:00:00Z"]] });
    expect(await version(w.ctx, { status: stopped })).toMatchObject({ state: "update_available", installed: null, running: null });
  });

  it("takes the copy whose plugin folder Claude Code installed last as the newest", async () => {
    const w = world({ installed: B, offers: [[C, "2026-11-01T00:00:00Z"], [B, "2026-11-02T00:00:00Z"]] });
    expect(await version(w.ctx, { status: answering(B) })).toMatchObject({ state: "current", newest: { version: B } });
  });

  it("needs a restart when the installed build is newest but the service runs another, or an unstamped one", async () => {
    const w = world({ installed: B, offers: [[B, "2026-11-01T00:00:00Z"]] });
    expect(await version(w.ctx, { status: answering(C) })).toMatchObject({ state: "restart_needed" });
    expect(await version(w.ctx, { status: answering(undefined) })).toMatchObject({ state: "restart_needed", running: { id: null } });
  });

  it("never needs a restart for a stopped service", async () => {
    const w = world({ installed: B, offers: [[B, "2026-11-01T00:00:00Z"]] });
    expect(await version(w.ctx, { status: stopped })).toMatchObject({ state: "current", running: null });
  });

  it("is current with no offer, on the installed build, and asks GitHub nothing", async () => {
    const w = world({ installed: A });
    expect(await version(w.ctx, { status: answering(A) })).toMatchObject({ state: "current", newest: null });
    expect(w.calls.filter((c) => c.startsWith("gh "))).toEqual([]);
  });

  it("accepts --no-fetch from skills written for an earlier build", async () => {
    const w = world({ installed: A });
    const code = await runSetup(["version", "--no-fetch", "--json"], { ctx: () => w.ctx, out: { stdout: () => {}, stderr: () => {} } });
    expect(code).toBe(0);
  });
});

describe("readInstalled and buildId", () => {
  const install = (stamp: unknown) => {
    const root = mkdtempSync(join(tmpdir(), "cc-installed-"));
    mkdirSync(join(root, "command-center", "dist"), { recursive: true });
    writeFileSync(join(root, "command-center", "dist", "build-info.json"), JSON.stringify(stamp));
    return root;
  };

  it("reads a plugin bundle's stamp, with no commit or build time", () => {
    const got = readInstalled(install({ version: "d05c6e585219e03f" }));
    expect(got).toEqual({ version: "d05c6e585219e03f", commit: null, built_at: null });
    expect(buildId(got)).toBe("d05c6e585219e03f");
  });

  it("names a checkout build or a release by its commit", () => {
    const got = readInstalled(install({ commit: "abc123", dirty: false, built_at: "2026-10-31T00:00:00Z" }));
    expect(got).toEqual({ commit: "abc123", built_at: "2026-10-31T00:00:00Z" });
    expect(buildId(got)).toBe("abc123");
    expect(buildId(null)).toBeNull();
  });
});
