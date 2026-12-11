import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { takeUpdateLock } from "./autoUpdate.js";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";

/**
 * A plugin folder a Claude Code session offered to the command center (design §7.6): its copy's
 * version, the folder it was copied from, and when Claude Code installed that folder.
 */
export interface Offer {
  version: string;
  plugin_folder: string;
  /** ISO 8601: the plugin folder's modification time, when Claude Code installed that plugin version. */
  plugin_installed_at: string;
  offered_at: string;
}

const ENTRY = ["command-center", "relay", "dist", "bin", "command-center.js"];
const STAMP = ["command-center", "dist", "build-info.json"];
const BIN_HASH_CHARS = 8;

const offersFile = (stateDir: string) => join(stateDir, "install", "offers.json");

/** Every offer, newest plugin version first: the latest `plugin_installed_at`, never the latest `offered_at`. */
export function readOffers(stateDir: string): Offer[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(offersFile(stateDir), "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const offers = raw.filter(
    (o): o is Offer =>
      typeof o === "object" && o !== null && ["version", "plugin_folder", "plugin_installed_at", "offered_at"].every((k) => typeof (o as Record<string, unknown>)[k] === "string"),
  );
  return offers.sort((a, b) => Date.parse(b.plugin_installed_at) - Date.parse(a.plugin_installed_at));
}

function writeOffers(stateDir: string, offers: Offer[]): void {
  const file = offersFile(stateDir);
  mkdirSync(join(stateDir, "install"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(offers, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Records an offer, one entry per version. */
export function writeOffer(stateDir: string, o: Offer): void {
  writeOffers(stateDir, [o, ...readOffers(stateDir).filter((x) => x.version !== o.version)]);
}

/** Drops the offer of a version, as when its copy failed its check. */
export function dropOffer(stateDir: string, version: string): void {
  writeOffers(stateDir, readOffers(stateDir).filter((x) => x.version !== version));
}

/** Every file under a folder, as paths relative to it, in path order. */
function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** The `version` a folder's command center stamp names, or null when it has no stamp or the stamp names none. */
function stampedVersion(folder: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(folder, ...STAMP), "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || !("version" in raw)) return null;
  const { version } = raw;
  return typeof version === "string" && version ? version : null;
}

/** A plugin folder's bundle version, from its stamp, or null when it holds no bundle. */
const bundleVersion = stampedVersion;

/**
 * A copy's version: the bundle's version joined to a hash of the plugin's `bin/` folder, so a plugin
 * version that changes `ob` alone is still a new copy. Null for a folder with no bundle.
 */
export function copyVersion(pluginFolder: string): string | null {
  const bundle = bundleVersion(pluginFolder);
  if (bundle === null) return null;
  const hash = createHash("sha256");
  const bin = join(pluginFolder, "bin");
  if (existsSync(bin)) {
    for (const f of filesOf(bin)) {
      hash.update(f);
      hash.update("\0");
      hash.update(readFileSync(join(bin, f)));
      hash.update("\0");
    }
  }
  return `${bundle}-${hash.digest("hex").slice(0, BIN_HASH_CHARS)}`;
}

/** What is wrong with a copy, or null when it is whole and stamped with `version` (design §7.5 step 3). */
export function copyProblem(dir: string, version: string, platform: string): string | null {
  if (!existsSync(join(dir, ...ENTRY))) return `the copy has no ${ENTRY.join("/")}`;
  if (!existsSync(join(dir, ...STAMP))) return `the copy has no ${STAMP.join("/")}`;
  const stamped = stampedVersion(dir);
  if (stamped !== version) return `the copy's stamp names ${stamped ?? "no version"}, not ${version}`;
  if (!existsSync(join(dir, "command-center", "native", `ruspty.${platform}.node`))) return `the copy has no native library for ${platform}`;
  if (!existsSync(join(dir, "command-center", "plugin", ".claude-plugin", "plugin.json"))) return "the copy has no command-center/plugin/.claude-plugin/plugin.json";
  return null;
}

const platformOf = (ctx: Pick<SetupContext, "platform" | "arch">) => `${ctx.platform}-${ctx.arch}`;

export type OfferResult = { ok: true; version: string; install: string; copied: boolean } | { ok: false; error: "no_bundle" | "update_running"; message: string };

/**
 * `command-center setup offer --from <plugin folder>` (design §7.6): copies the whole plugin folder into
 * `<install root>/<copy version>/` unless it is there already, rewrites the copy's stamp with that
 * version, and records the offer. It gives up quietly while an update holds the install folder.
 */
export async function offer(ctx: SetupContext, from: string): Promise<OfferResult> {
  const version = copyVersion(from);
  if (version === null) return { ok: false, error: "no_bundle", message: `${from} holds no command center bundle` };
  let unlock: () => void;
  try {
    unlock = takeUpdateLock(ctx.stateDir, ctx.now);
  } catch (err) {
    if (err instanceof SetupFailure && err.code === "update_blocked") return { ok: false, error: "update_running", message: err.message };
    throw err;
  }
  try {
    const root = join(ctx.stateDir, "install");
    const target = join(root, version);
    let copied = false;
    if (!existsSync(target)) {
      const partial = `${target}.partial`;
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      try {
        cpSync(from, partial, { recursive: true });
        writeFileSync(join(partial, ...STAMP), `${JSON.stringify({ version, bundle: bundleVersion(from) })}\n`);
        const problem = copyProblem(partial, version, platformOf(ctx));
        if (problem) throw new SetupFailure("command_failed", `the plugin folder ${from} isn't a whole command center: ${problem}`);
        renameSync(partial, target);
        copied = true;
      } finally {
        rmSync(partial, { recursive: true, force: true });
      }
    }
    writeOffer(ctx.stateDir, {
      version,
      plugin_folder: from,
      plugin_installed_at: statSync(from).mtime.toISOString(),
      offered_at: new Date(ctx.now()).toISOString(),
    });
    return { ok: true, version, install: target, copied };
  } finally {
    unlock();
  }
}

/** `command-center setup install --from <plugin folder>` (design §7.6): the first install, an offer and then the `current` link. */
export async function installFrom(ctx: SetupContext, from: string): Promise<OfferResult> {
  const r = await offer(ctx, from);
  if (!r.ok) return r;
  const root = join(ctx.stateDir, "install");
  const tmp = join(root, "current.next");
  rmSync(tmp, { force: true });
  symlinkSync(r.version, tmp);
  renameSync(tmp, join(root, "current"));
  return r;
}
