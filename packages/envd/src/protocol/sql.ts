/** psql invocations run inside an env's Postgres service (env_sql, plugin `sql`, data providers). Pure. */

/**
 * argv for `psql` reading the script from stdin, quiet, CSV output, stopping at the first error.
 * Without `user` it connects as the service's own superuser: `PGUSER`, else the official image's
 * `POSTGRES_USER`, else `postgres`. psql's default, the OS user, is `root` in most containers.
 */
export function psqlArgv(db: string, opts: { user?: string } = {}): string[] {
  const args = ["-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-d", db, "-f", "-"];
  if (opts.user) return ["psql", "-U", opts.user, ...args];
  return ["sh", "-c", 'exec psql -U "${PGUSER:-${POSTGRES_USER:-postgres}}" "$@"', "psql", ...args];
}

/**
 * Wraps a query in a read-only transaction unless writes are allowed. The trailing ROLLBACK also undoes
 * anything a read-only transaction could still touch (temporary tables).
 */
export function sqlScript(query: string, write: boolean): string {
  const q = query.trim().replace(/;+\s*$/, "");
  return write ? `${q};\n` : `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nBEGIN TRANSACTION READ ONLY;\n${q};\nROLLBACK;\n`;
}

/** Statements that would end or loosen the read-only transaction a read query runs in. */
const TRANSACTION_CONTROL = /^\s*(commit|rollback|end|abort|begin|start\s+transaction|savepoint|release|prepare\s+transaction|reset|discard|set\s+(session\s+characteristics|transaction|default_transaction_read_only|session\s+default_transaction_read_only))\b/i;

/** Why a query can't run read-only, or null. Splits naively on `;`, so it can only refuse too much, never too little. */
export function readOnlyViolation(query: string): string | null {
  const bad = query.split(";").map((s) => s.trim()).find((s) => TRANSACTION_CONTROL.test(s));
  return bad === undefined ? null : `"${bad.split(/\s+/).slice(0, 3).join(" ")}" would end the read-only transaction; pass write: true to run it`;
}

/** RFC 4180 CSV → rows. psql --csv prints a header row first. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Quotes an SQL identifier. */
export function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quotes an SQL string literal. */
export function literal(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}
