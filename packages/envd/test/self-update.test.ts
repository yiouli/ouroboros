/**
 * ACX-7: self-update checks daily and when the control plane reports a newer protocol, verifies the release with
 * cosign verify-blob against ReleaseIdentity before anything is unpacked, and a pinned ReleaseVersion stops it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DAY_MS, SelfUpdate } from "../src/agent/self-update.js";

const INSTALL = join(import.meta.dirname, "../service/install-release.sh");
const release = { url: "https://releases.test", version: "latest", identity: "sigstore:https://token.actions.githubusercontent.com#https://github.com/o/r/.github/workflows/release-executor.yml@refs/heads/main" };

describe("ACX-7: when the executor updates itself", () => {
  const updater = (o: { version?: string; latest?: string; current?: string; intervalMs?: number } = {}) => {
    const installs: string[] = [], reads: string[] = [];
    const u = new SelfUpdate({
      release: { ...release, version: o.version ?? "latest" }, current: o.current ?? "1.0.0", intervalMs: o.intervalMs ?? DAY_MS,
      fetchText: async (url) => { reads.push(url); return o.latest ?? "1.1.0"; }, install: async (v) => void installs.push(v),
    });
    return { u, installs, reads };
  };

  it("installs ReleaseUrl/latest when it names another version, and nothing when it names this one", async () => {
    const a = updater();
    expect(await a.u.check("daily")).toEqual({ kind: "installing", version: "1.1.0" });
    expect(a.reads).toEqual(["https://releases.test/latest"]);
    expect(a.installs).toEqual(["1.1.0"]);
    const b = updater({ latest: "1.0.0" });
    expect(await b.u.check("daily")).toEqual({ kind: "current", version: "1.0.0" });
    expect(b.installs).toEqual([]);
  });

  it("a pinned ReleaseVersion never reads latest or installs, whatever asks", async () => {
    const a = updater({ version: "1.0.0" });
    expect(a.u.pinned).toBe(true);
    expect(await a.u.check("daily")).toEqual({ kind: "pinned", version: "1.0.0" });
    a.u.onProtocol(9, 2);
    a.u.start();
    await new Promise((r) => setTimeout(r, 20));
    a.u.stop();
    expect(a.reads).toEqual([]);
    expect(a.installs).toEqual([]);
  });

  it("checks at once when the control plane reports a newer protocol, not an equal or older one", async () => {
    const a = updater();
    a.u.onProtocol(2, 2);
    a.u.onProtocol(1, 2);
    await new Promise((r) => setTimeout(r, 10));
    expect(a.reads).toEqual([]);
    a.u.onProtocol(3, 2);
    await expect.poll(() => a.installs).toEqual(["1.1.0"]);
  });

  it("checks once a day by default", () => {
    const every = vi.spyOn(globalThis, "setInterval");
    const u = new SelfUpdate({ release, current: "1.0.0", fetchText: async () => "1.0.0", install: async () => {} });
    u.start();
    u.stop();
    expect(DAY_MS).toBe(86_400_000);
    expect(every.mock.calls.at(-1)![1]).toBe(DAY_MS);
    every.mockRestore();
  });

  it("checks daily", async () => {
    const a = updater({ intervalMs: 15 });
    a.u.start();
    await expect.poll(() => a.reads.length, { timeout: 2_000 }).toBeGreaterThanOrEqual(3);
    a.u.stop();
  });

  it("a latest that doesn't name a version installs nothing", async () => {
    const a = updater({ latest: "../../etc/passwd" });
    expect((await a.u.check("daily")).kind).toBe("failed");
    expect(a.installs).toEqual([]);
  });
});

describe("ACX-7: install-release.sh verifies before it unpacks", () => {
  /** A release directory served as file://, a fake cosign that passes only a matching identity, and systemctl recorded. */
  const setup = (cosignOk: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-rel-"));
    const rel = join(dir, "rel"), root = join(dir, "opt"), sd = join(dir, "systemd"), log = join(dir, "log");
    for (const d of [join(rel, "2.0.0"), join(dir, "stage/pixie-executor/service"), sd]) mkdirSync(d, { recursive: true });
    writeFileSync(join(rel, "latest"), "2.0.0\n");
    writeFileSync(join(dir, "stage/pixie-executor/VERSION"), "2.0.0\n");
    writeFileSync(join(dir, "stage/pixie-executor/service/pixie-executor.service"), "[Service]\n");
    writeFileSync(join(dir, "stage/pixie-executor/service/install-release.sh"), "#!/bin/sh\n");
    execFileSync("tar", ["-czf", join(rel, "2.0.0/pixie-executor-2.0.0-linux-x64.tar.gz"), "-C", join(dir, "stage"), "pixie-executor"]);
    writeFileSync(join(rel, "2.0.0/pixie-executor-2.0.0-linux-x64.tar.gz.sigstore.json"), "{}");
    writeFileSync(join(rel, "2.0.0/pixie-executor-2.0.0-linux-x64.tar.gz.sig"), "sig");
    const cosign = join(dir, "cosign");
    writeFileSync(cosign, `#!/bin/sh\necho "cosign $*" >> ${log}\n${cosignOk ? "exit 0" : "echo 'error: none of the expected identities matched' >&2; exit 1"}\n`);
    const systemctl = join(dir, "systemctl");
    writeFileSync(systemctl, `#!/bin/sh\necho "systemctl $*" >> ${log}\n`);
    chmodSync(cosign, 0o755);
    chmodSync(systemctl, 0o755);
    const run = (version = "latest", identity = release.identity) => spawnSync("bash", [INSTALL, `file://${rel}`, version, identity], {
      encoding: "utf8", env: { ...process.env, PIXIE_EXECUTOR_ROOT: root, PIXIE_COSIGN: cosign, PIXIE_SYSTEMD_DIR: sd, PIXIE_SYSTEMCTL: systemctl },
    });
    return { root, sd, log, run };
  };

  it("checks the bundle against the identity, then switches current and restarts the service", () => {
    const s = setup(true);
    const r = s.run();
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(s.log, "utf8");
    expect(calls).toContain("cosign verify-blob --bundle");
    expect(calls).toContain("--certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/o/r/.github/workflows/release-executor.yml@refs/heads/main");
    expect(readlinkSync(join(s.root, "current"))).toBe(join(s.root, "releases/2.0.0"));
    expect(readFileSync(join(s.root, "current/VERSION"), "utf8").trim()).toBe("2.0.0");
    expect(existsSync(join(s.sd, "pixie-executor.service"))).toBe(true);
    expect(calls.trim().split("\n").at(-1)).toBe("systemctl restart pixie-executor.service");
  });

  it("a kms: identity checks the release's signature with the key, as the hosted suites' staging releases are signed", () => {
    const s = setup(true);
    const r = s.run("2.0.0", "kms:arn:aws:kms:us-east-2:203814181515:key/abc");
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(s.log, "utf8")).toMatch(/cosign verify-blob --key awskms:\/\/\/arn:aws:kms:us-east-2:203814181515:key\/abc --signature \S+\.tar\.gz\.sig --insecure-ignore-tlog=true/);
  });

  it("a key: identity checks the release's signature with the public key the stack pins", () => {
    const s = setup(true);
    const pem = Buffer.from("-----BEGIN PUBLIC KEY-----\nMFkw\n-----END PUBLIC KEY-----\n").toString("base64");
    const r = s.run("2.0.0", `key:${pem}`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(s.log, "utf8")).toMatch(/cosign verify-blob --key \S+release\.pub --signature \S+\.tar\.gz\.sig --insecure-ignore-tlog=true/);
  });

  it("a release that fails verification is never unpacked, and the service isn't touched", () => {
    const s = setup(false);
    const r = s.run("2.0.0");
    expect(r.status).not.toBe(0);
    expect(existsSync(join(s.root, "releases/2.0.0"))).toBe(false);
    expect(existsSync(join(s.root, "current"))).toBe(false);
    expect(readFileSync(s.log, "utf8")).not.toContain("systemctl");
  });
});
