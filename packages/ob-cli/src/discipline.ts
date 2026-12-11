/**
 * Checks that keep skills, the schema and stored profiles in step (docs/ouroboros/implementation.md section 9.6). The plugin's
 * lint runs them over every SKILL.md; ob-cli's tests run them over the schema and its history.
 */
import { FIELDS, SCHEMA_VERSION, typeName, type FieldDef } from "./schema.js";
import { readers } from "./context.js";
import { pluginRoot } from "./mcpconfig.js";

const FILE_EXTENSIONS = new Set(["md", "json", "yaml", "yml", "ts", "mjs", "js", "sh", "tsv", "txt", "png", "gif", "mp4", "webp"]);

/**
 * Dotted profile paths named in prose that the schema does not define. A dotted name counts as a
 * profile path when it starts with a topic of the schema, or with `skills`, and does not end in a
 * file extension, so `design.md` is not read as a setting.
 */
export function unknownProsePaths(text: string, fields = FIELDS): string[] {
  const topics = new Set(Object.keys(fields).map((k) => k.split(".")[0]!));
  const found = text.match(/(?<![\w./-])[a-z][a-z0-9_]*(?:\.[a-z0-9_-]+)+(?![A-Za-z0-9_-])/g) ?? [];
  return [...new Set(found)]
    .filter((p) => topics.has(p.split(".")[0]!) && !FILE_EXTENSIONS.has(p.split(".").at(-1)!))
    .filter((p) => !(p in fields) && !Object.keys(fields).some((k) => k.startsWith(`${p}.`)))
    // A part's own settings, such as parts.web.run.launch, live inside the parts setting.
    .filter((p) => fields[p.split(".")[0]!]?.type !== "units");
}

/** Settings no skill or agent file in the plugin directory lists in its `profile-reads`. */
export function fieldsWithoutUsers(fields = FIELDS, root = pluginRoot()): string[] {
  return Object.entries(readers(fields, root)).filter(([, users]) => users.length === 0).map(([k]) => k);
}

export type Snapshot = Record<string, string>;

export function snapshot(fields: Readonly<Record<string, FieldDef>> = FIELDS): Snapshot {
  return Object.fromEntries(Object.entries(fields).map(([k, d]): [string, string] => [k, typeName(d.type)]).sort((x, y) => x[0].localeCompare(y[0])));
}

/** Fields a released snapshot has that the current schema dropped or retyped: breaking changes. */
export function breakingChanges(released: Snapshot, current: Snapshot = snapshot()): string[] {
  const out: string[] = [];
  for (const [k, t] of Object.entries(released)) {
    if (!(k in current)) out.push(`${k} was removed or renamed`);
    else if (current[k] !== t) out.push(`${k} changed type from ${t} to ${current[k]}`);
  }
  return out;
}

/** The schema as of the last release: its version and each field's type (schema-history/released.json). */
export interface Baseline {
  schema_version: number;
  fields: Snapshot;
}

/** Breaking changes since the baseline, which count only while the version has not been raised past it. */
export function unbumpedBreaks(baseline: Baseline, current: Snapshot = snapshot(), version = SCHEMA_VERSION): string[] {
  return version > baseline.schema_version ? [] : breakingChanges(baseline.fields, current);
}
