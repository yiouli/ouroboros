/**
 * The only read path for a project profile (docs/ouroboros/implementation.md §9.1, §9.3). Every read loads
 * .ouroboros/profile.yaml, deep-merges the personal part, migrates an older file in memory, refuses
 * a newer one, validates against the schema, and fills defaults. A read never writes: a plugin older
 * than this one may still read the same files, and would refuse them at a version it does not know.
 * Only migrateProfile, through `ob profile migrate`, writes a migrated file. The personal part is
 * the main checkout's profile.local.yaml, so every worktree reads one file, with its own
 * schema_version. It holds only personal fields: a shared field is set in profile.yaml alone.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { FIELDS, leafKind, leafPrefix, PART_NAME, SCHEMA_VERSION, typeName, type FieldDef, type PartLeaf } from "./schema.js";
import { MIGRATIONS, type Migration, type ProfilePart } from "./migrations.js";

export type Tree = Record<string, unknown>;

export interface Profile {
  dir: string;
  exists: boolean;
  /** Flattened field values after merge and defaults, keyed by dotted path. */
  values: Record<string, unknown>;
  /** Paths whose value came from a default rather than a file. */
  defaulted: Set<string>;
  unconfirmed: Set<string>;
  /** Detectors that have already run for this project, so bootstrap never repeats them. */
  detected: Set<string>;
  /** What the read changed on disk, such as a migration. */
  notices: string[];
}

export class ProfileError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(problems.length ? `${message}\n${problems.map((p) => `  - ${p}`).join("\n")}` : message);
  }
}

export interface LoadOptions {
  /** The .ouroboros directory. Defaults to OB_PROFILE_DIR, else <OB_PROFILE_ROOT>/.ouroboros, else <repo root>/.ouroboros. */
  dir?: string;
  currentVersion?: number;
  migrations?: Record<number, Migration>;
  fields?: Readonly<Record<string, FieldDef>>;
}

export const RESERVED = new Set(["schema_version", "meta.unconfirmed", "meta.detected"]);

export function profileDir(cwd = process.cwd()): string {
  if (process.env.OB_PROFILE_DIR) return process.env.OB_PROFILE_DIR;
  // A lane's worktree reads the main checkout's profile, while its commands run in the worktree.
  if (process.env.OB_PROFILE_ROOT) return join(process.env.OB_PROFILE_ROOT, ".ouroboros");
  let root = cwd;
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    // Not a git repo: the profile lives beside the working directory.
  }
  return join(root, ".ouroboros");
}

/** The repository's main checkout: the parent of its common git directory, shared by every worktree. */
export function mainCheckout(cwd: string): string | undefined {
  if (!existsSync(cwd)) return undefined;
  try {
    return dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  } catch {
    return undefined;
  }
}

/**
 * The personal part a profile directory reads: the main checkout's profile.local.yaml, or the
 * worktree's own when the main checkout has none. OB_PROFILE_DIR, and a directory outside git,
 * hold both files themselves.
 */
export function localProfilePath(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const own = join(dir, "profile.local.yaml");
  if (env.OB_PROFILE_DIR) return own;
  const main = mainCheckout(dirname(dir));
  if (!main) return own;
  const shared = join(main, ".ouroboros", "profile.local.yaml");
  return existsSync(shared) || !existsSync(own) ? shared : own;
}

export function getPath(tree: Tree, path: string): unknown {
  let cur: unknown = tree;
  for (const k of path.split(".")) { if (!isTree(cur)) return undefined; cur = cur[k]; }
  return cur;
}

/** Writes through a temporary file renamed over the target, so a reader never sees half a file. */
function writeWhole(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function readYaml(path: string): Tree | undefined {
  if (!existsSync(path)) return undefined;
  const doc = parse(readFileSync(path, "utf8")) as unknown;
  if (doc == null) return {};
  if (typeof doc !== "object" || Array.isArray(doc)) throw new ProfileError(`${path} must be a YAML mapping`);
  return doc as Tree;
}

const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);

export function deepMerge(base: Tree, over: Tree): Tree {
  const out: Tree = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isTree(v) && isTree(out[k]) ? deepMerge(out[k] as Tree, v) : v;
  return out;
}

/**
 * Flattens a profile tree to leaf paths, stopping at fields whose type is a map or parts. A parts
 * tree's `notes` key is its topic's notes setting, never a part.
 */
export function flatten(tree: Tree, fields = FIELDS, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tree)) {
    if (v === undefined) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    if (fields[path]?.type === "units" && isTree(v)) {
      const { notes, ...parts } = v;
      if (Object.keys(parts).length) out[path] = parts;
      if (notes !== undefined) out[`${path}.notes`] = notes;
    } else if (path in fields || RESERVED.has(path) || !isTree(v)) out[path] = v;
    else Object.assign(out, flatten(v, fields, path));
  }
  return out;
}

function checkType(def: FieldDef, v: unknown): boolean {
  const t = def.type;
  if (typeof t !== "string") return typeof v === "string" && t.enum.includes(v);
  switch (t) {
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "string[]": return Array.isArray(v) && v.every((x) => typeof x === "string");
    case "map": return isTree(v) && Object.values(v).every((x) => typeof x === "string");
    case "units": return isTree(v);
    case "counts": return isTree(v) && Object.values(v).every((x) => Number.isInteger(x) && (x as number) >= 0);
  }
}

/** The part and the setting inside it that a path such as parts.web.run.launch names, or undefined. */
export function partSetting(path: string, fields = FIELDS): { field: string; name: string; leaf: string } | undefined {
  const [field, name, ...rest] = path.split(".");
  if (!field || fields[field]?.type !== "units" || !name || !rest.length) return undefined;
  const leaf = rest.join(".");
  return leafKind(leaf) ? { field, name, leaf } : undefined;
}

const leafOk = (kind: PartLeaf, v: unknown): boolean =>
  typeof kind === "object" ? typeof v === "string" && kind.enum.includes(v)
    : kind === "string" ? typeof v === "string"
    : kind === "integer" ? Number.isInteger(v) && (v as number) > 0
    : kind === "string[]" ? Array.isArray(v) && v.every((x) => typeof x === "string")
    : isTree(v) && Object.values(v).every((x) => typeof x === "string");

/** Every setting a part holds, as paths inside the part, such as run.launch. */
export function partLeaves(node: unknown, at = ""): string[] {
  if (leafKind(at) || !isTree(node)) return at ? [at] : [];
  return Object.entries(node).flatMap(([k, v]) => partLeaves(v, at ? `${at}.${k}` : k));
}

/** What is wrong with a parts tree: bad names, a missing title or paths, keys the Part shape lacks, wrong types. */
export function partProblems(tree: Tree, field = "units"): string[] {
  const problems: string[] = [];
  for (const [name, part] of Object.entries(tree)) {
    if (name === "notes") { if (typeof part !== "string") problems.push(`${field}.notes is the topic's notes, a string, and never a unit's name`); continue; }
    if (!PART_NAME.test(name)) { problems.push(`${field}.${name}: a unit's name must match ${PART_NAME.source}`); continue; }
    if (!isTree(part)) { problems.push(`${field}.${name} must be a unit: a mapping with paths`); continue; }
    for (const need of ["paths"]) if (part[need] === undefined) problems.push(`${field}.${name}: ${need} is required`);
    const walk = (node: Tree, at: string) => {
      for (const [k, v] of Object.entries(node)) {
        const leaf = at ? `${at}.${k}` : k;
        const kind = leafKind(leaf);
        if (kind) { if (!leafOk(kind, v)) problems.push(`${field}.${name}.${leaf} must be ${kind === "map" ? "a map of strings" : typeName(kind)}, got ${JSON.stringify(v)}`); }
        else if (isTree(v) && leafPrefix(leaf)) walk(v, leaf);
        else problems.push(`${field}.${name}.${leaf} is not a setting of a unit. Run \`ob profile schema\` for a unit's settings`);
      }
    };
    walk(part, "");
  }
  return problems;
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}

export function suggest(path: string, fields = FIELDS): string | undefined {
  let best: [string, number] | undefined;
  for (const k of Object.keys(fields)) {
    const dist = distance(path, k);
    if (!best || dist < best[1]) best = [k, dist];
  }
  return best && best[1] <= Math.max(3, Math.floor(path.length / 4)) ? best[0] : undefined;
}

/** Validates one file's flattened values. `committed` forbids personal fields; the personal part holds nothing else. */
export function validate(flat: Record<string, unknown>, file: string, committed: boolean, fields = FIELDS): string[] {
  const problems: string[] = [];
  for (const [path, v] of Object.entries(flat)) {
    if (path === "schema_version") continue;
    if (!committed && (path === "meta.unconfirmed" || path === "meta.detected")) { problems.push(`${file}: ${path} belongs in profile.yaml`); continue; }
    if (path === "meta.unconfirmed") {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !(x in fields || partSetting(x, fields)))) problems.push(`${file}: meta.unconfirmed must list known field paths`);
      continue;
    }
    if (path === "meta.detected") {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) problems.push(`${file}: meta.detected must list detector names`);
      continue;
    }
    const def = fields[path];
    if (!def) {
      const near = suggest(path, fields);
      problems.push(`${file}: unknown field ${path}${near ? `. Did you mean ${near}?` : ". Run `ob profile schema` for the fields."}`);
      continue;
    }
    if (!checkType(def, v)) problems.push(`${file}: ${path} must be ${typeName(def.type)}, got ${JSON.stringify(v)}`);
    else if (def.type === "units") problems.push(...partProblems(v as Tree, path).map((p) => `${file}: ${p}`));
    if (committed && def.personal) problems.push(`${file}: ${path} is personal. Move it to profile.local.yaml, which is not committed`);
    if (!committed && !def.personal) problems.push(`${file}: ${path} is shared. Set it in profile.yaml, which every checkout reads`);
  }
  return problems;
}

export function migrate(tree: Tree, from: number, to: number, migrations: Record<number, Migration>, part: ProfilePart = "shared"): Tree {
  let out = tree;
  for (let v = from; v < to; v++) {
    const step = migrations[v];
    if (!step) throw new ProfileError(`no migration from schema v${v} to v${v + 1}`);
    out = step(out, part);
  }
  return { ...out, schema_version: to };
}

/** The notice of a file read at a newer version than it holds. */
const readAs = (path: string, from: number, to: number) => `${path} is at schema v${from}; ob reads it as v${to}, and ob profile migrate writes it`;

/**
 * `ob profile migrate`: writes the profile of `dir` migrated to the current version. It writes the
 * personal part only when it lives in `dir`: one in another checkout, such as the main checkout's
 * that every worktree reads, is left as it is, since that checkout's plugin may know only its
 * version. Returns a notice for each file written or left.
 */
export function migrateProfile(opts: LoadOptions = {}): string[] {
  const dir = opts.dir ?? profileDir();
  const current = opts.currentVersion ?? SCHEMA_VERSION;
  const migrations = opts.migrations ?? MIGRATIONS;
  const committedPath = join(dir, "profile.yaml");
  const localPath = localProfilePath(dir);
  const notices: string[] = [];
  loadProfile(opts); // refuses a newer or invalid profile before anything is written
  const committed = readYaml(committedPath);
  const version = committed?.schema_version ?? current;
  if (committed && (version as number) < current) {
    writeWhole(committedPath, stringify(migrate(committed, version as number, current, migrations)));
    notices.push(`migrated ${committedPath} from schema v${version} to v${current}`);
  }
  const local = readYaml(localPath) ?? {};
  const localVersion = local.schema_version ?? 1;
  if (Object.keys(local).some((k) => k !== "schema_version") && (localVersion as number) < current) {
    if (dirname(localPath) === dir) {
      writeWhole(localPath, stringify(migrate(local, localVersion as number, current, migrations, "personal")));
      notices.push(`migrated ${localPath} from schema v${localVersion} to v${current}`);
    } else notices.push(`left ${localPath} at schema v${localVersion}: it is the personal part of another checkout, whose plugin may know only that version; run ob profile migrate there`);
  }
  return notices;
}

export function loadProfile(opts: LoadOptions = {}): Profile {
  const dir = opts.dir ?? profileDir();
  const current = opts.currentVersion ?? SCHEMA_VERSION;
  const migrations = opts.migrations ?? MIGRATIONS;
  const fields = opts.fields ?? FIELDS;
  const committedPath = join(dir, "profile.yaml");
  const localPath = localProfilePath(dir);
  const notices: string[] = [];

  let committed = readYaml(committedPath);
  let local = readYaml(localPath) ?? {};
  const exists = committed !== undefined;
  committed ??= { schema_version: current };

  const version = committed.schema_version ?? current;
  if (!Number.isInteger(version)) throw new ProfileError(`${committedPath}: schema_version must be an integer`);
  if ((version as number) > current)
    throw new ProfileError(`${committedPath} was written for profile schema v${version}, and this ob knows v${current}. Upgrade the ouroboros plugin before using this profile.`);
  if ((version as number) < current) {
    committed = migrate(committed, version as number, current, migrations);
    notices.push(readAs(committedPath, version as number, current));
  }

  // The personal part migrates from its own version (none means v1), so a teammate's local file
  // still migrates after someone else commits the migrated profile.
  if (Object.keys(local).some((k) => k !== "schema_version")) {
    const localVersion = local.schema_version ?? 1;
    if (!Number.isInteger(localVersion)) throw new ProfileError(`${localPath}: schema_version must be an integer`);
    if ((localVersion as number) > current)
      throw new ProfileError(`${localPath} was written for profile schema v${localVersion}, and this ob knows v${current}. Upgrade the ouroboros plugin before using this profile.`);
    if ((localVersion as number) < current) {
      local = migrate(local, localVersion as number, current, migrations, "personal");
      notices.push(readAs(localPath, localVersion as number, current));
    }
  }

  const problems = [
    ...validate(flatten(committed, fields), "profile.yaml", true, fields),
    ...validate(flatten(local, fields), "profile.local.yaml", false, fields),
  ];
  if (problems.length) throw new ProfileError(`The project profile in ${dir} is invalid:`, problems);

  const { schema_version: _ownVersion, ...personal } = local;
  const merged = flatten(deepMerge(committed, personal), fields);
  const values: Record<string, unknown> = {};
  const defaulted = new Set<string>();
  for (const [path, def] of Object.entries(fields)) {
    if (path in merged) values[path] = merged[path];
    else if (def.default !== undefined) { values[path] = def.default; defaulted.add(path); }
  }
  const unconfirmed = new Set((merged["meta.unconfirmed"] as string[] | undefined) ?? []);
  const detected = new Set((merged["meta.detected"] as string[] | undefined) ?? []);
  return { dir, exists, values, defaulted, unconfirmed, detected, notices };
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}
