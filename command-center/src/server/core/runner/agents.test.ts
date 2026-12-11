import { describe, expect, it } from "vitest";
import { parseAgents } from "./agents.ts";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

describe("parseAgents (GH-717)", () => {
  it("parses a background entry with no pid as kind background", () => {
    const listed = parseAgents(
      JSON.stringify([
        {
          id: "e8e5fe97",
          kind: "background",
          sessionId: S1,
          name: "bg",
          cwd: "/w",
          state: "running",
        },
      ]),
    );
    expect(listed).toEqual([
      {
        sessionId: S1,
        pid: null,
        shortId: "e8e5fe97",
        name: "bg",
        cwd: "/w",
        kind: "background",
        busy: true,
      },
    ]);
  });

  it("counts a background entry busy unless its state is done", () => {
    const listed = parseAgents(
      JSON.stringify([{ kind: "background", sessionId: S1, state: "done" }]),
    );
    expect(listed).toEqual([expect.objectContaining({ kind: "background", busy: false })]);
  });

  it("parses an entry with no kind as interactive", () => {
    const listed = parseAgents(JSON.stringify([{ sessionId: S1, pid: 42, status: "idle" }]));
    expect(listed).toEqual([
      {
        sessionId: S1,
        pid: 42,
        shortId: "11111111",
        name: null,
        cwd: null,
        kind: "interactive",
        busy: false,
      },
    ]);
  });

  it("counts an interactive entry busy unless its status is idle", () => {
    const listed = parseAgents(
      JSON.stringify([
        { kind: "interactive", sessionId: S1, pid: 1, status: "busy" },
        { kind: "interactive", sessionId: S2, pid: 2, status: "waiting" },
        { kind: "interactive", sessionId: "s3", pid: 3, status: "idle" },
        { kind: "interactive", sessionId: "s4", pid: 4 },
      ]),
    );
    expect(listed.map((a) => [a.sessionId, a.busy])).toEqual([
      [S1, true],
      [S2, true],
      ["s3", false],
      ["s4", true],
    ]);
  });

  it("takes the short id `claude stop` names from `id`, else the session id's first 8 characters", () => {
    const listed = parseAgents(
      JSON.stringify([
        { id: "abcd1234", kind: "background", sessionId: S1, state: "blocked" },
        { kind: "interactive", sessionId: S2, pid: 7, status: "busy" },
      ]),
    );
    expect(listed.map((a) => a.shortId)).toEqual(["abcd1234", "22222222"]);
  });

  it("skips entries with no session id, and output that isn't a list", () => {
    expect(parseAgents(JSON.stringify([{ pid: 1 }, { sessionId: S1, pid: 2 }]))).toHaveLength(1);
    expect(parseAgents(JSON.stringify({ sessionId: S1 }))).toEqual([]);
  });
});
