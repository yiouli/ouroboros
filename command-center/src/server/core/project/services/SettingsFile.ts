import { FileSystem, Path } from "@effect/platform";
import {
  defaultConfigPath,
  loadSettings,
  type Settings,
  watchConfig,
} from "@pixie/command-center-relay";
import { Context, Effect, Layer } from "effect";

/** A project from the settings file: its folder and its name. */
export type ProjectSetting = { dir: string; name: string };

/** The session settings when the file sets none, or is missing (config reference, `sessions`). */
export const DEFAULT_SESSIONS: Settings["sessions"] = {
  max_running: 16,
  idle_end_hours: 4,
  cross_session_messages: false,
};

export type ISettingsFile = {
  /** The settings file's `sessions` block, with defaults; the defaults when the file can't be read. */
  readonly sessions: () => Effect.Effect<Settings["sessions"]>;
  /** The settings file's projects; none when the file is missing or invalid, which is logged. */
  readonly load: () => Effect.Effect<ProjectSetting[]>;
  /** The projects, or null when the file is missing or doesn't parse, so a reload keeps what runs. */
  readonly loadValid: () => Effect.Effect<ProjectSetting[] | null>;
  /** Calls `onChange` with the projects after each valid save; returns the stop function. */
  readonly watch: (onChange: (projects: ProjectSetting[]) => void) => Effect.Effect<() => void>;
};

const toSettings = (projects: readonly ProjectSetting[]): ProjectSetting[] =>
  projects.map(({ dir, name }) => ({ dir, name }));

const make = (configPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const load = (): Effect.Effect<ProjectSetting[]> =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false)))) {
          yield* Effect.logWarning(
            `[SettingsFile] ${configPath} not found: no projects are set up`,
          );
          return [];
        }
        return yield* Effect.try(() => toSettings(loadSettings(configPath).config.projects)).pipe(
          Effect.catchAll((e) =>
            Effect.logError(`[SettingsFile] ${String(e.error)}`).pipe(Effect.as([])),
          ),
        );
      });

    const loadValid = (): Effect.Effect<ProjectSetting[] | null> =>
      Effect.try(() => toSettings(loadSettings(configPath).config.projects)).pipe(
        Effect.catchAll((e) =>
          Effect.logError(`[SettingsFile] ${String(e.error)}; the projects in force stay`).pipe(
            Effect.as(null),
          ),
        ),
      );

    const sessions = (): Effect.Effect<Settings["sessions"]> =>
      Effect.try(() => loadSettings(configPath).config.sessions).pipe(
        Effect.orElseSucceed(() => DEFAULT_SESSIONS),
      );

    const watch = (onChange: (projects: ProjectSetting[]) => void) =>
      Effect.gen(function* () {
        // The folder holds the file; setup creates it, so a machine never set up has nothing to watch.
        if (!(yield* fs.exists(path.dirname(configPath)).pipe(Effect.orElseSucceed(() => false)))) {
          yield* Effect.logWarning(
            `[SettingsFile] ${path.dirname(configPath)} not found: settings saved there apply after a restart`,
          );
          return () => {};
        }
        return watchConfig(configPath, (next) => onChange(toSettings(next.config.projects)), {
          // An invalid save keeps the projects in force (design §5).
          onError: (message) => Effect.runFork(Effect.logError(`[SettingsFile] ${message}`)),
        });
      });

    return { load, loadValid, sessions, watch } satisfies ISettingsFile;
  });

export class SettingsFile extends Context.Tag("SettingsFile")<SettingsFile, ISettingsFile>() {
  /** The settings file at an explicit path, for tests. */
  static layerAt(configPath: string) {
    return Layer.effect(this, make(configPath));
  }

  /** `PIXIE_RELAY_CONFIG`, else `config.yaml` in the relay's state folder. */
  static readonly Live = Layer.effect(
    this,
    Effect.suspend(() => make(defaultConfigPath())),
  );
}
