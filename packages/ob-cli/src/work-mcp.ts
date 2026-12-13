/**
 * `ob work-mcp`: the work record's MCP server on stdio. /ob:build calls one tool at each moment of the build, and
 * the supervisor reports the build to the owner from what the calls record. Each tool calls work.ts directly, and
 * acts on the build of the session that runs the server: Claude Code starts it per session with
 * CLAUDE_CODE_SESSION_ID set, so no call names the build.
 */
import { createInterface } from "node:readline";
import { ProfileError } from "./profile.js";
import {
  addDesign, addPr, AGENT_STAGES, KINDS, block, CRITERION_RESULTS, openWorktree, setCriteria, setRequirements, setStage, setTaskState, setTasks,
  startWork, takeSyncFailures, TASK_STATES, unblock, verifyCriterion,
} from "./work.js";

type Args = Record<string, unknown>;
type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Args } };

const STR = (description: string) => ({ type: "string", description });
const ENUM = (values: readonly string[], description: string) => ({ type: "string", enum: [...values], description });
const TEXTS = (description: string) => ({ type: "array", items: { type: "string" }, minItems: 1, description });
const input = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });

export interface Tool { name: string; description: string; inputSchema: object; annotations?: { readOnlyHint: boolean }; run: (a: Args) => unknown }

export const TOOLS: Tool[] = [
  {
    name: "work_start",
    description: "Start this build's work record, which the supervisor reads to tell the owner how the build goes, and, for a build, make its worktree: a new branch cut from origin/<source_control.trunk>, beside the main checkout. Work in that worktree from then on. When this session already has a build in flight, returns that one instead, with its worktree and the ids of its criteria, tasks and open blockers.",
    inputSchema: input({
      ticket: STR("The build's ticket, such as GH-912, when it has one"),
      kind: ENUM(KINDS, "setup for a /ob:hello setup; build, the default, for anything else"),
    }, []),
    run: (a) => {
      const rec = startWork(typeof a.ticket === "string" && a.ticket ? a.ticket : undefined, undefined, undefined, undefined, a.kind ?? "build");
      // A worktree ob can't make leaves the record started, with the reason, so the agent can show it to the owner.
      let worktree: object | undefined;
      if (rec.kind !== "setup") try { worktree = openWorktree(); } catch (e) { worktree = { error: e instanceof Error ? e.message : String(e) }; }
      return {
        id: rec.id, stage: rec.stage, ticket: rec.ticket ?? null, ...(rec.kind ? { kind: rec.kind } : {}), ...(worktree ? { worktree } : {}),
        criteria: rec.criteria.map(({ id, text, status }) => ({ id, text, status })),
        tasks: rec.tasks.map(({ id, title, state }) => ({ id, text: title, state })),
        blockers: rec.blockers.filter((b) => b.cleared_at === null).map(({ id, needs }) => ({ id, text: needs })),
      };
    },
  },
  {
    name: "work_stage",
    description: "Record the stage the build is now in. Call it at every stage change.",
    inputSchema: input({ stage: ENUM(AGENT_STAGES, "The stage the build is in now") }),
    run: (a) => ({ stage: setStage(a.stage) }),
  },
  {
    name: "work_requirements",
    description: "Record your understanding of the requirements, as you stated it.",
    inputSchema: input({ text: STR("Your understanding: the problem, users, goals and what is out of scope") }),
    run: (a) => ({ requirements: setRequirements(a.text) }),
  },
  {
    name: "work_criteria",
    description: "Record the whole build's completion criteria, replacing any earlier list. Each starts pending and gets a new id.",
    inputSchema: input({ criteria: TEXTS("Each criterion, with how it will be verified") }),
    run: (a) => ({ criteria: setCriteria(a.criteria) }),
  },
  {
    name: "work_verified",
    description: "Record the result of verifying one completion criterion.",
    inputSchema: input({ criterion: STR("The criterion's id, such as C2"), result: ENUM(CRITERION_RESULTS, "What the verification showed") }),
    run: (a) => verifyCriterion(a.criterion, a.result),
  },
  {
    name: "work_design",
    description: "Record a design file you wrote and committed on the build's branch.",
    inputSchema: input({ title: STR("What the design covers"), url: STR("The file's URL on GitHub") }),
    run: (a) => addDesign(a.title, a.url),
  },
  {
    name: "work_tasks",
    description: "Record the build's tasks in order, replacing any earlier list. Each starts pending and gets a new id.",
    inputSchema: input({ tasks: TEXTS("Each task, in the order it is built") }),
    run: (a) => ({ tasks: setTasks(a.tasks) }),
  },
  {
    name: "work_task",
    description: "Record that a task started building, started verifying, or is done.",
    inputSchema: input({ task: STR("The task's id, such as T1"), state: ENUM(TASK_STATES, "The task's state now") }),
    run: (a) => setTaskState(a.task, a.state),
  },
  {
    name: "work_pr",
    description: "Record a pull request the build opened.",
    inputSchema: input({ url: STR("The pull request's URL") }),
    run: (a) => ({ pr: addPr(a.url) }),
  },
  {
    name: "work_block",
    description: "Record a hard blocker, without which the build can't go on: something only the owner can do, something the owner must approve because a mistake would be costly, or a question only the owner can answer. Any other question is not a blocker: decide it and carry on.",
    inputSchema: input({
      actions: STR("What the owner does to clear it, as steps they can follow, such as a command to run or a page to open. Give an ob command as `! ob …` to type at a Claude Code prompt, since `ob` is on no other PATH, never as a path such as plugins/ouroboros/bin/ob"),
      why: STR("Why it is worth doing: what stays blocked without it, and what you already tried"),
      question: {
        type: "object",
        description: "For a question only the owner can answer: the question, and the options to pick from, your recommended one first",
        properties: { text: STR("The question"), options: TEXTS("The options, your recommended one first") },
        required: ["text", "options"],
        additionalProperties: false,
      },
    }, ["actions", "why"]),
    run: (a) => block(a.actions, {}, a.why, a.question),
  },
  {
    name: "work_unblock",
    description: "Record that a blocker is cleared.",
    inputSchema: input({ blocker: STR("The blocker's id, such as B1") }),
    run: (a) => unblock(a.blocker),
  },
];

/**
 * The result of one tool call, as JSON, then a line for each ticket sync the call made that failed; or the reason
 * it was refused, with isError set.
 */
export function callTool(name: string, args: Args = {}, tools = TOOLS): { content: { type: "text"; text: string }[]; isError?: boolean } {
  try {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new ProfileError(`no tool ${name}`);
    const out = tool.run(args);
    const result = typeof out === "string" ? out : JSON.stringify(out, null, 2);
    return { content: [result, ...takeSyncFailures()].map((text): { type: "text"; text: string } => ({ type: "text", text })) };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}

/** The reply to one JSON-RPC message, or undefined for a notification. */
export function reply(msg: Msg, tools = TOOLS, server = "ob-work", instructions?: string): object | undefined {
  if (msg.id === undefined || msg.id === null) return undefined;
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return ok({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: server, version: "1" }, ...(instructions ? { instructions } : {}) });
    case "tools/list": return ok({ tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
    case "tools/call": return ok(callTool(msg.params?.name ?? "", msg.params?.arguments, tools));
    case "ping": return ok({});
    default: return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

/** The reply to one line of stdin: a parse error for a line that isn't a JSON object, else the message's reply. */
export function replyToLine(line: string, tools = TOOLS, server = "ob-work", instructions?: string): object | undefined {
  if (!line.trim()) return undefined;
  let msg: unknown;
  try { msg = JSON.parse(line); } catch { return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error: the line is not JSON" } }; }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: a message must be a JSON object" } };
  return reply(msg, tools, server, instructions);
}

/** Serves the tools as an MCP server on stdio. */
export function serveMcp(tools: Tool[], server: string, instructions?: string): void {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const r = replyToLine(line, tools, server, instructions);
    if (r) process.stdout.write(JSON.stringify(r) + "\n");
  });
}

export const workMcp = (): void => serveMcp(TOOLS, "ob-work");
