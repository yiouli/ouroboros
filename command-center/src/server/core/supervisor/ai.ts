/* oxlint-disable no-restricted-imports */
/* Exception: the supervisor spawns its one-shot claude calls itself, on its own timer, outside any Effect fiber. */
import { spawn as spawnChild } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import { isSignedOutResult } from "../../../lib/signed-out/signedOut.ts";
import { criterionSchema, STAGES, taskSchema } from "./Snapshot.ts";

/** The writer's model; the owner's conversations are the supervisor agent's (GH-1099). */
export const WRITER_MODEL = "sonnet";
/** The model of the call that checks Claude Code is signed in again. */
export const PROBE_MODEL = "haiku";

/** How long one call may run before it counts as failed. */
export const AI_TIMEOUT_MS = 120_000;
/** The morning summary is the writer's longest message: one call on a real morning's facts took 99 seconds (GH-1078). */
export const SUMMARY_TIMEOUT_MS = 300_000;

/**
 * One `claude -p` call with every tool, setting, MCP server and hook off, nothing saved. With a
 * `schema`, Claude Code makes the model reply in that shape and prints the checked reply as
 * `structured_output`: asked for JSON by the prompt alone, the writer answered a question with the
 * bare message about one call in four, and two in a row left the owner without an answer (GH-841).
 */
export const aiArgs = (model: string, prompt: string, schema?: object): string[] => [
  "-p",
  "--output-format",
  "json",
  "--model",
  model,
  "--tools",
  "",
  "--no-session-persistence",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--settings",
  '{"disableAllHooks":true}',
  ...(schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)]),
  "--append-system-prompt",
  prompt,
];

export type SpawnResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};
export type Spawn = (
  command: string,
  args: string[],
  options: { cwd: string; input: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<SpawnResult>;

/** Runs `command` with `input` on stdin, killing it at the timeout; never rejects. */
export const spawnClaude: Spawn = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    const child = spawnChild(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (error) => {
      stderr += error.message;
      done(null);
    });
    child.on("close", (code) => done(code));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });

const prSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["open", "merged", "closed"]),
  draft: z.boolean(),
  checks: z.enum(["passing", "failing", "pending", "none"]),
  reviewDecision: z.enum(["approved", "changes_requested", "review_required"]).nullable(),
});

/** A piece of work as the writer sees it: the ticket's words, the build's stage and progress, and where its session is. */
export const writerWorkSchema = z.object({
  /** "setup" for a /ob:hello setup of the project rather than a build (GH-1153); absent for a build. */
  kind: z.enum(["setup"]).optional(),
  ticket: z.string().nullable(),
  /** The ticket's title, else the session's. */
  title: z.string(),
  /** The build's stage, such as `building`; null without a work record. */
  stage: z.enum(STAGES).nullable(),
  /** The build's tasks with their state, and its completion criteria with their status. */
  tasks: z.array(taskSchema),
  criteria: z.array(criterionSchema),
  session: z.string().nullable(),
  sessionStatus: z
    .enum(["working", "needs_approval", "waiting_for_input", "usage_limit", "interrupted", "idle"])
    .nullable(),
  /** While the session waits for its usage limit to reset: when it resets, local `YYYY-MM-DD HH:MM`; the supervisor resumes it then. */
  pausedUntil: z.string().optional(),
  pullRequests: z.array(prSchema),
});
export type WriterWork = z.infer<typeof writerWorkSchema>;

/** What the morning summary says a piece of work needs of the owner. */
export const ACTIONS = [
  "Pull request ready for your review",
  "Blocker to clear",
  "Session can't be got going",
] as const;

/** One thing kept for the morning summary that a piece of work needs of the owner. */
const actionSchema = z.object({
  kind: z.literal("action"),
  action: z.enum(ACTIONS),
  work: writerWorkSchema,
  /** What is asked of the owner, in one or two sentences. */
  ask: z.string(),
  /** Whether the work waits for the owner (an approval), or goes on with its own choice. */
  waits: z.boolean(),
  /** What the owner acts on: the pull request, the ticket comment, the report. */
  link: z.string().nullable(),
  /** The session's last message, for a blocker: what it waits on or last did. */
  lastMessage: z.string(),
  /** Only the owner can answer it, in the session's channel: a permission prompt or a question with buttons. */
  inChannel: z.boolean(),
  /** For Blocker to clear: what stays blocked without it. */
  why: z.string().optional(),
  /** For Blocker to clear: the question only the owner can answer; its options show as buttons. */
  question: z.object({ text: z.string(), options: z.array(z.string()) }).optional(),
});
export type ActionInput = z.infer<typeof actionSchema>;

/** One milestone: its number, its fixed name, a count, its link and what it reports from the record. */
const milestoneSchema = z.object({
  milestone: z.number(),
  name: z.string(),
  /** For Tasks planned: how many tasks. */
  of: z.number().nullable(),
  link: z.string().nullable(),
  /** The requirements, the criteria with their status, a design's title, or the tasks, one per line. */
  detail: z.string().nullable(),
});
export type MilestoneLine = z.infer<typeof milestoneSchema>;

/** One thing a work needs of the owner in the morning summary: a blocker, a question or a review. */
const summaryNeedSchema = z.object({
  action: z.enum(ACTIONS),
  /** What is needed of the owner. */
  ask: z.string(),
  /** What stays blocked without it. */
  why: z.string().optional(),
  /** A question only the owner can answer, the build's recommended option first. */
  question: z.object({ text: z.string(), options: z.array(z.string()) }).optional(),
  link: z.string().nullable(),
  inChannel: z.boolean(),
});
export type SummaryNeed = z.infer<typeof summaryNeedSchema>;

/** One piece of work in the morning summary (supervisor design, "The morning summary reads like a standup writeup"). */
const summaryWorkSchema = z.object({
  work: writerWorkSchema,
  /** The ticket's page; null without a ticket. */
  ticketLink: z.string().nullable(),
  /** What the work is about: the build's own understanding of the request; empty without a work record. */
  about: z.string(),
  /** The unit names of the work's project, for the writer to group by; empty without a profile. */
  units: z.array(z.string()),
  /** When the work record last changed, local `YYYY-MM-DD`; null without one. */
  lastChanged: z.string().nullable(),
  /** What the work reached since yesterday, oldest first. */
  milestones: z.array(z.object({ name: z.string(), link: z.string().nullable() })),
});
export type SummaryWork = z.infer<typeof summaryWorkSchema>;
const summaryNeedsSchema = summaryWorkSchema.extend({ needs: z.array(summaryNeedSchema) });

/** What the writer gets: the kind of message and its facts (supervisor design, "Owner's direct messages"). */
export const writerInputSchema = z.discriminatedUnion("kind", [
  /** Milestones held for 10 minutes, by piece of work. */
  z.object({
    kind: z.literal("batch"),
    items: z.array(z.object({ work: writerWorkSchema, milestones: z.array(milestoneSchema) })),
  }),
  z.object({
    kind: z.literal("summary"),
    /** Local `YYYY-MM-DD`. */
    date: z.string(),
    /** Work that has stopped until the owner acts, with its open blockers; the oldest blocker first. */
    blockers: z.array(summaryNeedsSchema),
    /** Work that goes on and asks something of the owner: its open blockers and its reviews. */
    asks: z.array(summaryNeedsSchema),
    /** Work delivered since yesterday. */
    done: z.array(summaryWorkSchema),
    /** Each piece of work in progress, blocked or not, with its stage and progress. */
    inProgress: z.array(summaryWorkSchema),
  }),
]);
export type WriterInput = z.infer<typeof writerInputSchema>;

/** `quiet`: nothing worth telling the owner, as for a check answer that says all is well. */
export const writerOutputSchema = z.union([
  z.object({ text: z.string().trim().min(1) }),
  z.object({ quiet: z.literal(true) }),
]);
export type WriterOutput = z.infer<typeof writerOutputSchema>;

/**
 * The message inside a text the writer wrapped in its whole reply, `{"text": "..."}`, which once
 * reached the owner as raw JSON (GH-1017); any other text is the message itself, without the closing
 * tags the writer once left at its end, `</text>` and `</invoke>` (GH-1078).
 */
const unwrapped = (text: string): string => {
  try {
    const inner = z.object({ text: z.string().trim().min(1) }).safeParse(JSON.parse(text));
    return inner.success ? inner.data.text : text;
  } catch {
    return text.replace(/(?:\s*<\/[a-z_:]+>)+\s*$/i, "");
  }
};

/**
 * The writer's reply as the JSON schema Claude Code enforces, which must be one object: its two
 * replies are its two optional fields, and `writerOutputSchema` still decides which one a reply is.
 */
export const WRITER_REPLY_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string" },
    quiet: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

const printedSchema = z.looseObject({
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
});

/**
 * The reply inside what `claude -p --output-format json` printed, checked against `schema`: the
 * reply Claude Code checked against the call's JSON schema when it printed one, else the text.
 */
export const parseOutput = <T>(
  stdout: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; error: string } => {
  let printed: z.infer<typeof printedSchema>;
  try {
    const parsed = printedSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) return { ok: false, error: "claude printed no result" };
    printed = parsed.data;
  } catch {
    return { ok: false, error: "claude printed no JSON" };
  }
  if (printed.is_error === true)
    return { ok: false, error: `claude failed: ${printed.result ?? "no reason given"}` };
  let reply: unknown = printed.structured_output;
  if (reply === undefined || reply === null) {
    if (printed.result === undefined) return { ok: false, error: "claude printed no result" };
    const body = printed.result.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
    try {
      reply = JSON.parse(body);
    } catch {
      return { ok: false, error: "the reply is not JSON" };
    }
  }
  const checked = schema.safeParse(reply);
  return checked.success
    ? { ok: true, value: checked.data }
    : { ok: false, error: `the reply doesn't fit: ${checked.error.message}` };
};

/** Whether what a `claude -p --output-format json` call printed says its sign-in was refused. */
const signedOut = (stdout: string): boolean => {
  try {
    const printed: unknown = JSON.parse(stdout);
    return typeof printed === "object" && printed !== null && isSignedOutResult({ ...printed });
  } catch {
    return false;
  }
};

/**
 * One call to the cheapest model with nothing loaded, to learn whether Claude Code is signed in:
 * true when it answered, false when its sign-in was refused, null for any other failure. A refused
 * call costs nothing, since the API turns it away before a model runs.
 */
export const probeSignIn = async (
  deps: Pick<AiDeps, "claudeCommand" | "cwd" | "env" | "spawn">,
): Promise<boolean | null> => {
  mkdirSync(deps.cwd, { recursive: true });
  const result = await (deps.spawn ?? spawnClaude)(
    deps.claudeCommand(),
    aiArgs(PROBE_MODEL, "Reply with the single word ok."),
    {
      cwd: deps.cwd,
      input: "ok",
      timeoutMs: AI_TIMEOUT_MS,
      ...(deps.env === undefined ? {} : { env: deps.env }),
    },
  );
  if (signedOut(result.stdout)) return false;
  return result.code === 0 && !result.timedOut ? true : null;
};

/** The prompt shipped next to this module (dist/prompts after the build copies it). */
export const loadPrompt = (): string =>
  readFileSync(new URL("./prompts/writer.md", import.meta.url), "utf8");

export type AiDeps = {
  /** The runner's claude command, so `sessions.claude_path` holds. */
  claudeCommand: () => string;
  /** `<state dir>/supervisor`, outside every project. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawn;
  prompt?: () => string;
  /** The router's prompt, in place of prompts/router.md, for the router eval's teeth. */
  routerPrompt?: () => string;
  log?: (msg: string) => void;
  /** Told when a call failed because Claude Code is signed out, and when one worked. */
  signIn?: { failed: () => Promise<void>; worked: () => Promise<void> };
};

/** The router's model: one label, so the smallest model, answering within seconds. */
export const ROUTER_MODEL = "haiku";
export const ROUTE_TIMEOUT_MS = 20_000;

/** What the router reads of an owner's reply (owner-replies design, "The classifier"). */
export type RouteInput = {
  place: "build_thread" | "direct_message";
  message: string;
  /** The build whose thread it is, or every build in progress for a direct message. */
  builds: {
    key: string;
    name: string;
    blockers: { number: number; text: string; options: string[] }[];
  }[];
};

const routeSchema = z.object({
  to: z.enum(["session", "supervisor"]),
  work: z.string().nullable(),
  blocker: z.number().int().nullable(),
});
export type Route = z.infer<typeof routeSchema>;

export const ROUTE_SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string", enum: ["session", "supervisor"] },
    work: { type: ["string", "null"] },
    blocker: { type: ["integer", "null"] },
  },
  required: ["to", "work", "blocker"],
  additionalProperties: false,
};

export const loadRouterPrompt = (): string =>
  readFileSync(new URL("./prompts/router.md", import.meta.url), "utf8");

/**
 * The writer: one-shot `claude -p` calls the supervisor spawns itself, one at a time, each tried
 * once more when it fails or returns something malformed. It doesn't go through the session
 * runner, so it never shows as a session.
 */
export class Ai {
  private readonly deps: AiDeps;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: AiDeps) {
    this.deps = deps;
  }

  /** The writer's message, or null when it failed twice. */
  async write(input: WriterInput): Promise<WriterOutput | null> {
    const timeoutMs = input.kind === "summary" ? SUMMARY_TIMEOUT_MS : AI_TIMEOUT_MS;
    const run = this.queue.then(() => this.attempt(input, timeoutMs));
    this.queue = run.catch(() => {});
    const out = await run;
    return out !== null && "text" in out ? { text: unwrapped(out.text) } : out;
  }

  /**
   * Where an owner's reply goes, as a label and never words (owner-replies design, "The
   * classifier"): one call, not queued behind the writer, since the owner waits on it. Null when it
   * fails, so the caller takes the place's default.
   */
  async route(input: RouteInput): Promise<Route | null> {
    const log = this.deps.log ?? (() => {});
    let prompt: string;
    try {
      prompt = (this.deps.routerPrompt ?? loadRouterPrompt)();
      mkdirSync(this.deps.cwd, { recursive: true });
    } catch (error) {
      log(
        `[Supervisor] the router can't run: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    const result = await (this.deps.spawn ?? spawnClaude)(
      this.deps.claudeCommand(),
      aiArgs(ROUTER_MODEL, prompt, ROUTE_SCHEMA),
      {
        cwd: this.deps.cwd,
        input: JSON.stringify(input),
        timeoutMs: ROUTE_TIMEOUT_MS,
        ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
      },
    );
    const why = result.timedOut
      ? "timed out"
      : result.code !== 0
        ? `exited ${result.code}: ${result.stderr.trim().slice(0, 300)}`
        : null;
    const parsed = why === null ? parseOutput(result.stdout, routeSchema) : null;
    if (parsed?.ok === true) return parsed.value;
    log(`[Supervisor] the router's call failed: ${why ?? parsed?.error}`);
    return null;
  }

  private async attempt(input: WriterInput, timeoutMs: number): Promise<WriterOutput | null> {
    const log = this.deps.log ?? (() => {});
    let prompt: string;
    try {
      prompt = (this.deps.prompt ?? loadPrompt)();
      mkdirSync(this.deps.cwd, { recursive: true });
    } catch (error) {
      log(
        `[Supervisor] the writer can't run: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    const spawn = this.deps.spawn ?? spawnClaude;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const args = aiArgs(WRITER_MODEL, prompt, WRITER_REPLY_SCHEMA);
      const result = await spawn(this.deps.claudeCommand(), args, {
        cwd: this.deps.cwd,
        input: JSON.stringify(input),
        timeoutMs,
        ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
      });
      const why = result.timedOut
        ? "timed out"
        : result.code !== 0
          ? `exited ${result.code}: ${result.stderr.trim().slice(0, 300)}`
          : null;
      if (signedOut(result.stdout)) await this.deps.signIn?.failed();
      const parsed = why === null ? parseOutput(result.stdout, writerOutputSchema) : null;
      if (parsed?.ok === true) {
        await this.deps.signIn?.worked();
        return parsed.value;
      }
      log(`[Supervisor] the writer's call ${attempt} of 2 failed: ${why ?? parsed?.error}`);
    }
    return null;
  }
}
