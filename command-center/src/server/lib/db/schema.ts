import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// ---------------------------------------------------------------------------
// projects
// ---------------------------------------------------------------------------

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name"),
  path: text("path"),
  /** The `~/.claude/projects/<dir>` folder holding this project's transcripts. */
  dirPath: text("dir_path"),
  sessionCount: integer("session_count").notNull().default(0),
  dirMtimeMs: integer("dir_mtime_ms").notNull(),
  syncedAt: integer("synced_at").notNull(),
});

// ---------------------------------------------------------------------------
// configured_projects: one row per project in the settings file (design §6.1)
// ---------------------------------------------------------------------------

export const configuredProjects = sqliteTable("configured_projects", {
  /** "p" and the first 16 hex digits of the sha256 of `dir`. */
  id: text("id").primaryKey(),
  /** Realpath of `projects[].dir`. */
  dir: text("dir").notNull().unique(),
  name: text("name").notNull(),
  /** Null when `dir` is outside git. */
  commonDir: text("common_dir"),
  /** The repository's main worktree; null outside git. */
  mainWorktree: text("main_worktree"),
  sessionCount: integer("session_count").notNull().default(0),
  lastActivityMs: integer("last_activity_ms").notNull().default(0),
});

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    filePath: text("file_path").notNull().unique(),
    messageCount: integer("message_count").notNull().default(0),
    firstUserMessageJson: text("first_user_message_json"),
    customTitle: text("custom_title"),
    totalCostUsd: real("total_cost_usd").notNull().default(0),
    costBreakdownJson: text("cost_breakdown_json"),
    tokenUsageJson: text("token_usage_json"),
    modelName: text("model_name"),
    prLinksJson: text("pr_links_json"),
    fileMtimeMs: integer("file_mtime_ms").notNull(),
    lastModifiedAt: text("last_modified_at").notNull(),
    syncedAt: integer("synced_at").notNull(),
    permissionAllowlistJson: text("permission_allowlist_json"),
    cwd: text("cwd"),
    hasUserText: integer("has_user_text").notNull().default(0),
    /** configured_projects.id, or null for a session in no project. */
    configuredProjectId: text("configured_project_id"),
    /** Content of the latest system entry with subtype away_summary. */
    awaySummary: text("away_summary"),
    /** When a person last typed a message to the session (design §6.5); null when none. */
    lastTypedAtMs: integer("last_typed_at_ms"),
    /** When the latest background task the session started and hasn't seen end began (GH-386); null when none runs. */
    backgroundSinceMs: integer("background_since_ms"),
    /** The background tasks the session started and hasn't seen end, as BackgroundTask[] JSON (GH-98); null before a read. */
    backgroundTasksJson: text("background_tasks_json"),
    /** The usage limit the last turn ended on, as UsageLimit JSON (GH-670); null when none. */
    usageLimitJson: text("usage_limit_json"),
    /** LastEntryKind of the transcript's last entry; null until an entry sets it. */
    lastEntryKind: text("last_entry_kind"),
    // headless, interactive and listed are unused since GH-1143, when sessions stopped being listed.
    headless: integer("headless"),
    interactive: integer("interactive"),
    listed: integer("listed").notNull().default(1),
  },
  (table) => [
    index("idx_sessions_project_id").on(table.projectId),
    index("idx_sessions_configured_project_id").on(table.configuredProjectId),
    index("idx_sessions_file_mtime").on(table.fileMtimeMs),
  ],
);

// ---------------------------------------------------------------------------
// kept_folders: the transcript folders the index reads and watches (design §6.1, §6.4). They are
// remembered so the next start watches them before it lists anything; everything else here comes
// from the transcripts.
// ---------------------------------------------------------------------------

export const keptFolders = sqliteTable("kept_folders", {
  /** The transcript folder's full path. */
  folder: text("folder").primaryKey(),
  /** "name": its name fits a project's; "resolver": its first session ran in a project's repository. */
  reason: text("reason").notNull(),
  keptAtMs: integer("kept_at_ms").notNull(),
});

// ---------------------------------------------------------------------------
// transcript_ingest: read records from before the search index had its own file. Nothing reads or
// writes it; it stays so that code without search.db finds its records and search rows agreeing.
// ---------------------------------------------------------------------------

export const transcriptIngest = sqliteTable(
  "transcript_ingest",
  {
    filePath: text("file_path").primaryKey(),
    /** The session the file counts toward: its own, or a subagent file's parent. */
    sessionId: text("session_id").notNull(),
    /** "session" or "agent". */
    kind: text("kind").notNull(),
    inode: integer("inode").notNull(),
    /** Bytes of complete lines folded so far; reading resumes here. */
    ingestedBytes: integer("ingested_bytes").notNull(),
    /** Complete non-empty lines folded so far. */
    lineCount: integer("line_count").notNull(),
    stateJson: text("state_json").notNull(),
  },
  (table) => [index("idx_transcript_ingest_session_id").on(table.sessionId)],
);

// ---------------------------------------------------------------------------
// sync_state
// ---------------------------------------------------------------------------

export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// ---------------------------------------------------------------------------
// Inferred row types (for use outside drizzle query builder)
// ---------------------------------------------------------------------------

export type ProjectRow = typeof projects.$inferSelect;
export type ConfiguredProjectRow = typeof configuredProjects.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type SyncStateRow = typeof syncState.$inferSelect;
