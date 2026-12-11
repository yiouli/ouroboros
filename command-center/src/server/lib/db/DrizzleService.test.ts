import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeContext } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { describe, expect, it, vi } from "vitest";
import { testPlatformLayer } from "../../../testing/layers/testPlatformLayer.ts";
import { DrizzleService, initDbAtPath } from "./DrizzleService.ts";

describe("initDbAtPath", () => {
  it("opens the cache in WAL mode without an fsync per commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "ccv-db-"));
    try {
      const { rawDb } = initDbAtPath(join(dir, "cache.db"), join(dir, "transcripts.db"));
      expect(rawDb.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      // 1 is NORMAL; the default, 2, is FULL.
      expect(rawDb.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
      rawDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DrizzleService.Live", () => {
  it("creates cache.db and transcripts.db in CC_INDEX_DIR, not in the home folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "ccv-db-live-"));
    const indexDir = join(root, "state", "index");
    vi.stubEnv("CC_INDEX_DIR", indexDir);
    try {
      const layer = DrizzleService.Live.pipe(
        Layer.provide(
          testPlatformLayer({
            claudeCodePaths: { globalClaudeDirectoryPath: join(root, ".claude") },
          }),
        ),
        Layer.provide(NodeContext.layer),
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rawDb } = yield* DrizzleService;
            rawDb.close();
          }).pipe(Effect.provide(layer)),
        ),
      );
      expect(existsSync(join(indexDir, "cache.db"))).toBe(true);
      expect(existsSync(join(indexDir, "transcripts.db"))).toBe(true);
      expect(existsSync(join(root, ".command-center"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
    // Runs every migration; under a full parallel suite that can pass the 5-second default.
  }, 30_000);
});
