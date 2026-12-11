import { FileSystem, Path } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { describe, expect, vi } from "vitest";
import { testPlatformLayer } from "../../../../testing/layers/testPlatformLayer.ts";
import { DrizzleService, initDbAtPath } from "../../../lib/db/DrizzleService.ts";
import { sessions } from "../../../lib/db/schema.ts";
import { parseJsonl } from "../../claude-code/functions/parseJsonl.ts";
import { RepoResolver } from "../../git/services/RepoResolver.ts";
import { RunRecordService } from "../../runner/RunRecordService.ts";
import { aggregateTokenUsageAndCost } from "../../session/functions/aggregateTokenUsageAndCost.ts";
import { extractSessionTitle } from "../../session/functions/extractSessionTitle.ts";
import { encodeSessionId } from "../../session/functions/id.ts";
import { extractFirstUserMessage } from "../../session/functions/isValidFirstMessage.ts";
import { TranscriptStore } from "../../transcript-store/TranscriptStore.ts";
import { encodeFolder } from "../functions/folderNames.ts";
import { extractSessionFolderInfo } from "../functions/sessionFolderInfo.ts";
import { type ISyncService, SyncService } from "./SyncService.ts";

// Real git and transcript reads: alongside the rest of the suite these outlast the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const FIXTURES = `${process.cwd()}/mock-global-claude-dir/projects/sample-project`;
const SMALL = "1af7fc5e-8455-4414-9ccd-011d40f70b2a.jsonl";
const LARGE = "fe5e1c67-53e7-4862-81ae-d0e013e3270b.jsonl";
const TRANSCRIPTS = [SMALL, "5c0375b4-57a5-4f26-b12d-d022ee4e51b7.jsonl", LARGE];

/** What a whole-file parse with the original functions records for a transcript. */
const wholeFileValues = (content: string) => {
  const conversations = parseJsonl(content);
  let firstUserMessage = null;
  for (const c of conversations) {
    const m = extractFirstUserMessage(c);
    if (m !== undefined) {
      firstUserMessage = m;
      break;
    }
  }
  const { totalCost, modelName } = aggregateTokenUsageAndCost([content]);
  const folder = extractSessionFolderInfo(conversations);
  return {
    row: {
      messageCount: content.split("\n").filter((l) => l.trim() !== "").length,
      firstUserMessageJson: firstUserMessage !== null ? JSON.stringify(firstUserMessage) : null,
      customTitle: extractSessionTitle(conversations),
      totalCostUsd: totalCost.totalUsd,
      tokenUsageJson: JSON.stringify(totalCost.tokenUsage),
      modelName,
      cwd: folder.cwd,
      hasUserText: folder.hasUserText ? 1 : 0,
    },
  };
};

/** A sync service over a temporary Claude folder; `read` counts bytes read from transcripts. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const claudeDir = path.join(root, "claude");
  // The fixtures ran in /path/to/Demo: Claude Code files them under that folder's name.
  const projectDir = path.join(claudeDir, "projects", encodeFolder("/path/to/Demo"));
  yield* fs.makeDirectory(projectDir, { recursive: true });

  const read = { bytes: 0 };
  const counting = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (inner) => ({
      ...inner,
      readFile: (p: string) => inner.readFile(p).pipe(Effect.tap((b) => (read.bytes += b.length))),
      readFileString: (p: string, enc?: string) =>
        inner.readFileString(p, enc).pipe(Effect.tap((s) => (read.bytes += Buffer.byteLength(s)))),
      open: (p: string, o?: FileSystem.OpenFileOptions) =>
        inner.open(p, o).pipe(
          Effect.map(
            (file) =>
              new Proxy(file, {
                get: (target, key) => {
                  if (key === "read") {
                    return (buffer: Uint8Array) =>
                      target.read(buffer).pipe(Effect.tap((n) => (read.bytes += Number(n))));
                  }
                  const value: unknown = Reflect.get(target, key);
                  // oxlint-disable-next-line typescript/no-unsafe-return -- forwarding the File's own methods
                  return typeof value === "function" ? value.bind(target) : value;
                },
              }),
          ),
        ),
    })),
  ).pipe(Layer.provide(NodeContext.layer));

  const drizzle = initDbAtPath(path.join(root, "cache.db"), path.join(root, "transcripts.db"));
  const layer = SyncService.Live.pipe(
    Layer.provide(TranscriptStore.Live),
    Layer.provide(RunRecordService.layerAt(path.join(root, "runner.db"), null)),
    Layer.provide(Layer.succeed(DrizzleService, drizzle)),
    Layer.provide(RepoResolver.layerAt(path.join(root, "folders.json"))),
    Layer.provide(
      testPlatformLayer({
        claudeCodePaths: {
          globalClaudeDirectoryPath: claudeDir,
          claudeProjectsDirPath: path.join(claudeDir, "projects"),
        },
      }),
    ),
    Layer.provide(counting),
    Layer.provide(NodeContext.layer),
  );
  // One worker for the whole test: building the layer per call would start one each time.
  const context = yield* Layer.build(layer);
  // The fixtures ran in /path/to/Demo and below, which a project set up there holds (design §6.2).
  yield* Effect.flatMap(SyncService, (s) =>
    s.applySettings([{ dir: "/path/to/Demo", name: "Demo" }]),
  ).pipe(Effect.provide(context));
  const service = <A, E>(use: (s: ISyncService) => Effect.Effect<A, E>) =>
    Effect.flatMap(SyncService, use).pipe(Effect.provide(context));
  // A change the watcher reports, for a session that is tracked first.
  const sync = (filePath: string) =>
    service((s) =>
      s
        .track([encodeSessionId(filePath)])
        .pipe(Effect.andThen(s.syncSessionFile(filePath)), Effect.asVoid),
    );
  const applySettings = service((s) => s.applySettings([{ dir: "/path/to/Demo", name: "Demo" }]));
  // Whether the transcript store holds a read record for a file: one exists once the file was read.
  const recorded = (filePath: string) =>
    drizzle.rawDb.prepare("SELECT 1 FROM ingest_records WHERE file_path = ?").get(filePath) !==
    undefined;
  const row = (filePath: string) =>
    drizzle.db.select().from(sessions).where(eq(sessions.filePath, filePath)).get();
  return { fs, path, projectDir, read, sync, service, applySettings, recorded, row };
});

const pick = (r: Record<string, unknown> | undefined) => ({
  messageCount: r?.messageCount,
  firstUserMessageJson: r?.firstUserMessageJson,
  customTitle: r?.customTitle,
  totalCostUsd: r?.totalCostUsd,
  tokenUsageJson: r?.tokenUsageJson,
  modelName: r?.modelName,
  cwd: r?.cwd,
  hasUserText: r?.hasUserText,
});

describe("incremental transcript ingest (docs/command-center/design.yaml §6.3)", () => {
  for (const name of TRANSCRIPTS) {
    it.scoped(`appending ${name} in pieces records what a whole-file parse records`, () =>
      Effect.gen(function* () {
        const { fs, path, projectDir, sync, row } = yield* setup;
        const content = yield* fs.readFileString(path.join(FIXTURES, name));
        const filePath = path.join(projectDir, name);
        const bytes = Buffer.from(content);
        // Cut points that land mid-line, so some reads end in a partial line.
        const cuts = [0, 0.13, 0.31, 0.5, 0.77, 0.91, 1].map((f) => Math.floor(bytes.length * f));
        yield* fs.writeFile(filePath, new Uint8Array());
        for (let i = 1; i < cuts.length; i++) {
          const piece = bytes.subarray(cuts[i - 1], cuts[i]);
          const previous = yield* fs.readFile(filePath);
          yield* fs.writeFile(filePath, Buffer.concat([previous, piece]));
          yield* sync(filePath);
        }
        const expected = wholeFileValues(content);
        expect(pick(row(filePath))).toEqual(expected.row);
      }).pipe(Effect.provide(NodeContext.layer)),
    );
  }

  it.scoped(
    "after a 50 MB transcript is read, an append reads only the appended bytes",
    () =>
      Effect.gen(function* () {
        const { fs, path, projectDir, read, sync, row } = yield* setup;
        const sample = yield* fs.readFileString(path.join(FIXTURES, LARGE));
        const lines = sample.split("\n").filter((l) => l.trim() !== "");
        const filePath = path.join(projectDir, "big.jsonl");
        const parts: string[] = [];
        let size = 0;
        for (let i = 0; size < 50 * 1024 * 1024; i++) {
          const line = `${lines[i % lines.length] ?? ""}\n`;
          parts.push(line);
          size += Buffer.byteLength(line);
        }
        yield* fs.writeFileString(filePath, parts.join(""));
        yield* sync(filePath);
        const countBefore = row(filePath)?.messageCount ?? 0;

        const appended = `${lines[0] ?? ""}\n`;
        const before = yield* fs.readFile(filePath);
        yield* fs.writeFile(filePath, Buffer.concat([before, Buffer.from(appended)]));
        read.bytes = 0;
        yield* sync(filePath);
        expect(read.bytes).toBeLessThanOrEqual(Buffer.byteLength(appended) + 64 * 1024);
        expect(row(filePath)?.messageCount).toBe(countBefore + 1);
      }).pipe(Effect.provide(NodeContext.layer)),
    120_000,
  );

  it.scoped("reads a transcript again from the start when it shrinks", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, sync, row } = yield* setup;
      const content = yield* fs.readFileString(path.join(FIXTURES, SMALL));
      const filePath = path.join(projectDir, SMALL);
      yield* fs.writeFileString(filePath, content);
      yield* sync(filePath);
      const firstLines = `${content.split("\n").slice(0, 3).join("\n")}\n`;
      yield* fs.writeFileString(filePath, firstLines);
      yield* sync(filePath);
      const expected = wholeFileValues(firstLines);
      expect(pick(row(filePath))).toEqual(expected.row);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("leaves a partly written last line for the next read", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, sync, row } = yield* setup;
      const content = yield* fs.readFileString(path.join(FIXTURES, SMALL));
      const lines = content.split("\n").filter((l) => l.trim() !== "");
      const filePath = path.join(projectDir, SMALL);
      yield* fs.writeFileString(filePath, `${lines[0] ?? ""}\n${(lines[1] ?? "").slice(0, 20)}`);
      yield* sync(filePath);
      expect(row(filePath)?.messageCount).toBe(1);
      yield* fs.writeFileString(filePath, `${lines[0] ?? ""}\n${lines[1] ?? ""}\n`);
      yield* sync(filePath);
      expect(row(filePath)?.messageCount).toBe(2);
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});

/** A transcript of about `megabytes` MB: the fixture's own lines first, then its lines repeated. */
const bigTranscript = (sample: string, megabytes: number) => {
  const lines = sample.split("\n").filter((l) => l.trim() !== "");
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < megabytes * 1024 * 1024; i++) {
    const line = `${lines[i % lines.length] ?? ""}\n`;
    parts.push(line);
    size += Buffer.byteLength(line);
  }
  return parts.join("");
};

describe("tracked sessions (GH-1143)", () => {
  it.scoped("taking the settings reads no transcript and tracks no session", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, read, applySettings, recorded, row } = yield* setup;
      const files: string[] = [];
      for (const name of TRANSCRIPTS) {
        const file = path.join(projectDir, name);
        yield* fs.writeFileString(file, yield* fs.readFileString(path.join(FIXTURES, name)));
        files.push(file);
      }

      read.bytes = 0;
      yield* applySettings;
      expect(read.bytes).toBe(0);
      for (const file of files) {
        expect(recorded(file)).toBe(false);
        expect(row(file)).toBeUndefined();
      }
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a change to a session nobody tracks reads nothing", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, read, service, recorded, row } = yield* setup;
      const file = path.join(projectDir, SMALL);
      yield* fs.writeFileString(file, yield* fs.readFileString(path.join(FIXTURES, SMALL)));

      read.bytes = 0;
      expect(yield* service((s) => s.syncSessionFile(file))).toBeNull();
      expect(read.bytes).toBe(0);
      expect(recorded(file)).toBe(false);
      expect(row(file)).toBeUndefined();
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("tracking a session finds its transcript in a project's folder and reads it", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, service, row } = yield* setup;
      const content = yield* fs.readFileString(path.join(FIXTURES, SMALL));
      const file = path.join(projectDir, SMALL);
      yield* fs.writeFileString(file, content);

      yield* service((s) => s.track([encodeSessionId(file)]));
      expect(pick(row(file))).toEqual(wholeFileValues(content).row);
      expect(row(file)?.configuredProjectId).not.toBeNull();
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "an untracked session keeps its read record, so tracking it again reads on from there",
    () =>
      Effect.gen(function* () {
        const { fs, path, projectDir, service, recorded, row } = yield* setup;
        const content = yield* fs.readFileString(path.join(FIXTURES, SMALL));
        const lines = content.split("\n").filter((l) => l.trim() !== "");
        const file = path.join(projectDir, SMALL);
        const id = encodeSessionId(file);
        yield* fs.writeFileString(file, `${lines.slice(0, -1).join("\n")}\n`);
        yield* service((s) => s.track([id]));

        yield* service((s) => s.untrackAllBut([]));
        expect(row(file)).toBeUndefined();
        expect(recorded(file)).toBe(true);

        yield* fs.writeFileString(file, `${lines.join("\n")}\n`);
        yield* service((s) => s.track([id]));
        expect(row(file)?.messageCount).toBe(lines.length);
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});

describe("folders no project holds (docs/command-center/design.yaml §6.4)", () => {
  it.scoped("reads nothing from a folder no project holds, and files nothing from it", () =>
    Effect.gen(function* () {
      const { fs, path, projectDir, read, applySettings, service, recorded, row } = yield* setup;
      const sample = yield* fs.readFileString(path.join(FIXTURES, LARGE));
      const outside = path.join(path.dirname(projectDir), "-nowhere-scratch");
      yield* fs.makeDirectory(outside, { recursive: true });
      const content = bigTranscript(sample, 1).replaceAll(
        '"cwd":"/path/to/Demo',
        '"cwd":"/nowhere/scratch',
      );
      const files = ["a", "b", "c"].map((n) =>
        path.join(outside, `${n}0000000-0000-4000-8000-000000000000.jsonl`),
      );
      for (const file of files) yield* fs.writeFileString(file, content);

      read.bytes = 0;
      yield* applySettings;
      // Its name fits no project's folders, so tracking its sessions opens nothing (design §6.4).
      yield* service((s) => s.track(files.map(encodeSessionId)));
      expect(read.bytes).toBe(0);
      for (const file of files) {
        expect(recorded(file)).toBe(false);
        expect(row(file)).toBeUndefined();
      }
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
