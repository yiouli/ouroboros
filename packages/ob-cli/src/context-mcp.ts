/**
 * `ob context-mcp`: the context graph's MCP server on stdio. An agent calls its tools when it decides a message
 * needs the project's context: the requirements, decisions, designs and units behind what it is asked.
 */
import { storeCommand } from "./store.js";
import { serveMcp, type Tool } from "./work-mcp.js";

/** Runs `ob context <args>` and returns what it printed, or throws what it said when it failed. */
function context(args: string[]): string {
  const out: string[] = [];
  const err: string[] = [];
  const code = storeCommand(args, { out: (s) => out.push(s), err: (s) => err.push(s) });
  if (code !== 0) throw new Error(err.join("\n") || `ob context ${args[0]} exited ${code}`);
  return out.join("\n");
}

const text = (description: string) => ({ type: "object", properties: { text: { type: "string", description } }, required: ["text"], additionalProperties: false });

export const CONTEXT_TOOLS: Tool[] = [
  {
    name: "context_lookup",
    description: "Look up the project's context graph: the requirements, past decisions, designs, units and files a topic or question touches, with what each rests on and what rests on it. Use it when a message depends on what was decided or required before, or when the owner refers to something they remember.",
    inputSchema: text("The topic or question, in words, such as the feature or decision the message is about"),
    annotations: { readOnlyHint: true },
    run: (a) => context(["context", String(a.text)]),
  },
  {
    name: "context_get",
    description: "Get one node of the project's context graph by its id, with its text and every link it has.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The node's id, as a lookup printed it" } }, required: ["id"], additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: (a) => context(["get", String(a.id)]),
  },
];

/** What Claude Code puts in the session's system prompt about these tools. */
export const CONTEXT_INSTRUCTIONS = "The project's context graph holds its goals, requirements, past decisions with who made them, designs and units: what the code can't show, such as why it is the way it is and what was decided since. Before you answer or act on a message that asks how the product behaves or should behave, reports a problem, asks for a change, or refers to something decided before, call context_lookup on what it is about, before reading files, even when the code seems to answer it.";

export const contextMcp = (): void => serveMcp(CONTEXT_TOOLS, "ob-context", CONTEXT_INSTRUCTIONS);
