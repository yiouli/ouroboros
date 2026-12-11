/**
 * Which worktree each env key belongs to (design §4.4): kept beside the tokens in env.db, on the developer's
 * machine, so the control plane's records never hold a path.
 */
export interface Db {
  prepare(sql: string): { run(...a: (string | number | null)[]): unknown; get(...a: (string | number | null)[]): unknown; all(...a: (string | number | null)[]): unknown[] };
}

export class WorktreeIndex {
  constructor(private readonly db: Db, private readonly now: () => number = Date.now) {}

  set(envKey: string, worktree: string, name: string | null): void {
    this.db.prepare(`INSERT INTO worktrees (env_key, worktree, name, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(env_key) DO UPDATE SET worktree = excluded.worktree, name = excluded.name, updated_at = excluded.updated_at`).run(envKey, worktree, name, this.now());
  }

  get(envKey: string): string | undefined {
    return (this.db.prepare("SELECT worktree FROM worktrees WHERE env_key = ?").get(envKey) as { worktree: string } | undefined)?.worktree;
  }

  /** The newest env key of a worktree and name. */
  keyOf(worktree: string, name: string | null): string | undefined {
    return (this.db.prepare("SELECT env_key FROM worktrees WHERE worktree = ? AND name IS ? ORDER BY updated_at DESC LIMIT 1").get(worktree, name) as { env_key: string } | undefined)?.env_key;
  }

  all(): { envKey: string; worktree: string }[] {
    return (this.db.prepare("SELECT env_key, worktree FROM worktrees").all() as { env_key: string; worktree: string }[]).map((r) => ({ envKey: r.env_key, worktree: r.worktree }));
  }
}
