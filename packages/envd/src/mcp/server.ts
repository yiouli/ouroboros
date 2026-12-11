/** The `pixie-env` MCP server: its tools as calls into envd's local API (design section 5.1). */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { IpcError, type Method, type Params, type Progress } from "../protocol/ipc.js";
import { TOOLS } from "./tools.js";

export type Caller = (method: Method, params: Params[Method], onProgress?: (p: Progress) => void) => Promise<unknown>;

/**
 * Server instructions load into every session that has this server, so they describe the tools and
 * the terms their results use, and carry no rules. The working rules for agents live in the skills
 * that use these tools (the pixie-env skill, and ouroboros's z-devops-environment).
 */
export const INSTRUCTIONS = [
  "pixie-env runs a full-stack environment (an env) per git worktree, serving that worktree's current code, uncommitted edits included.",
  "env_up creates or updates the worktree's env and returns its URLs; env_status, env_logs, env_exec and env_sql inspect it; env_sleep pauses it and env_down removes it.",
  "In a status, `behind` is true while the env still serves older code than the worktree, and verify_run refuses until env_up catches up.",
  "verify_run runs the spec's scenarios and returns verdicts with an evidence bundle; verify_list lists the scenarios, and evidence_get summarizes a bundle.",
  "A result carrying needsHuman names an action only a person can take.",
].join("\n");

/** The session's directory: fixed for a stdio server, asked of the client on the shared endpoint. */
export type SessionDir = string | ((requestId: string | number) => Promise<string>);

export function createMcpServer(callEnvd: Caller, opts: { cwd: SessionDir; version?: string }): Server {
  const server = new Server({ name: "pixie-env", version: opts.version ?? "0.1.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const tool = TOOLS.find((t) => t.name === req.params.name);
    if (!tool) return errorResult(`unknown tool ${req.params.name}`);
    const token = req.params._meta?.progressToken;
    let n = 0;
    const onProgress = token === undefined ? undefined : (p: Progress) => {
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message: `${p.phase}: ${p.message}` } });
    };
    try {
      let cwd = "";
      let noDir: unknown;
      try { cwd = typeof opts.cwd === "string" ? opts.cwd : await opts.cwd(extra.requestId); } catch (err) { noDir = err; }
      const { method, params } = tool.toCall((req.params.arguments ?? {}) as Record<string, unknown>, cwd);
      // Only env_up and env_status default to the session's directory; the rest name their env.
      if ((params as { worktree?: string }).worktree === "") return errorResult(noDir instanceof Error ? noDir.message : "no session directory");
      const result = await callEnvd(method, params, onProgress);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], structuredContent: wrap(result) };
    } catch (err) {
      if (err instanceof IpcError) return errorResult(`${err.code}: ${err.message}${err.needsHuman ? `\nneedsHuman: ${err.needsHuman}` : ""}`);
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  });
  return server;
}

export async function serve(server: Server, transport: Transport): Promise<void> {
  await server.connect(transport);
}

function wrap(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { result: v };
}

function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}
