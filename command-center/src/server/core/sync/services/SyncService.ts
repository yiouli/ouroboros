import { FileSystem, Path } from "@effect/platform";
import { desc, eq, inArray, notInArray } from "drizzle-orm";
import { Context, Effect, Layer, Option, Ref } from "effect";
import { z } from "zod";
import { DrizzleService } from "../../../lib/db/DrizzleService.ts";
import { configuredProjects, keptFolders, projects, sessions } from "../../../lib/db/schema.ts";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import { RepoResolver } from "../../git/services/RepoResolver.ts";
import { ApplicationContext } from "../../platform/services/ApplicationContext.ts";
import { encodeProjectId } from "../../project/functions/id.ts";
import {
  type ConfiguredProject,
  couldMatch,
  matchProject,
  resolveConfiguredProjects,
} from "../../project/functions/matchProject.ts";
import { getAgentSessionFilesForSession } from "../../session/functions/getAgentSessionFilesForSession.ts";
import { encodeSessionId } from "../../session/functions/id.ts";
import { isRegularSessionFile } from "../../session/functions/isRegularSessionFile.ts";
import type { IngestResult } from "../../transcript-store/ingestCore.ts";
import { TranscriptStore } from "../../transcript-store/TranscriptStore.ts";
import { encodeFolder, fits, projectRoots } from "../functions/folderNames.ts";
import {
  addUsage,
  backgroundSince,
  costOf,
  openTasks,
  type UsageLimit,
} from "../functions/ingestState.ts";
import { completeLines, readRange } from "../functions/readRange.ts";

/** How much of a transcript's start is read to learn the folder it was launched in. */
const END_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// SyncService interface
// ---------------------------------------------------------------------------

/**
 * The command center's tracked sessions (GH-1143): the sessions something needs facts about now,
 * each with one row in `sessions`, kept current from its transcript. No transcript is read unless
 * its session is tracked.
 */
export type ISyncService = {
  /**
   * Syncs a tracked session's transcript, wherever it now lives, and returns the configured project
   * its session belongs to. Returns null without reading anything for an untracked session, and
   * for a session in no project or a file that is gone.
   */
  readonly syncSessionFile: (filePath: string) => Effect.Effect<string | null, Error>;
  /**
   * Tracks the sessions not tracked yet: finds each one's transcript in the folders a project can
   * match and reads it. A session whose transcript isn't found stays untracked.
   */
  readonly track: (sessionIds: readonly string[]) => Effect.Effect<void>;
  /** Stops tracking every session but these, and forgets what was read of the others. */
  readonly untrackAllBut: (sessionIds: readonly string[]) => Effect.Effect<void>;
  /** The project of the newest session filed under a transcript folder, for subagent files. */
  readonly projectOfFolder: (folder: string) => Effect.Effect<string | null>;
  /**
   * Takes the settings' projects: finds the transcript folders they can match, files every tracked
   * session again, and returns the ids of the projects gained and lost (design §6.4). `beforeRead`
   * runs once the folders are known, so they can be watched. No transcript is read.
   */
  readonly applySettings: (
    entries: readonly { dir: string; name: string }[],
    beforeRead?: () => Effect.Effect<void>,
  ) => Effect.Effect<{ gained: string[]; lost: string[] }, Error>;
  /** The configured project a working folder belongs to, or null. */
  readonly projectOfCwd: (cwd: string) => Effect.Effect<string | null>;
  /** The transcript folders a project can match: the ones worth watching. */
  readonly matchingFolders: () => Effect.Effect<readonly string[]>;
  /**
   * Whether a project can match a transcript folder's sessions, from the folder its sessions were
   * launched in; a folder with no transcript yet can't tell, and counts as matching.
   */
  readonly folderMatches: (folder: string) => Effect.Effect<boolean>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const extractCwdFromContent = (content: string): string | null => {
  const lines = content.split("\n");

  for (const line of lines) {
    const conversation = parseJsonl(line).at(0);
    if (
      conversation === undefined ||
      conversation.type === "summary" ||
      conversation.type === "x-error" ||
      conversation.type === "file-history-snapshot" ||
      conversation.type === "queue-operation" ||
      conversation.type === "custom-title" ||
      conversation.type === "ai-title" ||
      conversation.type === "agent-name" ||
      conversation.type === "agent-setting" ||
      conversation.type === "pr-link" ||
      conversation.type === "last-prompt" ||
      conversation.type === "permission-mode" ||
      conversation.type === "mode" ||
      conversation.type === "bridge-session"
    ) {
      continue;
    }

    return conversation.cwd;
  }

  return null;
};

/** A usage limit as its column stores it (GH-670). */
const usageLimitJson = (limit: UsageLimit | null): string | null =>
  limit === null ? null : JSON.stringify(limit);

// ---------------------------------------------------------------------------
// LayerImpl
// ---------------------------------------------------------------------------

const LayerImpl = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const drizzleService = yield* DrizzleService;
  const appContext = yield* ApplicationContext;
  const repoResolver = yield* RepoResolver;
  const transcriptStore = yield* TranscriptStore;

  const { db } = drizzleService;

  // -------------------------------------------------------------------------
  // Internal helper: extract project cwd
  // Tries sessions-index.json first (fast), falls back to parsing JSONL.
  // -------------------------------------------------------------------------

  const extractProjectCwd = (
    projectDirPath: string,
    sessionFileNames: string[],
  ): Effect.Effect<string | null, Error> =>
    Effect.gen(function* () {
      // 1. Try sessions-index.json (available in recent Claude Code versions)
      const indexPath = path.join(projectDirPath, "sessions-index.json");
      const indexContent = yield* fs
        .readFileString(indexPath)
        .pipe(Effect.catchAll(() => Effect.succeed("")));

      if (indexContent !== "") {
        try {
          const parsed: unknown = JSON.parse(indexContent);
          const indexSchema = z.object({
            entries: z.array(z.looseObject({ projectPath: z.string() })),
          });
          const indexResult = indexSchema.safeParse(parsed);
          if (indexResult.success) {
            for (const entry of indexResult.data.entries) {
              return entry.projectPath;
            }
          }
        } catch {
          // ignore parse errors, fall through to JSONL parsing
        }
      }

      // 2. Fallback: parse JSONL files (oldest first) for cwd field
      const fileEntries: Array<{ fullPath: string; mtimeMs: number }> = [];
      for (const fileName of sessionFileNames) {
        const fullPath = path.join(projectDirPath, fileName);
        const stat = yield* fs.stat(fullPath).pipe(Effect.catchAll(() => Effect.succeed(null)));
        if (stat) {
          const mtimeMs = Option.getOrElse(stat.mtime, () => new Date(0)).getTime();
          fileEntries.push({ fullPath, mtimeMs });
        }
      }

      fileEntries.sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const entry of fileEntries) {
        // The first entries name the folder; the file can be hundreds of megabytes.
        const head = yield* readRange(fs, entry.fullPath, 0, END_BYTES).pipe(
          Effect.catchAll(() => Effect.succeed(new Uint8Array())),
        );
        // A head shorter than the limit is the whole file, whose last line may lack its newline.
        const text =
          head.length < END_BYTES ? new TextDecoder().decode(head) : completeLines(head).text;
        const cwd = extractCwdFromContent(text);
        if (cwd !== null) {
          return cwd;
        }
      }

      return null;
    });

  // -------------------------------------------------------------------------
  // Internal helper: parse a JSONL file and upsert into DB
  // -------------------------------------------------------------------------

  /** Has the index worker read a file from where it last stopped, and returns what it folded. */
  const ingestFile = (
    filePath: string,
    kind: "session" | "agent",
    sessionId: string,
  ): Effect.Effect<IngestResult, Error> => transcriptStore.ingest({ filePath, kind, sessionId });

  /** Drops deleted sessions' read records; a failure only leaves stale rows. */
  const forgetRecords = (sessionIds: string[]): Effect.Effect<void> =>
    transcriptStore
      .deleteSessions(sessionIds)
      .pipe(
        Effect.catchAll((e) =>
          Effect.logError(`[SyncService] Failed to drop read records: ${String(e)}`),
        ),
      );

  const parseAndUpsertSession = (
    projectId: string,
    sessionId: string,
    filePath: string,
    fileMtimeMs: number,
  ): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      const main = yield* ingestFile(filePath, "session", sessionId).pipe(
        Effect.mapError((e) => new Error(`Failed to read session file ${filePath}: ${e.message}`)),
      );
      const projectPath = path.dirname(filePath);

      // Subagent files add to the session's token usage and cost.
      const agentFilePaths =
        main.state.sessionId !== null
          ? yield* getAgentSessionFilesForSession(projectPath, main.state.sessionId).pipe(
              Effect.provide(Layer.succeed(FileSystem.FileSystem, fs)),
              Effect.provide(Layer.succeed(Path.Path, path)),
              Effect.catchAll(() => Effect.succeed([] as string[])),
            )
          : [];
      const agents: IngestResult[] = [];
      for (const agentPath of agentFilePaths) {
        const agent = yield* ingestFile(agentPath, "agent", sessionId).pipe(Effect.option);
        if (Option.isSome(agent)) agents.push(agent.value);
      }
      const usage = agents.reduce((sum, a) => addUsage(sum, a.state.usage), main.state.usage);
      const lastAgentWithUsage = agents.findLast(
        (a) => a.state.usage.outputTokens + a.state.usage.inputTokens > 0,
      );
      const modelName = lastAgentWithUsage?.state.modelName ?? main.state.modelName;
      const totalCost = costOf(usage);
      const firstUserMessage = main.state.firstUserMessage;
      const customTitle = main.state.customTitle ?? main.state.aiTitle;
      const prLinks = Object.values(main.state.prLinks);
      const messageCount = main.lineCount;

      const now = Date.now();

      // Get project directory mtime for updating project row
      const projectStat = yield* fs
        .stat(projectPath)
        .pipe(Effect.catchAll(() => Effect.succeed(null)));
      const projectDirMtimeMs = projectStat
        ? Option.getOrElse(projectStat.mtime, () => new Date(0)).getTime()
        : 0;

      const values = {
        projectId,
        filePath,
        messageCount,
        firstUserMessageJson: firstUserMessage !== null ? JSON.stringify(firstUserMessage) : null,
        customTitle,
        totalCostUsd: totalCost.totalUsd,
        costBreakdownJson: JSON.stringify(totalCost.breakdown),
        tokenUsageJson: JSON.stringify(totalCost.tokenUsage),
        modelName,
        prLinksJson: prLinks.length > 0 ? JSON.stringify(prLinks) : null,
        fileMtimeMs,
        lastModifiedAt: new Date(fileMtimeMs).toISOString(),
        syncedAt: now,
        cwd: main.state.cwd,
        hasUserText: main.state.hasUserText ? 1 : 0,
        awaySummary: main.state.awaySummary,
        lastEntryKind: main.state.lastEntryKind,
        lastTypedAtMs: main.state.lastTypedAtMs,
        backgroundSinceMs: backgroundSince(main.state),
        backgroundTasksJson: JSON.stringify(openTasks(main.state)),
        usageLimitJson: usageLimitJson(main.state.usageLimit),
      };

      db.transaction((tx) => {
        tx.insert(sessions)
          .values({ id: sessionId, ...values })
          .onConflictDoUpdate({ target: sessions.id, set: values })
          .run();

        tx.update(projects)
          .set({ dirMtimeMs: projectDirMtimeMs, syncedAt: now })
          .where(eq(projects.id, projectId))
          .run();
      });
    });

  // -------------------------------------------------------------------------
  // Configured projects: file each session under the project its folder is in (design §6.2)
  // -------------------------------------------------------------------------

  const configured = yield* Ref.make<ConfiguredProject[]>([]);
  // The folders kept last run, so the watcher can start on them before any pass (design §6.5).
  const matching = yield* Ref.make<ReadonlySet<string>>(
    new Set(
      db
        .select({ folder: keptFolders.folder })
        .from(keptFolders)
        .all()
        .map((row) => row.folder),
    ),
  );

  /**
   * A session's working folder. Before its transcript names one (GH-1124: a new transcript's first
   * lines carry no `cwd`), the folder Claude Code launched it in, which names its transcript folder:
   * as read from the folder's other transcripts, or else the configured project's folder of that name.
   */
  const workingFolderOf = (
    row: { cwd: string | null; folder: string; filePath: string },
    list: readonly ConfiguredProject[],
  ): string | null => {
    const name = path.basename(path.dirname(row.filePath));
    return (
      row.cwd ??
      db.select({ path: projects.path }).from(projects).where(eq(projects.id, row.folder)).get()
        ?.path ??
      list.find((project) => encodeFolder(project.dir) === name)?.dir ??
      null
    );
  };

  const projectOfCwd = (cwd: string): Effect.Effect<string | null> =>
    Effect.flatMap(Ref.get(configured), (list) => matchProject(cwd, list, repoResolver));

  /** Files every tracked session again from its row's folder, and rewrites the projects' rows. */
  const syncConfiguredProjects = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const list = yield* Ref.get(configured);
      const rows = db
        .select({
          id: sessions.id,
          cwd: sessions.cwd,
          folder: sessions.projectId,
          filePath: sessions.filePath,
          was: sessions.configuredProjectId,
        })
        .from(sessions)
        .all()
        .map((row) => ({ ...row, cwd: workingFolderOf(row, list) }));
      const projectByCwd = new Map<string, string | null>();
      for (const row of rows) {
        if (row.cwd === null || projectByCwd.has(row.cwd)) continue;
        projectByCwd.set(row.cwd, yield* matchProject(row.cwd, list, repoResolver));
      }

      const lostProject: string[] = [];
      db.transaction((tx) => {
        for (const row of rows) {
          const id = row.cwd === null ? null : (projectByCwd.get(row.cwd) ?? null);
          if (id === null) {
            lostProject.push(row.id);
            continue;
          }
          if (id !== row.was)
            tx.update(sessions)
              .set({ configuredProjectId: id })
              .where(eq(sessions.id, row.id))
              .run();
        }
        // A session in no project has no row (design §6.5): one statement drops them all.
        if (lostProject.length > 0)
          tx.delete(sessions).where(inArray(sessions.id, lostProject)).run();
        tx.delete(configuredProjects).run();
        for (const project of list) {
          tx.insert(configuredProjects)
            .values({
              id: project.id,
              dir: project.dir,
              name: project.name,
              commonDir: project.commonDir,
              mainWorktree: project.mainWorktree,
            })
            .run();
        }
      });
      if (lostProject.length > 0) yield* forgetRecords(lostProject);
    });

  /** Files one tracked session under its project, after its transcript was read. */
  const assignProject = (sessionId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const row = db
        .select({
          cwd: sessions.cwd,
          folder: sessions.projectId,
          filePath: sessions.filePath,
          was: sessions.configuredProjectId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get();
      if (row === undefined) return;
      const cwd = workingFolderOf(row, yield* Ref.get(configured));
      const id = cwd === null ? null : yield* projectOfCwd(cwd);
      // A session in no project is not tracked; its read record stays, so asking again reads on.
      if (id === null) db.delete(sessions).where(eq(sessions.id, sessionId)).run();
      else if (id !== row.was)
        db.update(sessions)
          .set({ configuredProjectId: id })
          .where(eq(sessions.id, sessionId))
          .run();
    });

  const applySettings = (
    entries: readonly { dir: string; name: string }[],
    beforeRead: () => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const before = new Set((yield* Ref.get(configured)).map((p) => p.id));
      const next = yield* resolveConfiguredProjects(entries, repoResolver);
      yield* Ref.set(configured, next);
      yield* findFolders(beforeRead);
      const after = new Set(next.map((p) => p.id));
      return {
        gained: [...after].filter((id) => !before.has(id)),
        lost: [...before].filter((id) => !after.has(id)),
      };
    });

  // -------------------------------------------------------------------------
  // The transcript folders a project can match
  // -------------------------------------------------------------------------

  /**
   * Whether a transcript folder can hold a project's session, from the folder its sessions were
   * launched in. A folder that can't is never read (design §6.4).
   */
  const folderCouldMatch = (projectCwd: string | null): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (projectCwd === null) return false;
      return yield* couldMatch(projectCwd, yield* Ref.get(configured), repoResolver);
    });

  /** The encoded roots of every configured project's folders, from the last settings load. */
  const encodedRoots = yield* Ref.make<readonly string[]>([]);

  /** Records folders as kept, so the next start watches them before it lists anything. */
  const keep = (folders: readonly string[], reason: "name" | "resolver") => {
    if (folders.length === 0) return;
    db.transaction((tx) => {
      for (const folder of folders)
        tx.insert(keptFolders)
          .values({ folder, reason, keptAtMs: Date.now() })
          .onConflictDoNothing()
          .run();
    });
  };

  /** The launch folder recorded for a transcript folder, or null when none was read yet. */
  const launchFolderOf = (folder: string): string | null =>
    db
      .select({ path: projects.path })
      .from(projects)
      .where(eq(projects.id, encodeProjectId(folder)))
      .get()?.path ?? null;

  /**
   * Works out the folders to read and watch from the settings: the transcript root's names that fit
   * a project's folders, listed without opening any folder, and the folders kept earlier because a
   * session there ran in a project's repository, while that still holds (design §6.4).
   */
  const findKeptFolders = (root: string): Effect.Effect<string[]> =>
    Effect.gen(function* () {
      const list = yield* Ref.get(configured);
      const roots = new Set<string>();
      for (const project of list)
        for (const folder of yield* projectRoots(project, repoResolver)) roots.add(folder);
      const encoded = [...roots].map(encodeFolder);
      yield* Ref.set(encodedRoots, encoded);

      const names = yield* fs
        .readDirectory(root)
        .pipe(Effect.catchAll(() => Effect.succeed([] as string[])));
      const present = new Set(names);
      const byName = names.filter((name) => fits(name, encoded)).map((n) => path.join(root, n));

      const byResolver: string[] = [];
      const dropped: string[] = [];
      for (const row of db
        .select({ folder: keptFolders.folder })
        .from(keptFolders)
        .where(eq(keptFolders.reason, "resolver"))
        .all()) {
        const launch = launchFolderOf(row.folder);
        const still =
          present.has(path.basename(row.folder)) &&
          launch !== null &&
          (yield* folderCouldMatch(launch));
        (still ? byResolver : dropped).push(row.folder);
      }

      const nameSet = new Set(byName);
      const staleByName = db
        .select({ folder: keptFolders.folder })
        .from(keptFolders)
        .where(eq(keptFolders.reason, "name"))
        .all()
        .map((row) => row.folder)
        .filter((folder) => !nameSet.has(folder));
      const gone = [...staleByName, ...dropped];
      if (gone.length > 0) db.delete(keptFolders).where(inArray(keptFolders.folder, gone)).run();
      keep(byName, "name");
      return [...new Set([...byName, ...byResolver])];
    });

  /** Drops, in one statement each, the rows of transcript folders that are no longer kept. */
  const forgetFolders = (projectIds: readonly string[]): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (projectIds.length === 0) return;
      const filed = db
        .select({ id: sessions.id })
        .from(sessions)
        .where(inArray(sessions.projectId, [...projectIds]))
        .all()
        .map((row) => row.id);
      db.delete(sessions)
        .where(inArray(sessions.projectId, [...projectIds]))
        .run();
      db.delete(projects)
        .where(inArray(projects.id, [...projectIds]))
        .run();
      if (filed.length > 0) yield* forgetRecords(filed);
    });

  /**
   * Finds the folders a project can match, without reading any transcript: the watcher watches
   * them, and a session is tracked from them. Rows filed under a folder no longer kept are dropped.
   */
  const findFolders = (beforeRead: () => Effect.Effect<void>): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      const { claudeProjectsDirPath } = yield* appContext.claudeCodePaths;
      const kept =
        (yield* Ref.get(configured)).length === 0
          ? []
          : yield* findKeptFolders(claudeProjectsDirPath);
      if (kept.length === 0) db.delete(keptFolders).run();
      yield* Ref.set(matching, new Set(kept));
      yield* beforeRead();
      const keptIds = new Set(kept.map((folder) => encodeProjectId(folder)));
      yield* forgetFolders(
        db
          .select({ id: projects.id })
          .from(projects)
          .all()
          .map((row) => row.id)
          .filter((id) => !keptIds.has(id)),
      );
      yield* syncConfiguredProjects();
    });

  /** Reads a transcript into its session's row, and returns the session's configured project. */
  const readSession = (filePath: string): Effect.Effect<string | null, Error> =>
    Effect.gen(function* () {
      const sessionId = encodeSessionId(filePath);
      const projectPath = path.dirname(filePath);
      const projectId = encodeProjectId(projectPath);

      const fileStat = yield* fs.stat(filePath).pipe(Effect.catchAll(() => Effect.succeed(null)));
      if (!fileStat) {
        // Only forget the session when this was its recorded file: it may have moved.
        const row = db
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.filePath, filePath))
          .get();
        if (row !== undefined) {
          db.delete(sessions).where(eq(sessions.filePath, filePath)).run();
          yield* forgetRecords([sessionId]);
        }
        return null;
      }

      const hasProject = db
        .select({ id: projects.id, path: projects.path })
        .from(projects)
        .where(eq(projects.id, projectId))
        .get();
      let projectCwd = hasProject?.path ?? null;
      if (hasProject === undefined) {
        projectCwd = yield* extractProjectCwd(projectPath, [path.basename(filePath)]);
        db.insert(projects)
          .values({
            id: projectId,
            name: projectCwd !== null ? path.basename(projectCwd) : null,
            path: projectCwd,
            dirPath: projectPath,
            sessionCount: 0,
            dirMtimeMs: 0,
            syncedAt: Date.now(),
          })
          .onConflictDoNothing()
          .run();
      } else if (projectCwd === null) {
        // A folder first seen empty learns its launch folder from its first transcript.
        projectCwd = yield* extractProjectCwd(projectPath, [path.basename(filePath)]);
        if (projectCwd !== null)
          db.update(projects)
            .set({ name: path.basename(projectCwd), path: projectCwd })
            .where(eq(projects.id, projectId))
            .run();
      }

      // Only kept folders are read; a new one is decided by its first transcript (design §6.5).
      if (!(yield* folderMatches(projectPath))) return null;

      const fileMtimeMs = Option.getOrElse(fileStat.mtime, () => new Date(0)).getTime();
      yield* parseAndUpsertSession(projectId, sessionId, filePath, fileMtimeMs);
      yield* assignProject(sessionId);
      return (
        db
          .select({ id: sessions.configuredProjectId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .get()?.id ?? null
      );
    });

  const isTracked = (sessionId: string): boolean =>
    db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).get() !==
    undefined;

  const syncSessionFile = (filePath: string): Effect.Effect<string | null, Error> =>
    isTracked(encodeSessionId(filePath)) ? readSession(filePath) : Effect.succeed(null);

  const track = (sessionIds: readonly string[]): Effect.Effect<void> =>
    Effect.gen(function* () {
      const missing = sessionIds.filter((id) => !isTracked(id));
      if (missing.length === 0) return;
      const folders = [...(yield* Ref.get(matching))];
      for (const sessionId of missing)
        for (const folder of folders) {
          const filePath = path.join(folder, `${sessionId}.jsonl`);
          if (!(yield* fs.exists(filePath).pipe(Effect.catchAll(() => Effect.succeed(false)))))
            continue;
          yield* readSession(filePath).pipe(
            Effect.catchAll((e) =>
              Effect.logWarning(`[SyncService] Failed to track session ${sessionId}: ${e.message}`),
            ),
          );
          break;
        }
    });

  const untrackAllBut = (sessionIds: readonly string[]): Effect.Effect<void> =>
    Effect.sync(() => {
      // A session tracked again later reads on from its read record, which stays.
      db.delete(sessions)
        .where(notInArray(sessions.id, [...sessionIds]))
        .run();
    });

  const projectOfFolder = (folder: string): Effect.Effect<string | null> =>
    Effect.sync(
      () =>
        db
          .select({ id: sessions.configuredProjectId })
          .from(sessions)
          .where(eq(sessions.projectId, encodeProjectId(folder)))
          .orderBy(desc(sessions.fileMtimeMs))
          .limit(1)
          .get()?.id ?? null,
    );

  const matchingFolders = () => Effect.map(Ref.get(matching), (set) => [...set]);

  const folderMatches = (folder: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if ((yield* Ref.get(matching)).has(folder)) return true;
      // A name that fits a project's folders is kept without opening anything (design §6.5).
      if (fits(path.basename(folder), yield* Ref.get(encodedRoots))) {
        keep([folder], "name");
        yield* Ref.update(matching, (set) => new Set([...set, folder]));
        return true;
      }
      let cwd = launchFolderOf(folder);
      if (cwd === null) {
        const fileNames = yield* fs
          .readDirectory(folder)
          .pipe(Effect.catchAll(() => Effect.succeed([] as string[])));
        cwd = yield* extractProjectCwd(folder, fileNames.filter(isRegularSessionFile)).pipe(
          Effect.catchAll(() => Effect.succeed(null)),
        );
      }
      // No transcript to read the launch folder from yet: keep watching until there is one.
      if (cwd === null) return true;
      if (!(yield* folderCouldMatch(cwd))) return false;
      // A new worktree no name predicts: kept, and remembered for the next start.
      keep([folder], "resolver");
      yield* Ref.update(matching, (set) => new Set([...set, folder]));
      return true;
    });

  return {
    syncSessionFile,
    track,
    untrackAllBut,
    projectOfFolder,
    applySettings,
    projectOfCwd,
    matchingFolders,
    folderMatches,
  } satisfies ISyncService;
});

// ---------------------------------------------------------------------------
// SyncService Tag
// ---------------------------------------------------------------------------

export class SyncService extends Context.Tag("SyncService")<SyncService, ISyncService>() {
  static readonly Live = Layer.effect(this, LayerImpl);
}
