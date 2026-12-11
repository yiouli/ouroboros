import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect, vi } from "vitest";
import { SettingsFile } from "./SettingsFile.ts";

const settingsFile = (projects: string) => `# the operator's notes stay
slack:
  app_token: env:SLACK_APP_TOKEN
  bot_token: env:SLACK_BOT_TOKEN
  team_id: T0TEAM
owners: [U0OWNER]
projects:
${projects}
`;

describe("SettingsFile", () => {
  it.scopedLive("reads the projects, and a manual save that adds one takes effect", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const [app, notes] = [path.join(root, "app"), path.join(root, "notes")];
      yield* fs.makeDirectory(app);
      yield* fs.makeDirectory(notes);
      const file = path.join(root, "config.yaml");
      yield* fs.writeFileString(file, settingsFile(`  - dir: ${app}\n    channel: C0APP`));

      // A project's channel, from when projects had Slack channels, is read and ignored.
      const settings = yield* SettingsFile.pipe(Effect.provide(SettingsFile.layerAt(file)));
      expect(yield* settings.load()).toEqual([{ dir: app, name: "app" }]);

      const seen = vi.fn();
      const stop = yield* settings.watch(seen);
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      // An invalid save is ignored, and the next valid one is reported.
      yield* fs.writeFileString(file, settingsFile(`  - dir: ${app}\n  - dir: ${app}`));
      yield* Effect.sleep("900 millis");
      expect(seen).not.toHaveBeenCalled();
      yield* fs.writeFileString(
        file,
        settingsFile(`  - dir: ${app}\n  - dir: ${notes}\n    name: notes`),
      );
      yield* Effect.sleep("900 millis");
      expect(seen).toHaveBeenLastCalledWith([
        { dir: app, name: "app" },
        { dir: notes, name: "notes" },
      ]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("has no projects when the file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const settings = yield* SettingsFile.pipe(
        Effect.provide(SettingsFile.layerAt(path.join(root, "none", "config.yaml"))),
      );
      expect(yield* settings.load()).toEqual([]);
      const stop = yield* settings.watch(() => {});
      stop();
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
