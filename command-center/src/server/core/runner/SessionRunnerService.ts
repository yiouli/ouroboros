/* oxlint-disable no-restricted-imports */
/* Exception: the runner's checks (a folder exists, `claude agents`) run outside any Effect fiber. */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PERMISSION_MODES,
  addRunnerPid,
  defaultStateDir,
  killRunnerPids,
  removeRunnerPid,
  statePaths,
} from "@pixie/command-center-relay";
import { eq } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { DrizzleService } from "../../lib/db/DrizzleService.ts";
import { sessions } from "../../lib/db/schema.ts";
import * as ClaudeCode from "../claude-code/models/ClaudeCode.ts";
import { CcvOptionsService } from "../platform/services/CcvOptionsService.ts";
import { SettingsFile } from "../project/services/SettingsFile.ts";
import { listAgents, signalPid, stopAgent } from "./agents.ts";
import { spawnClaude } from "./claudeProcess.ts";
import { RunRecordService } from "./RunRecordService.ts";
import { SessionRunner } from "./SessionRunner.ts";
import { SettingsStore } from "./SettingsStore.ts";

const isSettingsMode = (mode: unknown): mode is string =>
  PERMISSION_MODES.some((known) => known === mode);

/**
 * The permission mode of a transcript's last user or permission-mode entry. Only a mode the
 * settings may name is kept: a session the operator ran with permissions bypassed resumes in the
 * settings' mode.
 */
export const recordedPermissionMode = (transcript: string): string | null => {
  const lines = transcript.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!line.includes('"permissionMode"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line cut by the start of a tail window, or one Claude Code is still writing.
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const type = "type" in entry ? entry.type : undefined;
    if (type !== "user" && type !== "permission-mode") continue;
    const mode = "permissionMode" in entry ? entry.permissionMode : undefined;
    return isSettingsMode(mode) ? mode : null;
  }
  return null;
};

/** The model of the transcript's last assistant entry, as Claude Code reports it (design §11.6). */
export const recordedModel = (transcript: string): string | null => {
  const lines = transcript.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!line.includes('"assistant"') || !line.includes('"model"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    if (!("type" in entry) || entry.type !== "assistant") continue;
    const message = "message" in entry ? entry.message : undefined;
    const model =
      typeof message === "object" && message !== null && "model" in message
        ? message.model
        : undefined;
    if (typeof model === "string") return model;
  }
  return null;
};

/** Tail windows read in turn; a transcript can be hundreds of megabytes, and the mode is near its end. */
const MODE_TAIL_BYTES = [1, 4, 16].map((megabytes) => megabytes * 1024 * 1024);

/** What `read` finds in a transcript file, read from its end in growing windows. */
const fromTail = (filePath: string, read: (tail: string) => string | null): string | null => {
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    for (const window of MODE_TAIL_BYTES) {
      const length = Math.min(window, size);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      const found = read(buffer.toString("utf8"));
      if (found !== null || length === size) return found;
    }
    return null;
  } finally {
    closeSync(fd);
  }
};

/** The recorded permission mode of a transcript file, read from its end. */
export const transcriptPermissionMode = (filePath: string): string | null =>
  fromTail(filePath, recordedPermissionMode);

/** The model of a transcript file's last assistant entry, read from its end. */
export const transcriptModel = (filePath: string): string | null =>
  fromTail(filePath, recordedModel);

/** The plugin folder, found upward from this module: `dist/` when built, `src/server/...` in development. */
export const findPluginDir = (from = dirname(fileURLToPath(import.meta.url))): string => {
  let current = from;
  for (;;) {
    const candidate = join(current, "plugin");
    if (existsSync(join(candidate, ".claude-plugin", "plugin.json"))) return candidate;
    const parent = dirname(current);
    if (parent === current) throw new Error("the command center plugin folder was not found");
    current = parent;
  }
};

/** Runs every session the command center runs, for the web app and for the chat (design §13). */
export class SessionRunnerService extends Context.Tag("SessionRunnerService")<
  SessionRunnerService,
  SessionRunner
>() {
  static layerOf(runner: SessionRunner) {
    return Layer.succeed(this, runner);
  }

  /** Built once per server; the service's own start and cleanup log its exits and stop it (`InitializeService`). */
  static readonly Live = Layer.effect(
    this,
    Effect.gen(function* () {
      const settings = yield* (yield* SettingsFile).sessions();
      const ccvOptions = yield* CcvOptionsService;
      const { db } = yield* DrizzleService;
      const runRecord = yield* RunRecordService;
      const claudeCommand =
        settings.claude_path ??
        (yield* ClaudeCode.Config.pipe(
          Effect.map((c) => c.claudeCodeExecutablePath),
          Effect.orElseSucceed(() => "claude"),
        ));

      // A session process runs in a group of its own: end any a previous service left running.
      const stateDir = defaultStateDir();
      const pidFile = existsSync(stateDir) ? statePaths(stateDir).runnerPids : null;
      if (pidFile !== null) {
        const ended = yield* Effect.promise(() => killRunnerPids(pidFile).catch(() => 0));
        if (ended > 0)
          yield* Effect.logWarning(
            `[SessionRunner] ended ${ended} session process(es) a previous service left running`,
          );
      }

      const runner = new SessionRunner({
        claudeCommand,
        pluginDir: findPluginDir(),
        // Read per session: the command line's port and base path are set after the layers are built.
        apiUrl: () => {
          const port = Effect.runSync(ccvOptions.getCcvOptions("port"));
          const basePath = Effect.runSync(ccvOptions.getCcvOptions("basePath"));
          return `http://127.0.0.1:${port}${basePath === "/" ? "" : basePath}`;
        },
        maxRunning: settings.max_running,
        idleEndHours: settings.idle_end_hours,
        // oxlint-disable-next-line node/no-process-env -- the sessions inherit the operator's environment
        env: process.env,
        spawn: spawnClaude,
        // Kept whether or not the chat side runs, so the web app's choices outlive a restart too.
        settingsStore: new SettingsStore(statePaths(stateDir).runnerDb),
        recordRun: (sessionId, origin) => runRecord.add(sessionId, origin),
        pids:
          pidFile === null
            ? undefined
            : {
                add: (pid) => addRunnerPid(pidFile, pid),
                remove: (pid) => removeRunnerPid(pidFile, pid),
              },
        listAgents: listAgents(claudeCommand),
        stopAgent: stopAgent(claudeCommand),
        signal: signalPid,
        folderExists: existsSync,
        modeOf: (sessionId) => {
          const filePath = db
            .select({ filePath: sessions.filePath })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .get()?.filePath;
          if (filePath === undefined || !existsSync(filePath)) return null;
          return transcriptPermissionMode(filePath);
        },
        cwdOf: (sessionId) =>
          db.select({ cwd: sessions.cwd }).from(sessions).where(eq(sessions.id, sessionId)).get()
            ?.cwd ?? null,
      });
      return runner;
    }),
  );
}
