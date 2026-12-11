import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Job, JobError, JobEvent, JobKind, JobPayloads, JobSpec } from "../protocol/jobs.js";
import type { BuilderHandle, BuildOutcome, BuildState, Reason } from "../protocol/images.js";
import type { ControlEvent, ControlEventData, LockTurn } from "../protocol/control.js";
import type { TokenScope } from "../protocol/tokens.js";
import type { ObservedPatch, Phase } from "../protocol/types.js";
import type {
  AuditRow, BuilderRow, BuildRow, Desired, EnvRow, JobRow, JobState, LastVerifyRun, NewBuildRow, Store, Synced, TokenRow, UsageRow, VerifyRunRow,
} from "./store.js";

/** The first release's schema; MIGRATIONS take it to the current one. */
export const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, repo TEXT, spec_path TEXT, config_digest TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS envs (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, project_id TEXT NOT NULL, name TEXT, worktree TEXT, branch TEXT,
  owner TEXT NOT NULL, principal TEXT NOT NULL, runtime TEXT NOT NULL, phase TEXT NOT NULL,
  generation INTEGER NOT NULL, served_generation INTEGER NOT NULL DEFAULT 0,
  desired_json TEXT NOT NULL, observed_json TEXT NOT NULL DEFAULT '{}', handle_json TEXT,
  failed_step TEXT, last_error_json TEXT, keep INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
  idle_deadline INTEGER, hard_deadline INTEGER,
  env_key TEXT NOT NULL,
  UNIQUE(project_id, env_key)
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, env_id TEXT NOT NULL, kind TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL,
  payload_json TEXT NOT NULL, result_json TEXT, error_json TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, not_before INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
);
-- One mutating job per env. verify holds a shared lock instead; extend and reap_scan never conflict.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_mutating ON jobs(env_id)
  WHERE state IN ('queued','running') AND kind NOT IN ('verify','extend','reap_scan');
CREATE INDEX IF NOT EXISTS jobs_claim ON jobs(state, not_before, created_at);
CREATE TABLE IF NOT EXISTS job_events (
  job_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL, data_json TEXT,
  PRIMARY KEY(job_id, seq)
);
CREATE TABLE IF NOT EXISTS boots (
  env_id TEXT NOT NULL, boot_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, started_at INTEGER NOT NULL,
  finished_at INTEGER, exit_code INTEGER
);
CREATE TABLE IF NOT EXISTS images (
  env_id TEXT NOT NULL, service TEXT NOT NULL, digest TEXT, image_ref TEXT NOT NULL, image_id TEXT, built_at INTEGER NOT NULL,
  PRIMARY KEY(env_id, service)
);
CREATE TABLE IF NOT EXISTS routes (env_id TEXT NOT NULL, name TEXT NOT NULL, hostname TEXT UNIQUE NOT NULL, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY, env_id TEXT, provider TEXT NOT NULL, kind TEXT NOT NULL, external_id TEXT NOT NULL, region TEXT,
  tags_json TEXT, created_at INTEGER NOT NULL, deleted_at INTEGER, UNIQUE(provider, kind, external_id)
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, principal TEXT NOT NULL, scope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS verify_runs (
  id TEXT PRIMARY KEY, env_id TEXT NOT NULL, scenario TEXT NOT NULL, verdict TEXT, attempts INTEGER, flaky INTEGER,
  gate INTEGER, bundle_path TEXT, fingerprint_json TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, status_ref TEXT
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, env_id TEXT NOT NULL, project TEXT NOT NULL, runtime TEXT NOT NULL, phase TEXT NOT NULL,
  unit_json TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, env_id TEXT, detail_json TEXT
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
`;

/** Schema changes after the first release. Index i upgrades user_version i to i+1. */
const MIGRATIONS: string[][] = [
  // 1: one live extend job per env. Activity could stack them, each re-arming the same timer over its own SSH call.
  [
    // Keep each env's running extend if it has one, else its oldest queued one.
    `UPDATE jobs SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, finished_at = created_at
       WHERE kind = 'extend' AND state IN ('queued','running') AND rowid NOT IN (
         SELECT (SELECT rowid FROM jobs j2 WHERE j2.env_id = j1.env_id AND j2.kind = 'extend' AND j2.state IN ('queued','running')
                 ORDER BY j2.state = 'running' DESC, j2.rowid LIMIT 1)
         FROM jobs j1 WHERE j1.kind = 'extend' AND j1.state IN ('queued','running') GROUP BY j1.env_id)`,
    "CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_extend ON jobs(env_id) WHERE state IN ('queued','running') AND kind = 'extend'",
  ],
  // 2: the image API (design §8.6). Jobs name a subject and env_id may be null, for image_build, whose
  // subject is a build; every existing job keeps its environment as its subject.
  [
    `CREATE TABLE jobs_v2 (
      id TEXT PRIMARY KEY, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, env_id TEXT, kind TEXT NOT NULL,
      generation INTEGER NOT NULL, state TEXT NOT NULL, payload_json TEXT NOT NULL, result_json TEXT, error_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, not_before INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL,
      created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
    )`,
    `INSERT INTO jobs_v2 (rowid, id, subject_kind, subject_id, env_id, kind, generation, state, payload_json, result_json, error_json,
      attempts, max_attempts, lease_owner, lease_expires_at, not_before, cancel_requested, idempotency_key, created_at, started_at, finished_at)
      SELECT rowid, id, 'env', env_id, env_id, kind, generation, state, payload_json, result_json, error_json,
      attempts, max_attempts, lease_owner, lease_expires_at, not_before, cancel_requested, idempotency_key, created_at, started_at, finished_at FROM jobs`,
    "DROP TABLE jobs",
    "ALTER TABLE jobs_v2 RENAME TO jobs",
    "CREATE UNIQUE INDEX jobs_one_mutating ON jobs(env_id) WHERE state IN ('queued','running') AND kind NOT IN ('verify','extend','reap_scan')",
    "CREATE UNIQUE INDEX jobs_one_extend ON jobs(env_id) WHERE state IN ('queued','running') AND kind = 'extend'",
    // At most one live image_build job per build.
    "CREATE UNIQUE INDEX jobs_one_image_build ON jobs(subject_id) WHERE state IN ('queued','running') AND kind = 'image_build'",
    "CREATE INDEX jobs_claim ON jobs(state, not_before, created_at)",
    `CREATE TABLE image_builds (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, request_hash TEXT NOT NULL, project TEXT NOT NULL, principal TEXT NOT NULL,
      state TEXT NOT NULL, outcome TEXT, reason TEXT, detail TEXT, unit TEXT, builder_region TEXT NOT NULL,
      repo TEXT, tag TEXT, manifest_digest TEXT, config_digest TEXT, files_json TEXT, services_json TEXT,
      attempt INTEGER NOT NULL DEFAULT 0, waiters_json TEXT NOT NULL DEFAULT '[]', deadline_s INTEGER NOT NULL, memory_gb REAL,
      request_json TEXT, queued_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
    )`,
    // At most one live build per key, so joining by key is safe under concurrency.
    "CREATE UNIQUE INDEX image_builds_one_live ON image_builds(key) WHERE state IN ('queued','running')",
    "CREATE INDEX image_builds_tag ON image_builds(project, repo, tag, state)",
  ],
  // 3: the builder VM of each region (design §8.6). A new table, so envd from before it opens the store as it was.
  [
    `CREATE TABLE builders (
      machine_id TEXT NOT NULL, region TEXT NOT NULL, instance_id TEXT NOT NULL, volume_id TEXT NOT NULL, az TEXT NOT NULL,
      handle_json TEXT NOT NULL, last_contact INTEGER, PRIMARY KEY (machine_id, region)
    )`,
  ],
  // 4: env_up's hold (design §8.6). Nullable, so every existing env keeps the default.
  ["ALTER TABLE envs ADD COLUMN hold_ms INTEGER"],
  // The control plane keeps only a compile's summary (design §5.3): a record from before keeps its summary,
  // and loses the compiled spec, the secret refs and the compiled files' path, as do its jobs' payloads.
  [
    `UPDATE envs SET observed_json = json_set(observed_json, '$.summary', json_object(
      'specDigest', json_extract(desired_json, '$.compiled.specDigest'),
      'routes', json((SELECT json_group_array(CASE WHEN json_extract(r.value, '$.hostname') IS NULL
          THEN json_object('name', json_extract(r.value, '$.name'), 'kind', json_extract(r.value, '$.kind'))
          ELSE json_object('name', json_extract(r.value, '$.name'), 'hostname', json_extract(r.value, '$.hostname'), 'kind', json_extract(r.value, '$.kind')) END)
        FROM json_each(desired_json, '$.compiled.routes') r)),
      'urls', json(coalesce(json_extract(desired_json, '$.compiled.urls'), '{}')),
      'lifecycle', json(json_extract(desired_json, '$.compiled.lifecycle')),
      'services', json(coalesce(json_extract(desired_json, '$.compiled.services'), '[]')),
      'builds', json((SELECT json_group_array(json_extract(b.value, '$.service')) FROM json_each(desired_json, '$.compiled.builds') b)),
      'checks', json((SELECT json_group_array(c.key) FROM json_each(desired_json, '$.compiled.verify.scenarios') c)),
      'shipIgnored', json(coalesce(json_extract(desired_json, '$.compiled.sync.shipIgnored'), '[]'))))
     WHERE json_type(desired_json, '$.compiled') = 'object'`,
    `UPDATE envs SET desired_json = json_remove(json_set(desired_json, '$.specDigest', json_extract(desired_json, '$.compiled.specDigest')),
      '$.compiled', '$.secrets', '$.compiledDir')`,
    `UPDATE jobs SET payload_json = json_remove(payload_json, '$.compiled', '$.secrets', '$.compiledDir', '$.source.worktree', '$.specSha256', '$.approvedSha256')`,
  ],
  // Worktree paths move out of the control plane's records into the local API's index (design §4.4).
  [
    "CREATE TABLE IF NOT EXISTS worktrees (env_key TEXT PRIMARY KEY, worktree TEXT NOT NULL, name TEXT, updated_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS worktrees_by_path ON worktrees(worktree, name)",
    "INSERT OR REPLACE INTO worktrees (env_key, worktree, name, updated_at) SELECT env_key, worktree, name, updated_at FROM envs WHERE worktree IS NOT NULL",
    "UPDATE envs SET worktree = NULL",
    "UPDATE projects SET repo = NULL, spec_path = NULL",
  ],
  // I12 events (design §5.12): each row's id is the cursor events(since) replays after.
  [
    "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, env_id TEXT, type TEXT NOT NULL, data_json TEXT NOT NULL, at INTEGER NOT NULL)",
  ],
  // A verify run's id and verdicts only (design §5.11, §8.6). Expand: the new table is filled from verify_runs, whose
  // manifest-derived columns (bundle_path, fingerprint_json) stay for code of the previous release until a later
  // migration drops them; verify jobs' results keep only the run id, the verdicts and the statuses.
  [
    `CREATE TABLE IF NOT EXISTS verify_verdicts (run_id TEXT PRIMARY KEY, env_id TEXT NOT NULL, generation INTEGER NOT NULL, tree_id TEXT,
      verdicts_json TEXT NOT NULL, started_at INTEGER, finished_at INTEGER)`,
    `INSERT OR IGNORE INTO verify_verdicts (run_id, env_id, generation, tree_id, verdicts_json, started_at, finished_at)
      SELECT substr(id, 1, instr(id, ':') - 1), env_id, 0, json_extract(max(fingerprint_json), '$.treeId'),
        json_group_object(scenario, json_object('verdict', verdict, 'gate', CASE gate WHEN 1 THEN json('true') WHEN -1 THEN 'unapproved' ELSE json('false') END)),
        min(started_at), max(finished_at)
      FROM verify_runs GROUP BY substr(id, 1, instr(id, ':') - 1), env_id`,
    `UPDATE jobs SET result_json = json_object('runId', json_extract(result_json, '$.manifest.runId'),
      'verdicts', json(coalesce((SELECT v.verdicts_json FROM verify_verdicts v WHERE v.run_id = json_extract(jobs.result_json, '$.manifest.runId')), '{}')),
      'statuses', json(coalesce(json_extract(result_json, '$.statuses'), '[]')))
      WHERE kind = 'verify' AND json_type(result_json, '$.manifest') = 'object'`,
  ],
  // Public routes (design §9.5): each env's token and provider. Nullable and added only, so envd from before
  // reads the table as it was.
  ["ALTER TABLE envs ADD COLUMN public_token TEXT", "ALTER TABLE envs ADD COLUMN public_provider TEXT"],
  // pixie-env lock: each row is one run's ask for a project's lock, and the holder's row has granted_at.
  [
    `CREATE TABLE IF NOT EXISTS locks (project TEXT NOT NULL, name TEXT NOT NULL, holder TEXT NOT NULL, machine TEXT NOT NULL,
      asked_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, granted_at INTEGER, PRIMARY KEY (project, name, holder))`,
  ],
];
export const SCHEMA_VERSION = MIGRATIONS.length;

const MUTATING_EXCLUDED = "('verify','extend','reap_scan')";

/** The self-hosted store: SQLite through node:sqlite, every call synchronous and in process (design §8.6). */
export class SqliteStore implements Synced<Store> {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(BASE_SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        for (const sql of MIGRATIONS[v]!) this.db.exec(sql);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  close(): void {
    this.db.close();
  }

  /** Runs an asynchronous `fn` in one transaction; synchronous calls it makes join it. One at a time: see sqliteStore. */
  async txAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const out = await fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.depth--;
    }
  }

  /** Runs `fn` in one transaction. Nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.depth--;
    }
  }
  private depth = 0;

  // ---- projects ------------------------------------------------------------

  upsertProject(name: string, p: { repo?: string; specPath?: string; configDigest?: string }, now: number): string {
    const row = this.db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as { id: string } | undefined;
    if (row) {
      this.db.prepare("UPDATE projects SET repo = ?, spec_path = ?, config_digest = ? WHERE id = ?")
        .run(p.repo ?? null, p.specPath ?? null, p.configDigest ?? null, row.id);
      return row.id;
    }
    const id = `prj_${randomUUID().slice(0, 8)}`;
    this.db.prepare("INSERT INTO projects (id, name, repo, spec_path, config_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, name, p.repo ?? null, p.specPath ?? null, p.configDigest ?? null, now);
    return id;
  }

  // ---- envs ----------------------------------------------------------------

  insertEnv(e: {
    id: string; slug: string; envKey: string; projectId: string; name: string | null; worktree: string | null; branch: string | null;
    owner: string; principal: string; runtime: string; desired: Desired; now: number; idleDeadline: number | null; hardDeadline: number | null;
    holdMs?: number | null;
  }): void {
    this.db.prepare(`INSERT INTO envs (id, slug, env_key, project_id, name, worktree, branch, owner, principal, runtime, phase, generation,
      served_generation, desired_json, observed_json, created_at, updated_at, last_activity_at, idle_deadline, hard_deadline, hold_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', 1, 0, ?, '{}', ?, ?, ?, ?, ?, ?)`)
      .run(e.id, e.slug, e.envKey, e.projectId, e.name, e.worktree, e.branch, e.owner, e.principal, e.runtime,
        JSON.stringify(e.desired), e.now, e.now, e.now, e.idleDeadline, e.hardDeadline, e.holdMs ?? null);
  }

  private envSelect = `SELECT e.*, p.name AS project FROM envs e JOIN projects p ON p.id = e.project_id`;

  getEnv(idOrSlug: string): EnvRow | undefined {
    const r = this.db.prepare(`${this.envSelect} WHERE e.id = ? OR e.slug = ?`).get(idOrSlug, idOrSlug);
    return r ? toEnv(r) : undefined;
  }

  findEnvByKey(projectId: string, envKey: string): EnvRow | undefined {
    const r = this.db.prepare(`${this.envSelect} WHERE e.project_id = ? AND e.env_key = ?`).get(projectId, envKey);
    return r ? toEnv(r) : undefined;
  }

  listEnvs(opts: { includeDestroyed?: boolean } = {}): EnvRow[] {
    const where = opts.includeDestroyed ? "" : "WHERE e.phase <> 'destroyed'";
    return (this.db.prepare(`${this.envSelect} ${where} ORDER BY e.created_at`).all() as Record<string, unknown>[]).map(toEnv);
  }

  updateEnv(id: string, patch: Partial<Omit<EnvRow, "id" | "project">>, now: number): void {
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    const set = (col: string, v: string | number | null) => {
      cols.push(`${col} = ?`);
      vals.push(v);
    };
    for (const [k, v] of Object.entries(patch)) {
      if (k === "desired") set("desired_json", JSON.stringify(v));
      else if (k === "observed") set("observed_json", JSON.stringify(v));
      else if (k === "handle") set("handle_json", v === null ? null : JSON.stringify(v));
      else if (k === "last_error") set("last_error_json", v === null ? null : JSON.stringify(v));
      else if (k === "keep") set("keep", v ? 1 : 0);
      else set(k, v as string | number | null);
    }
    set("updated_at", now);
    vals.push(id);
    this.db.prepare(`UPDATE envs SET ${cols.join(", ")} WHERE id = ?`).run(...vals);
  }

  /**
   * Envs other than `except` that hold a host, or are getting one: past provisioning or waking, or
   * with that step running. An env whose provision or wake is still queued holds nothing yet.
   */
  countHoldingEnvs(except: string, runtimes?: string[]): number {
    const base = `SELECT count(*) AS n FROM envs e WHERE e.id != ? AND e.phase NOT IN ('sleeping','destroyed','failed','requested')
      AND (e.phase NOT IN ('provisioning','waking') OR EXISTS (SELECT 1 FROM jobs j WHERE j.env_id = e.id AND j.state = 'running'))`;
    if (!runtimes) return (this.db.prepare(base).get(except) as { n: number }).n;
    return (this.db.prepare(`${base} AND e.runtime IN (${runtimes.map(() => "?").join(",")})`).get(except, ...runtimes) as { n: number }).n;
  }

  // ---- jobs ----------------------------------------------------------------

  /** Inserts a job. Returns null when another mutating job is already queued or running for the env. */
  enqueue<K extends JobKind>(spec: JobSpec<K>, opts: { maxAttempts: number; notBefore?: number; now: number }): string | null {
    const id = `job_${randomUUID()}`;
    try {
      this.db.prepare(`INSERT INTO jobs (id, subject_kind, subject_id, env_id, kind, generation, state, payload_json, max_attempts, not_before,
        idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
        .run(id, spec.subject.kind, spec.subject.id, spec.envId, spec.kind, spec.generation, JSON.stringify(spec.payload), opts.maxAttempts,
          opts.notBefore ?? null, spec.idempotencyKey, opts.now);
    } catch (err) {
      if (/UNIQUE constraint failed/.test(String(err))) return null;
      throw err;
    }
    return id;
  }

  getJob(id: string): JobRow | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return r ? toJob(r) : undefined;
  }

  /** The queued or running mutating job for an env, if any. */
  activeJob(envId: string): JobRow | undefined {
    const r = this.db.prepare(`SELECT * FROM jobs WHERE env_id = ? AND state IN ('queued','running') AND kind NOT IN ${MUTATING_EXCLUDED}`).get(envId);
    return r ? toJob(r) : undefined;
  }

  jobsFor(envId: string, states: JobState[]): JobRow[] {
    const q = `SELECT * FROM jobs WHERE env_id = ? AND state IN (${states.map(() => "?").join(",")}) ORDER BY created_at`;
    return (this.db.prepare(q).all(envId, ...states) as Record<string, unknown>[]).map(toJob);
  }

  /** The most recently finished job for an env. */
  lastFinishedJob(envId: string): JobRow | undefined {
    const r = this.db.prepare(`SELECT * FROM jobs WHERE env_id = ? AND state IN ('succeeded','failed','cancelled')
      AND kind NOT IN ${MUTATING_EXCLUDED} ORDER BY finished_at DESC, rowid DESC LIMIT 1`).get(envId);
    return r ? toJob(r) : undefined;
  }

  /** Running jobs that hold an executor's job slot: every kind but image builds. */
  runningSlotJobs(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM jobs WHERE state = 'running' AND kind != 'image_build'").get() as { n: number }).n;
  }

  runningCount(kind: JobKind): number {
    return (this.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind = ? AND state = 'running'").get(kind) as { n: number }).n;
  }

  /**
   * Claims the oldest runnable job for one of `runtimes`, setting its lease. A job `admit` holds back
   * stays queued with not_before moved to `heldUntil`, and the next one is tried.
   */
  claim(agentId: string, runtimes: string[], now: number, leaseMs: number,
    admit?: (job: JobRow & { runtime: string | undefined }) => boolean, heldUntil = now): Job | null {
    return this.tx(() => {
      const rows = this.db.prepare(`SELECT * FROM jobs WHERE state = 'queued' AND (not_before IS NULL OR not_before <= ?)
        ORDER BY created_at, rowid LIMIT 50`).all(now) as Record<string, unknown>[];
      for (const r of rows.map(toJob)) {
        const runtime = (r.payload as { runtime?: string }).runtime;
        if (runtime && !runtimes.includes(runtime)) continue;
        if (admit && !admit({ ...r, runtime })) {
          this.db.prepare("UPDATE jobs SET not_before = ? WHERE id = ?").run(heldUntil, r.id);
          continue;
        }
        this.db.prepare(`UPDATE jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
          started_at = coalesce(started_at, ?) WHERE id = ?`).run(agentId, now + leaseMs, now, r.id);
        return {
          id: r.id, kind: r.kind, subject: { kind: r.subject_kind, id: r.subject_id }, envId: r.env_id, generation: r.generation, payload: r.payload as JobPayloads[JobKind],
          idempotencyKey: r.idempotency_key, attempt: r.attempts + 1, leaseExpiresAt: now + leaseMs,
        };
      }
      return null;
    });
  }

  claimable(now: number, limit: number): JobRow[] {
    return (this.db.prepare(`SELECT * FROM jobs WHERE state = 'queued' AND (not_before IS NULL OR not_before <= ?)
      ORDER BY created_at, rowid LIMIT ?`).all(now, limit) as Record<string, unknown>[]).map(toJob);
  }

  holdJob(jobId: string, until: number): void {
    this.db.prepare("UPDATE jobs SET not_before = ? WHERE id = ?").run(until, jobId);
  }

  leaseJob(jobId: string, agentId: string, now: number, leaseMs: number): Job | null {
    const r = this.db.prepare(`UPDATE jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
      started_at = coalesce(started_at, ?) WHERE id = ? AND state = 'queued'`).run(agentId, now + leaseMs, now, jobId);
    if (Number(r.changes) === 0) return null;
    const j = this.getJob(jobId)!;
    return {
      id: j.id, kind: j.kind, subject: { kind: j.subject_kind, id: j.subject_id }, envId: j.env_id, generation: j.generation,
      payload: j.payload as JobPayloads[JobKind], idempotencyKey: j.idempotency_key, attempt: j.attempts, leaseExpiresAt: now + leaseMs,
    };
  }

  extendLease(jobId: string, agentId: string, until: number): boolean {
    const r = this.db.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND state = 'running' AND lease_owner = ?").run(until, jobId, agentId);
    return Number(r.changes) > 0;
  }

  finishJob(jobId: string, state: "succeeded" | "failed" | "cancelled", now: number, result?: unknown, error?: JobError): void {
    this.db.prepare(`UPDATE jobs SET state = ?, finished_at = ?, result_json = ?, error_json = ?, lease_owner = NULL,
      lease_expires_at = NULL WHERE id = ?`)
      .run(state, now, result === undefined ? null : JSON.stringify(result), error ? JSON.stringify(error) : null, jobId);
  }

  /** Puts a running job back in the queue (retry or expired lease). */
  requeue(jobId: string, notBefore: number | null, error?: JobError): void {
    this.db.prepare(`UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, not_before = ?,
      error_json = coalesce(?, error_json) WHERE id = ?`).run(notBefore, error ? JSON.stringify(error) : null, jobId);
  }

  requestCancel(jobId: string): void {
    this.db.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ?").run(jobId);
  }

  /** Running jobs whose lease expired (the executor died). */
  expiredLeases(now: number): JobRow[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE state = 'running' AND lease_expires_at < ?").all(now) as Record<string, unknown>[]).map(toJob);
  }

  addJobEvents(jobId: string, events: JobEvent[]): void {
    if (events.length === 0) return;
    const max = (this.db.prepare("SELECT coalesce(max(seq), 0) AS m FROM job_events WHERE job_id = ?").get(jobId) as { m: number }).m;
    const ins = this.db.prepare("INSERT INTO job_events (job_id, seq, at, level, msg, data_json) VALUES (?, ?, ?, ?, ?, ?)");
    events.forEach((e, i) => ins.run(jobId, max + i + 1, e.at, e.level, e.msg, e.data ? JSON.stringify(e.data) : null));
  }

  /** The newest events across all of an env's jobs, oldest first. */
  recentEnvEvents(envId: string, limit = 20): JobEvent[] {
    const rows = this.db.prepare(`SELECT * FROM (SELECT je.*, je.rowid AS rid FROM job_events je JOIN jobs j ON j.id = je.job_id WHERE j.env_id = ?
      ORDER BY je.at DESC, je.rowid DESC LIMIT ?) ORDER BY at, rid`).all(envId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({ at: r.at as number, level: r.level as JobEvent["level"], msg: r.msg as string, ...(r.data_json ? { data: JSON.parse(r.data_json as string) } : {}) }));
  }

  jobEvents(jobId: string, limit = 50): JobEvent[] {
    const rows = this.db.prepare("SELECT * FROM (SELECT * FROM job_events WHERE job_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq")
      .all(jobId, limit) as { at: number; level: JobEvent["level"]; msg: string; data_json: string | null }[];
    return rows.map((r) => ({ at: r.at, level: r.level, msg: r.msg, ...(r.data_json ? { data: JSON.parse(r.data_json) } : {}) }));
  }

  // ---- boots, images, routes, resources ------------------------------------

  appendEvent(e: ControlEventData, at: number): string {
    const r = this.db.prepare("INSERT INTO events (env_id, type, data_json, at) VALUES (?, ?, ?, ?)").run(e.env, e.type, JSON.stringify(e), at);
    return String(r.lastInsertRowid);
  }

  eventsSince(cursor: string | undefined, limit: number): ControlEvent[] {
    const rows = this.db.prepare("SELECT id, data_json FROM events WHERE id > ? ORDER BY id LIMIT ?").all(Number(cursor ?? 0), limit) as { id: number; data_json: string }[];
    return rows.map((r) => ({ ...JSON.parse(r.data_json), cursor: String(r.id) }) as ControlEvent);
  }

  recordBoot(envId: string, b: NonNullable<ObservedPatch["boot"]>): void {
    this.db.prepare(`INSERT INTO boots (env_id, boot_id, generation, started_at, finished_at, exit_code) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(boot_id) DO UPDATE SET finished_at = excluded.finished_at, exit_code = excluded.exit_code`)
      .run(envId, b.bootId, b.generation, b.startedAt, b.finishedAt, b.exitCode);
  }

  recordImages(envId: string, images: NonNullable<ObservedPatch["images"]>, now: number): void {
    const up = this.db.prepare(`INSERT INTO images (env_id, service, digest, image_ref, image_id, built_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(env_id, service) DO UPDATE SET digest = excluded.digest, image_ref = excluded.image_ref, image_id = excluded.image_id, built_at = excluded.built_at`);
    for (const [svc, i] of Object.entries(images)) up.run(envId, svc, i.imageRef.split(":").pop() ?? null, i.imageRef, i.imageId, now);
  }

  setRoutes(envId: string, routes: { name: string; hostname: string; kind: string }[]): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM routes WHERE env_id = ?").run(envId);
      const ins = this.db.prepare("INSERT INTO routes (env_id, name, hostname, kind) VALUES (?, ?, ?, ?)");
      for (const r of routes) ins.run(envId, r.name, r.hostname, r.kind);
    });
  }

  routes(envId?: string): { env_id: string; name: string; hostname: string; kind: string }[] {
    return (envId
      ? this.db.prepare("SELECT * FROM routes WHERE env_id = ?").all(envId)
      : this.db.prepare("SELECT * FROM routes").all()) as { env_id: string; name: string; hostname: string; kind: string }[];
  }

  recordResources(envId: string | null, rs: NonNullable<ObservedPatch["resources"]>, now: number): void {
    for (const r of rs) {
      this.db.prepare(`INSERT INTO resources (id, env_id, provider, kind, external_id, region, tags_json, created_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, kind, external_id) DO UPDATE SET deleted_at = excluded.deleted_at, env_id = excluded.env_id`)
        .run(`res_${randomUUID().slice(0, 12)}`, envId, r.provider, r.kind, r.externalId, r.region ?? null,
          r.tags ? JSON.stringify(r.tags) : null, now, r.deleted ? now : null);
    }
  }

  /** When a resource was first recorded, or undefined. */
  resourceFirstSeen(provider: string, kind: string, externalId: string): number | undefined {
    const r = this.db.prepare("SELECT created_at FROM resources WHERE provider = ? AND kind = ? AND external_id = ? AND deleted_at IS NULL")
      .get(provider, kind, externalId) as { created_at: number } | undefined;
    return r?.created_at;
  }

  setJobResult(jobId: string, result: unknown): void {
    this.db.prepare("UPDATE jobs SET result_json = ? WHERE id = ?").run(JSON.stringify(result), jobId);
  }

  liveResources(): { env_id: string | null; provider: string; kind: string; external_id: string }[] {
    return this.db.prepare("SELECT env_id, provider, kind, external_id FROM resources WHERE deleted_at IS NULL").all() as never;
  }

  // ---- image builds --------------------------------------------------------

  /**
   * Records a build, or finds the live build with its key (design §5.7, Joining by key). Returns the
   * live build with `joined` when its request hash matches, and with `mismatch` when it doesn't.
   */
  insertOrJoinBuild(b: NewBuildRow): { row: BuildRow; joined: boolean; mismatch: boolean } {
    return this.tx(() => {
      const live = this.liveBuild(b.key);
      if (live) return { row: live, joined: live.request_hash === b.request_hash, mismatch: live.request_hash !== b.request_hash };
      this.db.prepare(`INSERT INTO image_builds (id, key, request_hash, project, principal, state, outcome, reason, detail, builder_region,
        repo, tag, manifest_digest, config_digest, waiters_json, deadline_s, memory_gb, request_json, queued_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(b.id, b.key, b.request_hash, b.project, b.principal, b.state ?? "queued", b.outcome ?? null, b.reason ?? null, b.detail ?? null,
          b.builder_region, b.repo, b.tag, b.manifest_digest ?? null, b.config_digest ?? null, JSON.stringify(b.waiters), b.deadline_s,
          b.memory_gb, b.request ? JSON.stringify(b.request) : null, b.queued_at, b.ended_at ?? null);
      return { row: this.getBuild(b.id)!, joined: false, mismatch: false };
    });
  }

  private liveBuild(key: string): BuildRow | undefined {
    const r = this.db.prepare("SELECT * FROM image_builds WHERE key = ? AND state IN ('queued','running')").get(key);
    return r ? toBuild(r) : undefined;
  }

  getBuild(id: string): BuildRow | undefined {
    const r = this.db.prepare("SELECT * FROM image_builds WHERE id = ?").get(id);
    return r ? toBuild(r) : undefined;
  }

  updateBuild(id: string, patch: Partial<Omit<BuildRow, "id">>): void {
    const json: Record<string, string> = { files: "files_json", services: "services_json", waiters: "waiters_json", request: "request_json" };
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      cols.push(`${json[k] ?? k} = ?`);
      vals.push(json[k] ? (v === null ? null : JSON.stringify(v)) : (v as string | number | null));
    }
    if (!cols.length) return;
    this.db.prepare(`UPDATE image_builds SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
  }

  listBuilds(filter: { project?: string; state?: BuildState; sinceMs?: number } = {}): BuildRow[] {
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (filter.project) { where.push("project = ?"); vals.push(filter.project); }
    if (filter.state) { where.push("state = ?"); vals.push(filter.state); }
    if (filter.sinceMs !== undefined) { where.push("queued_at >= ?"); vals.push(filter.sinceMs); }
    const q = `SELECT * FROM image_builds ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY queued_at, rowid`;
    return (this.db.prepare(q).all(...vals) as Record<string, unknown>[]).map(toBuild);
  }

  /** The newest build that recorded this tag as built, or an admin adoption of it. */
  builtTag(project: string, repo: string, tag: string): BuildRow | undefined {
    const r = this.db.prepare(`SELECT * FROM image_builds WHERE project = ? AND repo = ? AND tag = ? AND state = 'done' AND outcome = 'built'
      ORDER BY ended_at DESC, rowid DESC LIMIT 1`).get(project, repo, tag);
    return r ? toBuild(r) : undefined;
  }

  // ---- builders ------------------------------------------------------------

  /** Records where a region's builder VM is, as an image_build job last found it. */
  putBuilder(machineId: string, h: BuilderHandle, now: number): void {
    this.db.prepare(`INSERT INTO builders (machine_id, region, instance_id, volume_id, az, handle_json, last_contact) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (machine_id, region) DO UPDATE SET instance_id = excluded.instance_id, volume_id = excluded.volume_id, az = excluded.az,
        handle_json = excluded.handle_json, last_contact = excluded.last_contact`)
      .run(machineId, h.region, h.instanceId, h.volumeId, h.az, JSON.stringify(h), now);
  }

  touchBuilder(machineId: string, region: string, now: number): void {
    this.db.prepare("UPDATE builders SET last_contact = ? WHERE machine_id = ? AND region = ?").run(now, machineId, region);
  }

  getBuilder(machineId: string, region: string): BuilderRow | undefined {
    const r = this.db.prepare("SELECT * FROM builders WHERE machine_id = ? AND region = ?").get(machineId, region);
    return r ? toBuilder(r) : undefined;
  }

  listBuilders(machineId?: string): BuilderRow[] {
    const rows = machineId ? this.db.prepare("SELECT * FROM builders WHERE machine_id = ?").all(machineId) : this.db.prepare("SELECT * FROM builders").all();
    return rows.map(toBuilder);
  }

  /** The live image_build job for a build, if any. */
  buildJob(buildId: string): JobRow | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE subject_id = ? AND kind = 'image_build' AND state IN ('queued','running')").get(buildId);
    return r ? toJob(r) : undefined;
  }

  // ---- tokens --------------------------------------------------------------

  insertToken(hash: string, scope: TokenScope, now: number, expiresAt: number | null): string {
    const id = `tok_${randomUUID().slice(0, 12)}`;
    this.db.prepare("INSERT INTO tokens (id, hash, principal, scope_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, hash, scope.principal, JSON.stringify(scope), now, expiresAt);
    return id;
  }

  tokenByHash(hash: string): TokenRow | undefined {
    const r = this.db.prepare("SELECT * FROM tokens WHERE hash = ?").get(hash) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return { id: r.id as string, principal: r.principal as string, scope: JSON.parse(r.scope_json as string), created_at: r.created_at as number,
      expires_at: r.expires_at as number | null, revoked_at: r.revoked_at as number | null };
  }

  revokeTokenByHash(hash: string, now: number): void {
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL").run(now, hash);
  }

  revokeTokens(principal: string, now: number): void {
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE principal = ? AND revoked_at IS NULL").run(now, principal);
  }

  // ---- verify runs ---------------------------------------------------------

  recordVerifyRun(r: VerifyRunRow): void {
    this.db.prepare(`INSERT OR REPLACE INTO verify_verdicts (run_id, env_id, generation, tree_id, verdicts_json, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(r.runId, r.envId, r.generation, r.treeId, JSON.stringify(r.verdicts), r.startedAt, r.finishedAt);
  }

  /** Verify runs whose checks all passed, finished since `since` (the cost-per-verified-change denominator). */
  countPassingVerifyRuns(since: number): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM verify_verdicts v WHERE finished_at >= ?
      AND NOT EXISTS (SELECT 1 FROM json_each(v.verdicts_json) c WHERE json_extract(c.value, '$.verdict') != 'pass')`).get(since) as { n: number }).n;
  }

  getVerifyRun(runId: string): VerifyRunRow | null {
    const r = this.db.prepare("SELECT * FROM verify_verdicts WHERE run_id = ?").get(runId) as Record<string, unknown> | undefined;
    return r ? { ...this.toVerifyRun(r), envId: r.env_id as string } : null;
  }

  private toVerifyRun(r: Record<string, unknown>): LastVerifyRun {
    return { runId: r.run_id as string, generation: r.generation as number, treeId: r.tree_id as string, verdicts: JSON.parse(r.verdicts_json as string),
      startedAt: r.started_at as number, finishedAt: r.finished_at as number };
  }

  /** The env's most recent verify run. */
  lastVerifyRun(envId: string): LastVerifyRun | null {
    const r = this.db.prepare("SELECT * FROM verify_verdicts WHERE env_id = ? ORDER BY finished_at DESC, rowid DESC LIMIT 1").get(envId) as Record<string, unknown> | undefined;
    return r ? this.toVerifyRun(r) : null;
  }

  // ---- usage and audit -----------------------------------------------------

  /** Closes the env's open usage interval and opens one for the new phase. */
  usageTransition(env: { id: string; project: string; runtime: string }, phase: Phase | null, now: number, unit?: unknown): void {
    this.db.prepare("UPDATE usage SET ended_at = ? WHERE env_id = ? AND ended_at IS NULL").run(now, env.id);
    if (phase) {
      this.db.prepare("INSERT INTO usage (env_id, project, runtime, phase, unit_json, started_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(env.id, env.project, env.runtime, phase, unit === undefined ? null : JSON.stringify(unit), now);
    }
  }

  usageSince(since: number): UsageRow[] {
    const rows = this.db.prepare("SELECT * FROM usage WHERE ended_at IS NULL OR ended_at >= ? ORDER BY started_at").all(since) as Record<string, unknown>[];
    return rows.map((r) => ({ ...(r as unknown as UsageRow), unit: r.unit_json ? JSON.parse(r.unit_json as string) : null }));
  }

  askLock(project: string, name: string, holder: string, machine: string, now: number, ttlMs: number): LockTurn {
    return this.tx(() => {
      this.db.prepare("DELETE FROM locks WHERE project = ? AND name = ? AND expires_at <= ?").run(project, name, now);
      this.db.prepare(`INSERT INTO locks (project, name, holder, machine, asked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (project, name, holder) DO UPDATE SET expires_at = excluded.expires_at`).run(project, name, holder, machine, now, now + ttlMs);
      this.db.prepare(`UPDATE locks SET granted_at = ? WHERE project = ? AND name = ?
        AND holder = (SELECT holder FROM locks WHERE project = ? AND name = ? ORDER BY asked_at, rowid LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM locks WHERE project = ? AND name = ? AND granted_at IS NOT NULL)`).run(now, project, name, project, name, project, name);
      const top = this.db.prepare("SELECT holder, machine, granted_at FROM locks WHERE project = ? AND name = ? AND granted_at IS NOT NULL")
        .get(project, name) as { holder: string; machine: string; granted_at: number };
      const { n } = this.db.prepare(`SELECT count(*) AS n FROM locks WHERE project = ? AND name = ? AND granted_at IS NULL
        AND asked_at < (SELECT asked_at FROM locks WHERE project = ? AND name = ? AND holder = ?)`).get(project, name, project, name, holder) as { n: number };
      return { held: top.holder === holder, holder: { machine: top.machine, since: top.granted_at }, ahead: n };
    });
  }

  releaseLock(project: string, name: string, holder: string): void {
    this.db.prepare("DELETE FROM locks WHERE project = ? AND name = ? AND holder = ?").run(project, name, holder);
  }

  addAudit(a: { at: number; actor: string; action: string; envId?: string | null; detail?: unknown }): void {
    this.db.prepare("INSERT INTO audit (at, actor, action, env_id, detail_json) VALUES (?, ?, ?, ?, ?)")
      .run(a.at, a.actor, a.action, a.envId ?? null, a.detail === undefined ? null : JSON.stringify(a.detail));
  }

  audit(opts: { limit?: number; envId?: string } = {}): AuditRow[] {
    const rows = (opts.envId
      ? this.db.prepare("SELECT * FROM audit WHERE env_id = ? ORDER BY id DESC LIMIT ?").all(opts.envId, opts.limit ?? 100)
      : this.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(opts.limit ?? 100)) as Record<string, unknown>[];
    return rows.map((r) => ({ id: r.id as number, at: r.at as number, actor: r.actor as string, action: r.action as string,
      env_id: r.env_id as string | null, detail: r.detail_json ? JSON.parse(r.detail_json as string) : null }));
  }

  pruneAudit(before: number): void {
    this.db.prepare("DELETE FROM audit WHERE at < ?").run(before);
  }
}

function toEnv(r: unknown): EnvRow {
  const x = r as Record<string, unknown>;
  return {
    id: x.id as string, slug: x.slug as string, env_key: x.env_key as string, project_id: x.project_id as string, project: x.project as string,
    name: x.name as string | null, worktree: x.worktree as string | null, branch: x.branch as string | null,
    owner: x.owner as string, principal: x.principal as string, runtime: x.runtime as string, phase: x.phase as Phase,
    generation: x.generation as number, served_generation: x.served_generation as number,
    desired: JSON.parse(x.desired_json as string), observed: JSON.parse(x.observed_json as string),
    handle: x.handle_json ? JSON.parse(x.handle_json as string) : null,
    failed_step: x.failed_step as JobKind | null, last_error: x.last_error_json ? JSON.parse(x.last_error_json as string) : null,
    keep: x.keep === 1, created_at: x.created_at as number, updated_at: x.updated_at as number,
    last_activity_at: x.last_activity_at as number, idle_deadline: x.idle_deadline as number | null, hard_deadline: x.hard_deadline as number | null,
    hold_ms: (x.hold_ms as number | null) ?? null,
    public_token: (x.public_token as string | null) ?? null,
    public_provider: (x.public_provider as string | null) ?? null,
  };
}

function toBuilder(r: unknown): BuilderRow {
  const x = r as Record<string, unknown>;
  return {
    machine_id: String(x.machine_id), region: String(x.region), instance_id: String(x.instance_id), volume_id: String(x.volume_id), az: String(x.az),
    handle: JSON.parse(String(x.handle_json)) as BuilderHandle, last_contact: (x.last_contact as number | null) ?? null,
  };
}

function toBuild(r: unknown): BuildRow {
  const x = r as Record<string, unknown>;
  const json = <T>(v: unknown): T | null => (v ? JSON.parse(v as string) : null);
  return {
    id: x.id as string, key: x.key as string, request_hash: x.request_hash as string, project: x.project as string, principal: x.principal as string,
    state: x.state as BuildState, outcome: x.outcome as BuildOutcome | null, reason: x.reason as Reason | null, detail: x.detail as string | null,
    unit: x.unit as string | null, builder_region: x.builder_region as string, repo: x.repo as string | null, tag: x.tag as string | null,
    manifest_digest: x.manifest_digest as string | null, config_digest: x.config_digest as string | null,
    files: json(x.files_json), services: json(x.services_json), attempt: x.attempt as number, waiters: json<string[]>(x.waiters_json) ?? [],
    deadline_s: x.deadline_s as number, memory_gb: x.memory_gb as number | null, request: json(x.request_json),
    queued_at: x.queued_at as number, started_at: x.started_at as number | null, ended_at: x.ended_at as number | null,
  };
}

function toJob(r: unknown): JobRow {
  const x = r as Record<string, unknown>;
  return {
    id: x.id as string, subject_kind: x.subject_kind as JobRow["subject_kind"], subject_id: x.subject_id as string,
    env_id: x.env_id as string | null, kind: x.kind as JobKind, generation: x.generation as number, state: x.state as JobState,
    payload: JSON.parse(x.payload_json as string), result: x.result_json ? JSON.parse(x.result_json as string) : null,
    error: x.error_json ? JSON.parse(x.error_json as string) : null, attempts: x.attempts as number, max_attempts: x.max_attempts as number,
    lease_owner: x.lease_owner as string | null, lease_expires_at: x.lease_expires_at as number | null, not_before: x.not_before as number | null,
    cancel_requested: x.cancel_requested === 1, idempotency_key: x.idempotency_key as string,
    created_at: x.created_at as number, started_at: x.started_at as number | null, finished_at: x.finished_at as number | null,
  };
}

/**
 * The SQLite store behind the asynchronous interface. Each call runs in process and resolves at once. A transaction
 * stays open across its callback's awaits, so transactions take turns: a second one waits for the first to end, and
 * a call through the store `tx` hands its callback joins it.
 */
export function sqliteStore(s: SqliteStore): Store {
  let open: Promise<void> | null = null;
  const view = (inside: boolean): Store => new Proxy({} as Store, {
    get: (_t, k) => {
      if (k === "tx") {
        return async <T>(fn: (s: Store) => Promise<T>): Promise<T> => {
          if (inside) return fn(inner);
          while (open) await open;
          let done!: () => void;
          open = new Promise((r) => (done = r));
          try {
            return await s.txAsync(() => fn(inner));
          } finally {
            open = null;
            done();
          }
        };
      }
      const f = (s as unknown as Record<PropertyKey, unknown>)[k];
      if (typeof f !== "function" || k === "close" || k === "txAsync") return undefined;
      return async (...a: unknown[]) => (f as (...x: unknown[]) => unknown).apply(s, a);
    },
  });
  const inner = view(true);
  return view(false);
}
