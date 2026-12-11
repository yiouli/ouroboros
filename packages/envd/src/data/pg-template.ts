/**
 * The `pg-template` data provider (design §10): clones a golden Postgres database per env with
 * `CREATE DATABASE … TEMPLATE`, so provisioning and reset take seconds. The golden database comes
 * from masked data the operator prepares; the spec can only name it.
 *
 * Phase 1 runs the server as a service of the env's own stack (`data.<name>.server`).
 */
import { jobError } from "../protocol/jobs.js";
import { ident, literal, parseCsv, psqlArgv } from "../protocol/sql.js";
import type { DataSpec } from "@pixie/env-spec";
import type { DataContext, DataProvider, DataState } from "./types.js";

/** `db` may use ${ENV_ID}; database names can't contain `-`, so it becomes `_`. */
export function dbName(spec: DataSpec, slug: string): string {
  return (spec.db ?? "app_${ENV_ID}").replace(/\$\{ENV_ID\}/g, slug).replace(/-/g, "_");
}

/** Serializes clones per template: CREATE DATABASE … TEMPLATE fails while anything is connected to it. */
const locks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  locks.set(key, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

export class PgTemplateProvider implements DataProvider {
  readonly kind = "pg-template" as const;

  /** Fails with the fix for a person when the golden database doesn't exist. */
  async prepare(ctx: DataContext): Promise<void> {
    const t = this.template(ctx);
    const rows = await this.sql(ctx, "postgres", `SELECT 1 FROM pg_database WHERE datname = ${literal(t)}`);
    if (rows.length < 2) {
      throw jobError("policy", `golden database ${t} does not exist on ${ctx.spec.server}`, {
        retryable: false, needsHuman: `create database ${t} from masked data on the ${ctx.spec.server} service, then retry`,
      });
    }
  }

  async provision(ctx: DataContext): Promise<DataState> {
    await this.prepare(ctx);
    const db = this.db(ctx);
    const exists = (await this.sql(ctx, "postgres", `SELECT 1 FROM pg_database WHERE datname = ${literal(db)}`)).length > 1;
    if (!exists) await this.clone(ctx, db);
    return this.state(ctx, db);
  }

  async reset(ctx: DataContext): Promise<DataState> {
    const db = this.db(ctx);
    await this.sql(ctx, "postgres", `DROP DATABASE IF EXISTS ${ident(db)} WITH (FORCE)`);
    await this.clone(ctx, db);
    return this.state(ctx, db);
  }

  async release(ctx: DataContext): Promise<void> {
    await this.sql(ctx, "postgres", `DROP DATABASE IF EXISTS ${ident(this.db(ctx))} WITH (FORCE)`);
  }

  private async clone(ctx: DataContext, db: string): Promise<void> {
    const t = this.template(ctx);
    await withLock(`${ctx.handle.id}:${t}`, async () => {
      await this.sql(ctx, "postgres", `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${literal(t)} AND pid <> pg_backend_pid()`);
      await this.sql(ctx, "postgres", `CREATE DATABASE ${ident(db)} TEMPLATE ${ident(t)}`);
    });
  }

  /**
   * The URL carries the server's own credentials, as the Postgres image reads them from its environment
   * (PGUSER or POSTGRES_USER, PGPASSWORD or POSTGRES_PASSWORD), so the env's services can connect.
   */
  plannedOutputs(spec: DataSpec, env: { id: string; slug: string; serverEnv?: Record<string, string> }): Record<string, string> {
    const db = dbName(spec, env.slug);
    const e = env.serverEnv ?? {};
    const user = e.PGUSER ?? e.POSTGRES_USER ?? "postgres";
    const password = e.PGPASSWORD ?? e.POSTGRES_PASSWORD;
    const auth = encodeURIComponent(user) + (password ? `:${encodeURIComponent(password)}` : "");
    return { url: `postgres://${auth}@${spec.server}:5432/${db}`, db };
  }

  private state(ctx: DataContext, db: string): DataState {
    // The URL the env was compiled with, so a reset reports the one its services use.
    const url = ctx.compiled.vars?.[`ENV_DATA_${ctx.spec.name}_url`];
    return {
      provider: "pg-template", templateVersion: ctx.spec.templateVersion ?? "", seededAt: ctx.step.now(),
      outputs: { ...this.plannedOutputs(ctx.spec, { id: ctx.envId, slug: String(ctx.handle.slug ?? ctx.envId) }), ...(url ? { url } : {}), db },
    };
  }

  private template(ctx: DataContext): string {
    const v = ctx.spec.templateVersion;
    return v ? `${ctx.spec.template}_${v}` : ctx.spec.template!;
  }

  private db(ctx: DataContext): string {
    return dbName(ctx.spec, String(ctx.handle.slug ?? ctx.envId));
  }

  private async sql(ctx: DataContext, db: string, query: string): Promise<string[][]> {
    const r = await ctx.runtime.exec(ctx.handle, ctx.compiled, { service: ctx.spec.server!, argv: psqlArgv(db), stdin: `${query};\n` });
    if (r.code !== 0) throw jobError("internal", `psql on ${ctx.spec.server} failed: ${r.stderr.trim().slice(-1000)}`);
    return parseCsv(r.stdout);
  }
}
