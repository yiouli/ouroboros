/**
 * The hosted checks (7 to 13) share one session, so they run in one vitest run, one file at a time, in check order,
 * with the global setup that tears the session down.
 */
import { mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import base from "../../vitest.config.js";

export const checkOf = (file: string): number => Number(/check-(\d+)\.test\.ts$/.exec(file)?.[1] ?? 1e9);

/** Files in check order, whatever vitest's cache says about their durations. */
export class CheckOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => checkOf(a.moduleId) - checkOf(b.moduleId));
  }
}

export default mergeConfig(base, {
  test: {
    globalSetup: ["test/acceptance/hosted-setup.ts"],
    fileParallelism: false,
    sequence: { sequencer: CheckOrder },
    // A hook's own timeout is given where it is long; nothing waits forever.
    hookTimeout: 4 * 3_600_000,
    testTimeout: 3_600_000,
  },
});
