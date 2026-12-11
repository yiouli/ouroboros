import { defaultStateDir, statePaths } from "@pixie/command-center-relay";
import { Context, Layer } from "effect";
import { RunRecord } from "./RunRecord.ts";

/** The one run record of the service, read by the index and written by the session runner (design §13.6). */
export class RunRecordService extends Context.Tag("RunRecordService")<
  RunRecordService,
  RunRecord
>() {
  /** A run record over given files, for tests. */
  static layerAt(runnerDb: string, chatDb: string | null) {
    return Layer.sync(this, () => RunRecord.open(runnerDb, chatDb));
  }

  /** `<state dir>/runner.db`, seeded from the same folder's `chat.db`. */
  static readonly Live = Layer.sync(this, () => {
    const paths = statePaths(defaultStateDir());
    return RunRecord.open(paths.runnerDb, paths.chatDb);
  });
}
