import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AI_TIMEOUT_MS,
  SUMMARY_TIMEOUT_MS,
  Ai,
  aiArgs,
  parseOutput,
  probeSignIn,
  type Spawn,
  type SpawnResult,
  spawnClaude,
  WRITER_REPLY_SCHEMA,
  type WriterInput,
  writerInputSchema,
  writerOutputSchema,
} from "./ai.ts";

/** What `claude -p --output-format json` prints for a reply. */
const printed = (result: string): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result });

const ok = (result: string): SpawnResult => ({
  code: 0,
  stdout: printed(result),
  stderr: "",
  timedOut: false,
});

type Call = { command: string; args: string[]; cwd: string; input: string; timeoutMs: number };

/** A spawn that answers each call with the next of `replies`, recording the calls. */
const fakeSpawn = (replies: (SpawnResult | (() => Promise<SpawnResult>))[]) => {
  const calls: Call[] = [];
  const spawn: Spawn = async (command, args, options) => {
    calls.push({ command, args, ...options });
    const next = replies.shift();
    if (next === undefined) throw new Error("no reply left");
    return typeof next === "function" ? next() : next;
  };
  return { spawn, calls };
};

const batchInput: WriterInput = {
  kind: "batch",
  items: [
    {
      work: {
        ticket: "GH-717",
        title: "Supervisor for the command center's sessions",
        stage: "designing",
        tasks: [],
        criteria: [],
        session: "Supervisor reports",
        sessionStatus: "working",
        pullRequests: [],
      },
      milestones: [{ milestone: 2, name: "Design produced", of: null, link: null, detail: null }],
    },
  ],
};

const setup = (replies: Parameters<typeof fakeSpawn>[0]) => {
  const { spawn, calls } = fakeSpawn(replies);
  const cwd = join(mkdtempSync(join(tmpdir(), "cc-ai-")), "supervisor");
  const logged: string[] = [];
  const ai = new Ai({
    claudeCommand: () => "/opt/claude",
    cwd,
    spawn,
    prompt: () => "the writer prompt",
    log: (msg) => logged.push(msg),
  });
  return { ai, calls, cwd, logged };
};

describe("the writer call (supervisor design, Reader and writer)", () => {
  it("spawns one claude -p call with every tool and setting off, the prompt appended", () => {
    expect(aiArgs("sonnet", "PROMPT")).toEqual([
      "-p",
      "--output-format",
      "json",
      "--model",
      "sonnet",
      "--tools",
      "",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--settings",
      '{"disableAllHooks":true}',
      "--append-system-prompt",
      "PROMPT",
    ]);
  });

  it("runs the writer on Sonnet with the runner's claude command, in its own folder, the input JSON on stdin, for 120 seconds", async () => {
    const w = setup([ok('{"text":"*GH-717* needs you."}')]);
    expect(await w.ai.write(batchInput)).toEqual({ text: "*GH-717* needs you." });
    expect(w.calls).toHaveLength(1);
    const call = w.calls[0];
    expect(call?.command).toBe("/opt/claude");
    expect(call?.args).toEqual(aiArgs("sonnet", "the writer prompt", WRITER_REPLY_SCHEMA));
    expect(call?.cwd).toBe(w.cwd);
    expect(JSON.parse(call?.input ?? "")).toEqual(batchInput);
    expect(call?.timeoutMs).toBe(AI_TIMEOUT_MS);
    expect(AI_TIMEOUT_MS).toBe(120_000);
  });

  it("gives the morning summary, the writer's longest message, 300 seconds", async () => {
    const w = setup([ok('{"text":"Morning summary for 23 November."}')]);
    await w.ai.write({
      kind: "summary",
      date: "2026-11-23",
      blockers: [],
      asks: [],
      done: [],
      inProgress: [],
    });
    expect(w.calls[0]?.timeoutMs).toBe(SUMMARY_TIMEOUT_MS);
    expect(SUMMARY_TIMEOUT_MS).toBe(300_000);
  });

  it("has Claude Code enforce each reply's shape, and reads the reply it checked", async () => {
    const args = aiArgs("sonnet", "PROMPT", WRITER_REPLY_SCHEMA);
    const at = args.indexOf("--json-schema");
    expect(at).toBeGreaterThan(0);
    expect(JSON.parse(args[at + 1] ?? "")).toEqual(WRITER_REPLY_SCHEMA);
    // Claude Code refuses a schema that isn't one object.
    expect(WRITER_REPLY_SCHEMA).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(WRITER_REPLY_SCHEMA.properties)).toEqual(["text", "quiet"]);

    // With a schema, the checked reply is in `structured_output`, whatever `result` says.
    const checked = (structured_output: unknown): SpawnResult => ({
      code: 0,
      stdout: JSON.stringify({
        type: "result",
        is_error: false,
        result: "*GH-717* is waiting for input.",
        structured_output,
      }),
      stderr: "",
      timedOut: false,
    });
    const w = setup([
      checked({ text: "*GH-717* is waiting for input." }),
      checked({ text: "" }),
      checked({ quiet: true }),
    ]);
    expect(await w.ai.write(batchInput)).toEqual({ text: "*GH-717* is waiting for input." });
    // A checked reply that still doesn't fit (an empty text) is a failed call, tried once more.
    expect(await w.ai.write(batchInput)).toEqual({ quiet: true });
    expect(w.calls).toHaveLength(3);
  });

  it("drops the closing tags the writer left at the end of a message, as seen in its eval (GH-1078)", async () => {
    const w = setup([
      ok(
        JSON.stringify({
          text: "• The fix has not moved. (<https://x.test/1|GH-941>)</text>\n</invoke>",
        }),
      ),
    ]);
    expect(await w.ai.write(batchInput)).toEqual({
      text: "• The fix has not moved. (<https://x.test/1|GH-941>)",
    });
  });

  it("takes the message out of a text the writer wrapped in its whole reply, as seen live (GH-1017, teeth)", async () => {
    const w = setup([
      {
        code: 0,
        stdout: JSON.stringify({
          type: "result",
          is_error: false,
          result: "",
          structured_output: { text: '{"text":"*GH-717* needs you."}' },
        }),
        stderr: "",
        timedOut: false,
      },
      ok(JSON.stringify({ text: '{"note": "kept"}' })),
    ]);
    expect(await w.ai.write(batchInput)).toEqual({ text: "*GH-717* needs you." });
    // A text that is JSON of another shape is the message itself.
    expect(await w.ai.write(batchInput)).toEqual({ text: '{"note": "kept"}' });
  });

  it("tries a failed call once more, and returns the second answer", async () => {
    const w = setup([
      { code: 1, stdout: "", stderr: "boom", timedOut: false },
      ok('{"text":"second"}'),
    ]);
    expect(await w.ai.write(batchInput)).toEqual({ text: "second" });
    expect(w.calls).toHaveLength(2);
  });

  it("returns null after two failures: a timeout, then malformed output", async () => {
    const w = setup([
      { code: null, stdout: "", stderr: "", timedOut: true },
      ok("Here is the message: GH-717 needs you."),
    ]);
    expect(await w.ai.write(batchInput)).toBeNull();
    expect(w.calls).toHaveLength(2);
    expect(w.logged.join("\n")).toMatch(/writer/);
  });

  it("refuses an empty text and an error result", async () => {
    const w = setup([
      ok('{"text":"  "}'),
      {
        code: 0,
        stdout: JSON.stringify({ type: "result", is_error: true, result: "rate limited" }),
        stderr: "",
        timedOut: false,
      },
    ]);
    expect(await w.ai.write(batchInput)).toBeNull();
  });

  it("takes a reply wrapped in a code fence, and the writer's quiet answer", () => {
    expect(parseOutput(printed('```json\n{"text":"done"}\n```'), writerOutputSchema)).toEqual({
      ok: true,
      value: { text: "done" },
    });
    expect(parseOutput(printed('{"quiet":true}'), writerOutputSchema)).toEqual({
      ok: true,
      value: { quiet: true },
    });
  });

  it("makes one call at a time", async () => {
    let release = () => {};
    const first = new Promise<SpawnResult>((resolve) => {
      release = () => resolve(ok('{"text":"one"}'));
    });
    const w = setup([() => first, ok('{"text":"two"}')]);
    const a = w.ai.write(batchInput);
    const b = w.ai.write(batchInput);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.calls).toHaveLength(1);
    release();
    expect(await a).toEqual({ text: "one" });
    expect(await b).toEqual({ text: "two" });
    expect(w.calls).toHaveLength(2);
  });

  it("spawns a real process, writes stdin and stops it at the timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-ai-spawn-"));
    const echo = join(dir, "echo-claude");
    writeFileSync(echo, '#!/bin/sh\necho "$PWD"\ncat\n');
    chmodSync(echo, 0o755);
    const done = await spawnClaude(echo, ["-p"], { cwd: dir, input: '{"a":1}', timeoutMs: 5000 });
    expect(done.code).toBe(0);
    expect(done.stdout).toContain('{"a":1}');
    const slow = join(dir, "slow-claude");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
    chmodSync(slow, 0o755);
    const stopped = await spawnClaude(slow, [], { cwd: dir, input: "", timeoutMs: 200 });
    expect(stopped.timedOut).toBe(true);
  });

  it("every writer eval case's input is what the supervisor sends the writer", () => {
    const file = join(
      import.meta.dirname,
      "../../../../../tests/command-center/supervisor-eval/writer-cases.json",
    );
    const { cases } = z
      .object({ cases: z.array(z.object({ input: z.unknown() })) })
      .parse(JSON.parse(readFileSync(file, "utf8")));
    expect(cases.length).toBeGreaterThanOrEqual(6);
    for (const c of cases) expect(writerInputSchema.safeParse(c.input).error).toBeUndefined();
  });
});

/** What `claude -p --output-format json` prints, exiting 1, when its sign-in is refused (Claude Code 2.1). */
const refused: SpawnResult = {
  code: 1,
  stdout: JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
    api_error_status: 401,
  }),
  stderr: "",
  timedOut: false,
};

describe("the writer and Claude Code's sign-in (SV-R78)", () => {
  const withSignIn = (replies: Parameters<typeof fakeSpawn>[0]) => {
    const { spawn } = fakeSpawn(replies);
    const told: string[] = [];
    const ai = new Ai({
      claudeCommand: () => "/opt/claude",
      cwd: join(mkdtempSync(join(tmpdir(), "cc-ai-")), "supervisor"),
      spawn,
      prompt: () => "the writer prompt",
      signIn: {
        failed: () => {
          told.push("failed");
          return Promise.resolve();
        },
        worked: () => {
          told.push("worked");
          return Promise.resolve();
        },
      },
    });
    return { ai, told };
  };

  it("says each call refused on the sign-in failed, and a call that worked worked", async () => {
    const w = withSignIn([refused, ok('{"text":"fine"}')]);
    expect(await w.ai.write(batchInput)).toEqual({ text: "fine" });
    expect(w.told).toEqual(["failed", "worked"]);
  });

  it("says nothing about the sign-in for a call that failed another way", async () => {
    const w = withSignIn([
      { code: 1, stdout: "", stderr: "boom", timedOut: false },
      { code: 0, stdout: printed("not json"), stderr: "", timedOut: false },
    ]);
    expect(await w.ai.write(batchInput)).toBeNull();
    expect(w.told).toEqual([]);
  });
});

describe("probeSignIn", () => {
  const probe = (reply: SpawnResult) => {
    const { spawn, calls } = fakeSpawn([reply]);
    const cwd = join(mkdtempSync(join(tmpdir(), "cc-ai-")), "supervisor");
    return { run: probeSignIn({ claudeCommand: () => "/opt/claude", cwd, spawn }), calls };
  };

  it("is true when the call answered, on the cheapest model with nothing loaded", async () => {
    const p = probe(ok("ok"));
    expect(await p.run).toBe(true);
    expect(p.calls[0]?.args).toEqual(aiArgs("haiku", "Reply with the single word ok."));
  });

  it("is false when the sign-in was refused, and null for any other failure", async () => {
    expect(await probe(refused).run).toBe(false);
    expect(await probe({ code: 1, stdout: "", stderr: "boom", timedOut: false }).run).toBeNull();
    expect(await probe({ code: null, stdout: "", stderr: "", timedOut: true }).run).toBeNull();
  });
});
