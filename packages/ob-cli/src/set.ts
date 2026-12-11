/**
 * The only writer of profile files. Values are parsed by their field's type, personal fields go to
 * the personal part (the main checkout's profile.local.yaml, design.md §9.1), comments are kept,
 * meta.unconfirmed tracks detected values a person has not confirmed, and every write is validated
 * and rolled back if the result does not load. A shared field goes to profile.yaml alone.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMap, isSeq, parseDocument, type Document } from "yaml";
import { FIELDS, leafKind, PART_NAME, SCHEMA_VERSION, typeName, type FieldDef } from "./schema.js";
import { ensureDir, getPath, loadProfile, localProfilePath, migrateProfile, partLeaves, partProblems, partSetting, ProfileError, profileDir, suggest, type LoadOptions, type Tree } from "./profile.js";

export function parseValue(def: FieldDef, raw: string): unknown {
  const t = def.type;
  const bad = () => new ProfileError(`expected ${typeName(t)}, got ${JSON.stringify(raw)}`);
  if (typeof t !== "string") { if (!t.enum.includes(raw)) throw bad(); return raw; }
  switch (t) {
    case "string": return raw;
    case "integer": { if (!/^-?\d+$/.test(raw)) throw bad(); return Number(raw); }
    case "boolean": { if (raw !== "true" && raw !== "false") throw bad(); return raw === "true"; }
    case "string[]": {
      if (raw.trim().startsWith("[")) { const v = JSON.parse(raw) as unknown; if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw bad(); return v; }
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    }
    case "map": {
      const v = JSON.parse(raw) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string")) throw bad();
      return v;
    }
    case "units": {
      const v = JSON.parse(raw) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad();
      return v;
    }
    case "counts": {
      const v = JSON.parse(raw) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v) || Object.values(v).some((x) => !Number.isInteger(x) || (x as number) < 0)) throw bad();
      return v;
    }
  }
}

function open(path: string, withVersion: boolean): Document {
  if (existsSync(path)) return parseDocument(readFileSync(path, "utf8"));
  return parseDocument(withVersion ? `schema_version: ${SCHEMA_VERSION}\n` : "{}\n");
}

function listAt(doc: Document, key: string): string[] {
  const node = doc.getIn(["meta", key]);
  return isSeq(node) ? node.items.map((i) => String((i as { value?: unknown }).value ?? i)) : [];
}

function setList(doc: Document, key: string, items: string[]): void {
  if (items.length) doc.setIn(["meta", key], [...new Set(items)]);
  else if (doc.hasIn(["meta", key])) doc.deleteIn(["meta", key]);
  const meta = doc.get("meta");
  if (isMap(meta) && meta.items.length === 0) doc.delete("meta");
}

export interface Entry {
  path: string;
  value: unknown;
  unconfirmed?: boolean;
  /** Where in the file to write, when not at the path itself: a part's node, or remove it. */
  doc?: { at: string[]; value?: unknown; remove?: boolean };
  /** The paths meta.unconfirmed tracks for this write, when not the path itself: a part's settings. */
  track?: string[];
  /** A prefix whose meta.unconfirmed entries this write clears first, such as a replaced part's. */
  clear?: string;
  /** What the write reports, when not the path and its value. */
  shown?: string;
}
export interface WriteOptions extends LoadOptions { detected?: string[] }

/** Writes entries in one validated step. Returns where each went. */
export function writeValues(entries: Entry[], opts: WriteOptions = {}): string[] {
  const fields = opts.fields ?? FIELDS;
  const dir = opts.dir ?? profileDir();
  for (const e of entries) {
    if (!fields[e.path]) {
      const near = suggest(e.path, fields);
      throw new ProfileError(`unknown field ${e.path}${near ? `. Did you mean ${near}?` : ""}`);
    }
  }
  // A write is the one time ob writes a migrated file, and never the personal part of another checkout.
  migrateProfile({ ...opts, dir });
  ensureDir(dir);
  const committedPath = join(dir, "profile.yaml");
  const localPath = localProfilePath(dir);
  const prior = new Map([committedPath, localPath].map((p) => [p, existsSync(p) ? readFileSync(p, "utf8") : undefined]));
  const committed = open(committedPath, true);
  const local = open(localPath, true);
  let unconfirmed = listAt(committed, "unconfirmed");
  const placed: string[] = [];
  let localTouched = false;
  for (const e of entries) {
    const toLocal = fields[e.path]!.personal === true;
    const target = toLocal ? local : committed;
    if (e.doc?.remove) {
      target.deleteIn(e.doc.at);
      const parent = target.getIn(e.doc.at.slice(0, -1));
      if (isMap(parent) && !parent.items.length) target.deleteIn(e.doc.at.slice(0, -1));
    } else target.setIn(e.doc?.at ?? e.path.split("."), e.doc ? e.doc.value : e.value);
    if (toLocal) localTouched = true;
    const tracked = e.track ?? [e.path];
    if (e.clear) unconfirmed = unconfirmed.filter((p) => !p.startsWith(e.clear!));
    unconfirmed = e.unconfirmed ? [...unconfirmed, ...tracked] : unconfirmed.filter((p) => !tracked.includes(p));
    placed.push(`${e.shown ?? `${e.path} = ${JSON.stringify(e.value)}`} in ${toLocal ? "profile.local.yaml" : "profile.yaml"}${e.unconfirmed ? " (unconfirmed)" : ""}`);
  }
  setList(committed, "unconfirmed", unconfirmed);
  if (opts.detected?.length) setList(committed, "detected", [...listAt(committed, "detected"), ...opts.detected]);
  writeFileSync(committedPath, committed.toString());
  if (existsSync(localPath) || localTouched) { ensureDir(dirname(localPath)); writeFileSync(localPath, local.toString()); }
  try {
    loadProfile({ ...opts, dir });
  } catch (err) {
    for (const [p, text] of prior) {
      if (text !== undefined) writeFileSync(p, text);
      else rmSync(p, { force: true });
    }
    throw err;
  }
  return placed;
}

export interface SetOptions extends LoadOptions { unconfirmed?: boolean }

/** The units field a path such as units.web or units.web.run.build is under, and the unit's name. */
function partTarget(path: string, fields: Readonly<Record<string, FieldDef>>): { field: string; name: string; leaf?: string } | undefined {
  const [field, name, ...rest] = path.split(".");
  if (!field || fields[field]?.type !== "units" || !name) return undefined;
  if (name === "notes") throw new ProfileError(`${field}.notes: a unit cannot be named notes`);
  if (!PART_NAME.test(name)) throw new ProfileError(`${field}.${name}: a unit's name must match ${PART_NAME.source} and not be notes`);
  if (!rest.length) return { field, name };
  const leaf = rest.join(".");
  if (!partSetting(path, fields)) throw new ProfileError(`${path}: ${leaf} is not a setting of a unit. A unit takes paths, run.<prerequisites|setup|build|config|launch>, run.ready.<url|check>, run.driver.<surface|command|sign_in|seed>, run.browser.as, run.browser.check.<call|expect>, deploy.check.<call|expect> and observe.<logs|traces|metrics|flags>.check.<call|expect>`);
  return { field, name, leaf };
}

/** The parts tree as the profile reads it, with the topic's notes kept, so a write replaces nothing else. */
function partsTree(field: string, values: Record<string, unknown>): Tree {
  const tree = structuredClone((values[field] ?? {}) as Tree);
  const notes = values[`${field}.notes`];
  return notes === undefined ? tree : { notes, ...tree };
}

/** `ob profile set parts.<name>[.<path>] <value>`: one value merged into a part, or a whole part as JSON. */
function setPart(path: string, raw: string, t: { field: string; name: string; leaf?: string }, opts: SetOptions): string {
  const current = loadProfile(opts);
  const tree = partsTree(t.field, current.values);
  const prefix = `${t.field}.${t.name}.`;
  const had = tree[t.name] as Tree | undefined;
  let part: Tree;
  let shown: unknown;
  if (!t.leaf) {
    let v: unknown;
    try { v = JSON.parse(raw); } catch { v = undefined; }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ProfileError(`${path} takes a whole unit as JSON, such as '{"paths": ["apps/api/**"]}'; set one of its settings with ${path}.<setting>`);
    part = v as Tree;
    shown = part;
  } else {
    const kind = leafKind(t.leaf)!;
    const now = getPath(had ?? {}, t.leaf);
    if (kind === "string[]" && raw.startsWith("+")) {
      const items = Array.isArray(now) ? now.map(String) : [];
      const item = raw.slice(1).trim();
      shown = items.includes(item) ? items : [...items, item];
    } else shown = parseValue({ type: kind, title: "", description: "" }, raw);
    part = structuredClone(had ?? {});
    let node = part;
    const keys = t.leaf.split(".");
    for (const k of keys.slice(0, -1)) { if (typeof node[k] !== "object" || node[k] === null) node[k] = {}; node = node[k] as Tree; }
    node[keys.at(-1)!] = shown;
  }
  if (!had && part.paths === undefined)
    throw new ProfileError(`${t.field}.${t.name} is a new unit and needs paths first: ob profile set ${t.field}.${t.name} '{"paths": ["<glob>"]}'`);
  const problems = partProblems({ [t.name]: part }, t.field);
  if (problems.length) throw new ProfileError(`${path} would make the unit invalid:`, problems);
  const track = t.leaf ? [path] : partLeaves(part).map((l) => prefix + l);
  if (opts.unconfirmed) {
    // A confirmed value changes only with the user's answer, never by an agent's unconfirmed reading.
    const confirmed = (t.leaf ? [path] : partLeaves(had).map((l) => prefix + l))
      .filter((p) => getPath(tree, p.slice(t.field.length + 1)) !== undefined && !current.unconfirmed.has(p));
    if (confirmed.length) throw new ProfileError(`${confirmed.join(", ")} ${confirmed.length > 1 ? "are" : "is"} confirmed; ask the user, then set it without --unconfirmed`);
  }
  tree[t.name] = part;
  return writeValues([{
    path: t.field, value: tree, unconfirmed: opts.unconfirmed === true,
    doc: { at: [t.field, t.name], value: part }, track, clear: t.leaf ? undefined : prefix,
    shown: `${path} = ${JSON.stringify(shown)}`,
  }], opts)[0]!;
}

/** `ob profile set parts.<name> --unset`: removes a part. */
export function unsetField(path: string, opts: SetOptions = {}): string {
  const fields = opts.fields ?? FIELDS;
  const t = partTarget(path, fields);
  if (!t || t.leaf) throw new ProfileError(`--unset removes a part, as ${path.split(".")[0]}.<name>; ${path} is not one`);
  const current = loadProfile(opts);
  const tree = partsTree(t.field, current.values);
  if (!(t.name in tree)) throw new ProfileError(`there is no part ${t.name}`);
  delete tree[t.name];
  const prefix = `${path}.`;
  return writeValues([{
    path: t.field, value: tree,
    doc: { at: [t.field, t.name], remove: true }, track: [...current.unconfirmed].filter((p) => p.startsWith(prefix)),
    shown: `${path} removed`,
  }], opts)[0]!;
}

export function setField(path: string, raw: string, opts: SetOptions = {}): string {
  const fields = opts.fields ?? FIELDS;
  const part = partTarget(path, fields);
  if (part) return setPart(path, raw, part, opts);
  const def = fields[path];
  if (!def) {
    const near = suggest(path, fields);
    throw new ProfileError(`unknown field ${path}${near ? `. Did you mean ${near}?` : ""}`);
  }
  if (opts.unconfirmed && def.neverGuess) throw new ProfileError(`${path} is never guessed; record it only with the user's own value, without --unconfirmed`);
  const unconfirmed = opts.unconfirmed === true;
  if (unconfirmed) {
    // A confirmed value changes only with the user's answer, never by an agent's unconfirmed reading.
    const current = loadProfile(opts);
    if (path in current.values && !current.defaulted.has(path) && !current.unconfirmed.has(path)) throw new ProfileError(`${path} is confirmed; ask the user, then set it without --unconfirmed`);
  }
  // "+item" appends to a list field, keeping its current items and adding the item once.
  if (def.type === "string[]" && raw.startsWith("+")) {
    const current = loadProfile(opts).values[path];
    const items = Array.isArray(current) ? current.map(String) : [];
    const item = raw.slice(1).trim();
    return writeValues([{ path, value: items.includes(item) ? items : [...items, item], unconfirmed }], opts)[0]!;
  }
  return writeValues([{ path, value: parseValue(def, raw), unconfirmed }], opts)[0]!;
}
