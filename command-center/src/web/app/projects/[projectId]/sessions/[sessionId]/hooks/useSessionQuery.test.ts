import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchSessionPart = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock("@/web/lib/api/queries", () => ({
  fetchSessionPart: (...args: unknown[]) => fetchSessionPart(...args),
  sessionDetailQuery: (projectId: string, sessionId: string) => ({
    queryKey: ["projects", projectId, "sessions", sessionId],
  }),
}));

const { readSession } = await import("./useSessionQuery");

const session = (conversations: unknown[]) => ({
  id: "s",
  jsonlFilePath: "/t/s.jsonl",
  meta: {},
  conversations,
  lastModifiedAt: "2026-10-31T00:00:00.000Z",
});

beforeEach(() => fetchSessionPart.mockReset());

// GH-291: the page refetched a session's whole transcript on every change to it.
describe("readSession", () => {
  it("asks for the newest window when the page holds nothing yet", async () => {
    const latest = {
      session: session(["a"]),
      window: { kind: "latest", olderCursor: 10, endOffset: 20 },
    };
    fetchSessionPart.mockResolvedValue(latest);
    expect(await readSession("p", "s", undefined)).toBe(latest);
    expect(fetchSessionPart).toHaveBeenCalledWith("p", "s");
  });

  it("asks only for what was appended and adds it to the server's entries, not the virtual one", async () => {
    fetchSessionPart.mockResolvedValue({
      session: session(["c"]),
      window: { kind: "after", olderCursor: null, endOffset: 30 },
    });
    const previous = {
      session: session(["a", "b", "virtual"]),
      window: { kind: "latest" as const, olderCursor: 10, endOffset: 20 },
      serverConversations: ["a", "b"],
    };
    // oxlint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-type-assertion, typescript/no-explicit-any -- placeholder entries stand in for transcript entries
    const read = await readSession("p", "s", previous as any);
    expect(fetchSessionPart).toHaveBeenCalledWith("p", "s", { after: 20 });
    expect(read.session?.conversations).toEqual(["a", "b", "c"]);
    expect(read.window).toEqual({ kind: "latest", olderCursor: 10, endOffset: 30 });
  });

  it("starts over from a fresh window when the server sends one", async () => {
    const fresh = {
      session: session(["x"]),
      window: { kind: "latest", olderCursor: null, endOffset: 5 },
    };
    fetchSessionPart.mockResolvedValue(fresh);
    const previous = {
      session: session(["a"]),
      window: { kind: "latest" as const, olderCursor: null, endOffset: 20 },
      serverConversations: ["a"],
    };
    // oxlint-disable-next-line typescript/no-unsafe-argument, typescript/no-unsafe-type-assertion, typescript/no-explicit-any -- placeholder entries stand in for transcript entries
    expect(await readSession("p", "s", previous as any)).toBe(fresh);
  });
});
