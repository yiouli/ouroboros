/**
 * Database diff of the declared tables (design §11.2). One query per table returns each row as JSON
 * keyed by its primary key, without ignored columns; before and after are diffed here. Limited to
 * declared tables and `max_rows`, so it stays cheap and deterministic.
 */
import type { DbDiffConfig, VerifyTarget } from "./types.js";

export type Snapshot = Record<string, { rows: Record<string, Record<string, unknown>>; truncated: boolean }>;

export interface TableDiff {
  added: { key: string; row: Record<string, unknown> }[];
  removed: { key: string; row: Record<string, unknown> }[];
  changed: { key: string; columns: Record<string, { before: unknown; after: unknown }> }[];
  truncated: boolean;
}

export type DbDiff = Record<string, TableDiff>;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The per-table query: {"<pk>": {col: value, …}, …} as one JSON value, newest rows first past the limit. */
export function snapshotQuery(table: string, ignore: string[], maxRows: number): string {
  const pk = `(SELECT string_agg(a.attname, ',' ORDER BY array_position(i.indkey, a.attnum)) FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = ${lit(table)}::regclass AND i.indisprimary)`;
  const drop = ignore.length ? ` - ARRAY[${ignore.map(lit).join(",")}]::text[]` : "";
  return `WITH pk AS (SELECT string_to_array(${pk}, ',') AS cols),
r AS (SELECT to_jsonb(t) AS j FROM ${ident(table)} t LIMIT ${maxRows + 1}),
k AS (SELECT (SELECT string_agg(r.j ->> c, ',') FROM unnest((SELECT cols FROM pk)) c) AS key, r.j${drop} AS row FROM r)
SELECT json_build_object('pk', (SELECT cols FROM pk), 'count', (SELECT count(*) FROM r), 'rows', coalesce((SELECT json_object_agg(key, row) FROM (SELECT * FROM k LIMIT ${maxRows}) x), '{}'::json))::text`;
}

export async function snapshot(t: VerifyTarget, cfg: DbDiffConfig): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const table of cfg.tables) {
    const rows = await t.sql(cfg.service, cfg.database, snapshotQuery(table, cfg.ignoreColumns, cfg.maxRows));
    const raw = rows.find((r) => r.length && r[0]!.startsWith("{"))?.[0];
    if (!raw) throw new Error(`db_diff: no snapshot for ${table}`);
    const v = JSON.parse(raw) as { pk: string[] | null; count: number; rows: Record<string, Record<string, unknown>> };
    if (!v.pk) throw new Error(`db_diff: table ${table} has no primary key`);
    out[table] = { rows: v.rows, truncated: v.count > cfg.maxRows };
  }
  return out;
}

export function diff(before: Snapshot, after: Snapshot): DbDiff {
  const out: DbDiff = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[table]?.rows ?? {};
    const a = after[table]?.rows ?? {};
    const d: TableDiff = { added: [], removed: [], changed: [], truncated: !!(before[table]?.truncated || after[table]?.truncated) };
    for (const key of Object.keys(a).sort()) {
      if (!(key in b)) d.added.push({ key, row: a[key]! });
      else {
        const cols: TableDiff["changed"][number]["columns"] = {};
        for (const c of new Set([...Object.keys(b[key]!), ...Object.keys(a[key]!)])) {
          if (JSON.stringify(b[key]![c]) !== JSON.stringify(a[key]![c])) cols[c] = { before: b[key]![c], after: a[key]![c] };
        }
        if (Object.keys(cols).length) d.changed.push({ key, columns: cols });
      }
    }
    for (const key of Object.keys(b).sort()) if (!(key in a)) d.removed.push({ key, row: b[key]! });
    out[table] = d;
  }
  return out;
}

export function summarize(d: DbDiff): string {
  return Object.entries(d).map(([t, x]) => `${t}: +${x.added.length} -${x.removed.length} ~${x.changed.length}${x.truncated ? " (truncated)" : ""}`).join(", ");
}
