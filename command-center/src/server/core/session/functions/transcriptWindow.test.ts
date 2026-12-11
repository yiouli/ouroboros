import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  isTypedUserLine,
  readLinesAfter,
  readWindowBefore,
  type TranscriptReader,
  WINDOW_MAX_BYTES,
} from "./transcriptWindow.ts";

const readerOf = (text: string): TranscriptReader => {
  const bytes = new TextEncoder().encode(text);
  return { size: bytes.length, read: (start, end) => Effect.succeed(bytes.slice(start, end)) };
};
const typed = (text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text } });
const other = (n: number) => JSON.stringify({ type: "assistant", n });
const textsOf = (lines: readonly { text: string }[]) => lines.map((l) => l.text);

describe("isTypedUserLine", () => {
  it("accepts text a person typed and rejects tool results, meta, summaries and caveats", () => {
    expect(isTypedUserLine(typed("fix the bug"))).toBe(true);
    expect(
      isTypedUserLine(
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "with an image" }, { type: "image" }] },
        }),
      ),
    ).toBe(true);
    expect(
      isTypedUserLine(
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
        }),
      ),
    ).toBe(false);
    expect(
      isTypedUserLine(JSON.stringify({ type: "user", isMeta: true, message: { content: "x" } })),
    ).toBe(false);
    expect(
      isTypedUserLine(
        JSON.stringify({ type: "user", isCompactSummary: true, message: { content: "x" } }),
      ),
    ).toBe(false);
    expect(isTypedUserLine(typed("<command-name>/clear</command-name>"))).toBe(false);
    expect(isTypedUserLine(other(1))).toBe(false);
    expect(isTypedUserLine("{not json")).toBe(false);
  });
});

describe("readWindowBefore", () => {
  it("leaves out a last line Claude Code is still writing", () =>
    Effect.gen(function* () {
      const text = `${typed("a")}\n${other(1)}\n{"type":"assist`;
      const w = yield* readWindowBefore(readerOf(text), null);
      expect(textsOf(w.lines)).toEqual([typed("a"), other(1)]);
      expect(w.endOffset).toBe(text.length - '{"type":"assist'.length);
      expect(w.olderCursor).toBeNull();
    }).pipe(Effect.runPromise));

  it("keeps a whole last line that has no newline yet", () =>
    Effect.gen(function* () {
      const text = `${typed("a")}\n${other(1)}`;
      const w = yield* readWindowBefore(readerOf(text), null);
      expect(textsOf(w.lines)).toEqual([typed("a"), other(1)]);
      expect(w.endOffset).toBe(text.length);
    }).pipe(Effect.runPromise));

  it("includes one line larger than the byte cap on its own", () =>
    Effect.gen(function* () {
      const big = JSON.stringify({ type: "assistant", blob: "x".repeat(WINDOW_MAX_BYTES + 10) });
      const text = `${typed("a")}\n${big}\n`;
      const w = yield* readWindowBefore(readerOf(text), null);
      expect(w.lines).toHaveLength(1);
      expect(w.olderCursor).toBe(typed("a").length + 1);
      const older = yield* readWindowBefore(readerOf(text), w.olderCursor);
      expect(textsOf(older.lines)).toEqual([typed("a")]);
      expect(older.olderCursor).toBeNull();
    }).pipe(Effect.runPromise));
});

describe("readLinesAfter", () => {
  it("returns nothing new when the file has not grown", () =>
    Effect.gen(function* () {
      const text = `${typed("a")}\n`;
      expect(yield* readLinesAfter(readerOf(text), text.length)).toEqual({
        lines: [],
        endOffset: text.length,
      });
    }).pipe(Effect.runPromise));

  it("refuses an offset that is not the start of a line", () =>
    Effect.gen(function* () {
      expect(yield* readLinesAfter(readerOf(`${typed("a")}\n${other(1)}\n`), 3)).toBeNull();
    }).pipe(Effect.runPromise));
});
