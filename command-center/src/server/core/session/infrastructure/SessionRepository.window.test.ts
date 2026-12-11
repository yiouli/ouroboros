import { mkdtempSync, appendFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { makeDrizzleTestServiceLayer } from "../../../../testing/layers/testDrizzleServiceLayer.ts";
import { testSessionLocatorLayer } from "../../../../testing/layers/testSessionLocatorLayer.ts";
import { WINDOW_MAX_ENTRIES } from "../functions/transcriptWindow.ts";
import { SessionRepository, type SessionWindow } from "../infrastructure/SessionRepository.ts";
import { SessionMetaService } from "../services/SessionMetaService.ts";
import { createMockSessionMeta } from "../testing/createMockSessionMeta.ts";

// GH-291: the session page asked for the whole transcript. For an 85 MB session the server
// returned 68 MB of JSON with 35,738 entries in 16.5 s and refetched all of it on every change.

const sessionId = "window-session";
let dir = "";
let file = "";

const base = (n: number) => ({
  isSidechain: false,
  userType: "external",
  cwd: "/repo",
  sessionId,
  version: "2.0.0",
  uuid: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
  timestamp: new Date(1_790_000_000_000 + n * 1000).toISOString(),
  parentUuid: null,
});
let counter = 0;
const typed = (text: string) =>
  JSON.stringify({ ...base(++counter), type: "user", message: { role: "user", content: text } });
const toolResult = () =>
  JSON.stringify({
    ...base(++counter),
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_${counter}`, content: "x".repeat(200) }],
    },
  });

/** `turns` turns, each a typed message followed by `tools` tool results. */
const transcript = (turns: number, tools: number) => {
  const lines: string[] = [];
  for (let t = 0; t < turns; t++) {
    lines.push(typed(`message ${t}`));
    for (let k = 0; k < tools; k++) lines.push(toolResult());
  }
  return lines;
};

const projectId = () => Buffer.from(dir).toString("base64url");

const run = <A, E>(effect: Effect.Effect<A, E, SessionRepository>) =>
  effect.pipe(
    Effect.provide(SessionRepository.Live),
    Effect.provide(testSessionLocatorLayer()),
    Effect.provide(
      Layer.mock(SessionMetaService, {
        getSessionMeta: () => Effect.succeed(createMockSessionMeta({ messageCount: 0 })),
      }),
    ),
    Effect.provide(makeDrizzleTestServiceLayer()),
    Effect.provide(NodeContext.layer),
  );

const textsOf = (conversations: readonly unknown[]) =>
  conversations.map((c) => {
    const m: unknown = typeof c === "object" && c !== null ? Reflect.get(c, "message") : null;
    const content: unknown = typeof m === "object" && m !== null ? Reflect.get(m, "content") : null;
    return typeof content === "string" ? content : "tool";
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-291-"));
  file = join(dir, `${sessionId}.jsonl`);
  counter = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("SessionRepository.getSessionWindow (GH-291)", () => {
  it.live("returns only the turn since the last typed message, not the whole transcript", () =>
    Effect.gen(function* () {
      writeFileSync(file, `${transcript(500, 20).join("\n")}\n`);
      const { session, window } = yield* run(
        Effect.flatMap(SessionRepository, (r) =>
          r.getSessionWindow(projectId(), sessionId, { kind: "latest" }),
        ),
      );
      expect(session).not.toBeNull();
      const texts = textsOf(session?.conversations ?? []);
      expect(texts[0]).toBe("message 499");
      expect(texts).toHaveLength(21);
      expect(window.endOffset).toBe(statSync(file).size);
      expect(window.olderCursor).not.toBeNull();
    }),
  );

  it.live("caps a turn longer than two screens and pages back to the file's start", () =>
    Effect.gen(function* () {
      writeFileSync(file, `${transcript(3, 450).join("\n")}\n`);
      const seen: string[] = [];
      let cursor: number | null = null;
      let first = true;
      let pages = 0;
      while (first || cursor !== null) {
        const request: { kind: "latest" } | { kind: "before"; cursor: number } = first
          ? { kind: "latest" }
          : { kind: "before", cursor: cursor ?? 0 };
        const read: { session: { conversations: unknown[] } | null; window: SessionWindow } =
          yield* run(
            Effect.flatMap(SessionRepository, (r) =>
              r.getSessionWindow(projectId(), sessionId, request),
            ),
          );
        const { session, window } = read;
        const conversations = session?.conversations ?? [];
        expect(conversations.length).toBeLessThanOrEqual(WINDOW_MAX_ENTRIES);
        seen.unshift(...textsOf(conversations));
        cursor = window.olderCursor;
        first = false;
        pages++;
      }
      expect(seen).toHaveLength(3 * 451);
      expect(seen[0]).toBe("message 0");
      expect(seen.filter((t) => t.startsWith("message"))).toEqual([
        "message 0",
        "message 1",
        "message 2",
      ]);
      expect(pages).toBeGreaterThan(3);
    }),
  );

  it.live("returns only the entries appended after an offset", () =>
    Effect.gen(function* () {
      writeFileSync(file, `${transcript(50, 5).join("\n")}\n`);
      const first = yield* run(
        Effect.flatMap(SessionRepository, (r) =>
          r.getSessionWindow(projectId(), sessionId, { kind: "latest" }),
        ),
      );
      appendFileSync(file, `${typed("new message")}\n${toolResult()}\n`);
      const next = yield* run(
        Effect.flatMap(SessionRepository, (r) =>
          r.getSessionWindow(projectId(), sessionId, {
            kind: "after",
            offset: first.window.endOffset,
          }),
        ),
      );
      expect(next.window.kind).toBe("after");
      expect(textsOf(next.session?.conversations ?? [])).toEqual(["new message", "tool"]);
      expect(next.window.endOffset).toBe(statSync(file).size);
    }),
  );

  it.live("sends a fresh window when the offset is no longer in the file", () =>
    Effect.gen(function* () {
      writeFileSync(file, `${transcript(2, 1).join("\n")}\n`);
      const { session, window } = yield* run(
        Effect.flatMap(SessionRepository, (r) =>
          r.getSessionWindow(projectId(), sessionId, { kind: "after", offset: 10_000_000 }),
        ),
      );
      expect(window.kind).toBe("latest");
      expect(textsOf(session?.conversations ?? [])[0]).toBe("message 1");
    }),
  );
});
