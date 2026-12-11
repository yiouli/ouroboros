/**
 * Where a hosted machine keeps its secrets (design §4.4, §13.3): the machine's relay key, the member's tokens. The
 * OS keychain (macOS Keychain, or libsecret's secret-tool with a session bus), else a 0600 file per secret under
 * the state directory's keychain/, for headless machines such as CI runners and test instances.
 */
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";

export interface Keychain {
  readonly kind: "macos" | "libsecret" | "file";
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

const SERVICE = "pixie-env";

const run = (cmd: string, args: string[], input?: string): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: "utf8" }, (err, out) => resolve({ code: err ? ((err as { code?: number }).code as number) || 1 : 0, out: String(out) }));
    if (input !== undefined) child.stdin?.end(input);
  });

const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;

export function fileKeychain(dir: string): Keychain {
  const path = (n: string) => {
    if (!/^[a-z0-9-]+$/.test(n)) throw new Error(`keychain: bad name ${n}`);
    return join(dir, n);
  };
  return {
    kind: "file",
    get: async (n) => { try { return readFileSync(path(n), "utf8"); } catch { return null; } },
    set: async (n, v) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(path(n), v, { mode: 0o600 }); },
    delete: async (n) => rmSync(path(n), { force: true }),
  };
}

function macKeychain(): Keychain {
  return {
    kind: "macos",
    get: async (n) => { const r = await run("security", ["find-generic-password", "-s", SERVICE, "-a", n, "-w"]); return r.code === 0 ? r.out.replace(/\n$/, "") : null; },
    set: async (n, v) => { const r = await run("security", ["add-generic-password", "-U", "-s", SERVICE, "-a", n, "-w", v]); if (r.code) throw new Error("the macOS keychain refused the secret"); },
    delete: async (n) => void (await run("security", ["delete-generic-password", "-s", SERVICE, "-a", n])),
  };
}

function libsecret(): Keychain {
  return {
    kind: "libsecret",
    get: async (n) => { const r = await run("secret-tool", ["lookup", "service", SERVICE, "account", n]); return r.code === 0 && r.out ? r.out : null; },
    set: async (n, v) => { const r = await run("secret-tool", ["store", "--label", `${SERVICE} ${n}`, "service", SERVICE, "account", n], v); if (r.code) throw new Error("libsecret refused the secret"); },
    delete: async (n) => void (await run("secret-tool", ["clear", "service", SERVICE, "account", n])),
  };
}

/** The OS keychain when this machine has one, else the 0600 file store. PIXIE_ENV_KEYCHAIN=file forces the files. */
export function osKeychain(stateDir: string): Keychain {
  const forced = process.env.PIXIE_ENV_KEYCHAIN;
  if (forced !== "file" && platform() === "darwin") return macKeychain();
  if (forced !== "file" && platform() === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS && has("secret-tool")) return libsecret();
  return fileKeychain(join(stateDir, "keychain"));
}
