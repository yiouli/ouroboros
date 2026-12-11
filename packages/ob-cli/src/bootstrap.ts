/**
 * Detection (docs/ouroboros/implementation.md section 9.4). Reading a skill's settings (`context`, `env`) never writes: it runs
 * the detectors for that skill's unset fields and shows what they find as unconfirmed, in memory, so
 * a read-only command such as /ob:investigate leaves the repo untouched. A value is saved only when
 * the user confirms it (`ob profile set`), or by `init`, which runs every detector and writes. The
 * write-through `bootstrap` remains for callers that want it.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FIELDS } from "./schema.js";
import { DETECTORS, defaultRun, type Run } from "./detect.js";
import { ensureDir, loadProfile, ProfileError, profileDir, type LoadOptions } from "./profile.js";
import { fieldsFor } from "./context.js";
import { writeValues, type Entry } from "./set.js";

export interface BootstrapOptions extends LoadOptions { run?: Run }

const rootOf = (dir: string) => dirname(dir);

function detectEntries(ids: string[], dir: string, run: Run): Entry[] {
  const profile = loadProfile({ dir });
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const detector = DETECTORS[id];
    if (!detector) throw new ProfileError(`the schema names detector ${id}, which does not exist`);
    for (const [path, value] of Object.entries(detector({ root: rootOf(dir), run }))) {
      const def = FIELDS[path];
      const alreadySet = path in profile.values && !profile.defaulted.has(path);
      if (!def || def.neverGuess || seen.has(path) || alreadySet) continue;
      seen.add(path);
      entries.push({ path, value, unconfirmed: true });
    }
  }
  return entries;
}

/** Ignores the local profile in the repo's .gitignore, once. */
export function ignoreLocal(dir: string): boolean {
  const gitignore = join(rootOf(dir), ".gitignore");
  const line = ".ouroboros/profile.local.yaml";
  const text = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  if (text.split("\n").some((l) => l.trim() === line)) return false;
  appendFileSync(gitignore, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  return true;
}

export function bootstrap(skill: string, opts: BootstrapOptions = {}): string[] {
  const dir = opts.dir ?? profileDir();
  const run = opts.run ?? defaultRun;
  const profile = loadProfile({ ...opts, dir });
  const unset = fieldsFor(skill).filter(([p, d]) => d.detect && (!(p in profile.values) || profile.defaulted.has(p)));
  const ids = [...new Set(unset.map(([, d]) => d.detect!))].filter((id) => !profile.detected.has(id));
  if (!ids.length) return [];
  const fresh = !existsSync(join(dir, "profile.yaml"));
  const entries = detectEntries(ids, dir, run);
  ensureDir(dir);
  const notices = writeValues(entries, { ...opts, dir, detected: ids }).map((p) => `detected ${p}`);
  if (fresh && ignoreLocal(dir)) notices.push("added .ouroboros/profile.local.yaml to .gitignore");
  return notices;
}

/** The values a skill's unset, detectable fields would get, without writing anything. */
export function detectForRead(skill: string, opts: BootstrapOptions = {}): Entry[] {
  const dir = opts.dir ?? profileDir();
  const profile = loadProfile({ ...opts, dir });
  const unset = fieldsFor(skill).filter(([p, d]) => d.detect && (!(p in profile.values) || profile.defaulted.has(p)));
  const ids = [...new Set(unset.map(([, d]) => d.detect!))].filter((id) => !profile.detected.has(id));
  if (!ids.length) return [];
  const wanted = new Set(unset.map(([p]) => p));
  return detectEntries(ids, dir, opts.run ?? defaultRun).filter((e) => wanted.has(e.path));
}

export function redetect(path: string, opts: BootstrapOptions = {}): string {
  const dir = opts.dir ?? profileDir();
  const def = FIELDS[path];
  if (!def) throw new ProfileError(`unknown field ${path}`);
  if (def.neverGuess || !def.detect) throw new ProfileError(`${path} is not detected from the repo. Ask the user, then record it with \`ob profile set\`.`);
  const value = DETECTORS[def.detect]!({ root: rootOf(dir), run: opts.run ?? defaultRun })[path];
  if (value === undefined) return `${path}: the repo gives no value to detect. Ask the user, then record it with \`ob profile set\`.`;
  return writeValues([{ path, value, unconfirmed: true }], { ...opts, dir })[0]!;
}

export function init(opts: BootstrapOptions = {}): string[] {
  const dir = opts.dir ?? profileDir();
  const run = opts.run ?? defaultRun;
  ensureDir(dir);
  const notices: string[] = [];
  if (ignoreLocal(dir)) notices.push("added .ouroboros/profile.local.yaml to .gitignore");
  const ids = Object.keys(DETECTORS);
  const entries = detectEntries(ids, dir, run);
  notices.push(...writeValues(entries, { ...opts, dir, detected: ids }).map((p) => `detected ${p}`));
  const waiting = loadProfile({ dir }).unconfirmed.size;
  notices.push(`${join(dir, "profile.yaml")} holds ${entries.length} detected value(s); ${waiting} await confirmation`);
  return notices;
}
