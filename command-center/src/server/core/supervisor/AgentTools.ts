import type { ChatLogin, WorkCard } from "@pixie/command-center-relay";
import { Hono } from "hono";
import { z } from "zod";
import type { ConverseOptions } from "../runner/SessionRunner.ts";
import { sessionOf } from "./events.ts";
import { isWatchPoint, type OwnerThreads, WATCH_POINTS } from "./OwnerThreads.ts";
import type { WorkKey } from "./Snapshot.ts";
import type { Updates } from "./Updates.ts";

/**
 * The supervisor agent's tools (GH-1099): an MCP server on the command center's local API, each
 * tool acting in the thread of the agent session that calls it, through the supervisor's own paths.
 */
export type AgentToolsDeps = {
  owner: Pick<
    OwnerThreads,
    | "reply"
    | "ask"
    | "listWork"
    | "pieceOf"
    | "details"
    | "askSession"
    | "tellSession"
    | "abandonWork"
    | "startIn"
    | "postDashboard"
    | "postCard"
    | "offerDive"
    | "thread"
    | "watch"
    | "watchesOf"
    | "cancelWatch"
  >;
  projects: () => { name: string; dir: string }[];
  /** A build's status card, as its status message shows it. */
  card: (key: WorkKey) => Promise<WorkCard | null>;
  updates: Updates;
  /** The chat tool's own sign-in on this machine, when it has one (GH-88). */
  chatLogin?: Pick<ChatLogin, "ticket" | "code">;
};

/** The command center plugin's agent definition every supervisor agent session runs as. */
export const SUPERVISOR_AGENT_NAME = "command-center:supervisor";

/**
 * How the runner runs a supervisor agent session: the command center plugin's agent, these tools
 * and the reading ones (Read, Glob, Grep, Bash) allowed without asking, so it answers the owner's
 * questions itself (GH-1136), no settings file (so no hooks or other plugins), and the owner's 30
 * idle minutes. Claude Code fills in the process's own API address and token.
 */
export const SUPERVISOR_AGENT: ConverseOptions = {
  flags: {
    agent: SUPERVISOR_AGENT_NAME,
    mcpConfig: JSON.stringify({
      mcpServers: {
        supervisor: {
          type: "http",
          url: "${CC_API_URL}/api/supervisor/mcp",
          headers: { Authorization: "Bearer ${CC_SESSION_TOKEN}" },
        },
      },
    }),
    strictMcpConfig: true,
    settings: JSON.stringify({
      permissions: { allow: ["mcp__supervisor", "Read", "Glob", "Grep", "Bash"] },
    }),
    settingSources: [],
  },
  idleEndMinutes: 30,
};

type Result = { text: string; isError?: true };

type Tool = {
  name: string;
  description: string;
  args: z.ZodObject;
  run: (deps: AgentToolsDeps, root: string, args: Record<string, unknown>) => Promise<Result>;
  /** Whether the tool is offered; always when absent. */
  offered?: (deps: AgentToolsDeps) => boolean;
};

const WORK = z
  .string()
  .describe(
    "The work's key from list_work, such as work:2026-12-09-build-3, or its ticket, such as GH-717",
  );

const ok = (value: unknown): Result => ({
  text: typeof value === "string" ? value : JSON.stringify(value, null, 1),
});
const refused = (text: string): Result => ({ text, isError: true });

/** The piece a call names, or the refusal that says it isn't in progress on this machine. */
const found = (deps: AgentToolsDeps, work: unknown) => {
  const name = String(work);
  return (
    deps.owner.pieceOf(name) ??
    refused(`No work named ${name} is on this machine. Call list_work for the keys.`)
  );
};

const TOOLS: Tool[] = [
  {
    name: "reply",
    description:
      "Post a message to the owner in this conversation's thread, in Markdown. Your final text is not posted: everything the owner reads goes through this tool.",
    args: z.object({ text: z.string() }),
    run: async (deps, root, a) =>
      (await deps.owner.reply(String(a["text"]), root))
        ? ok("posted")
        : refused("The chat refused the post"),
  },
  {
    name: "list_work",
    description:
      "The work in progress on this machine: each build or session with its key, ticket, title, stage, tasks, completion criteria, its session's status and its pull requests.",
    args: z.object({}),
    run: (deps) => Promise.resolve(ok(deps.owner.listWork())),
  },
  {
    name: "work_details",
    description:
      "One piece of work: when its work record last changed, and its session's last three replies. Read it before answering a question about why or how a build is doing.",
    args: z.object({ work: WORK }),
    run: async (deps, _root, a) => {
      const f = found(deps, a["work"]);
      return "piece" in f ? ok(await deps.owner.details(f.piece)) : f;
    },
  },
  {
    name: "list_projects",
    description:
      "The projects set up on this machine, by name and folder. A new session starts in one of them.",
    args: z.object({}),
    run: (deps) => Promise.resolve(ok(deps.projects())),
  },
  {
    name: "show_overview",
    description:
      "Post the Open status dashboard button in this thread. A click opens the live overview of all work: what needs the owner, what is in progress and what was delivered. Use it when the owner asks how the work is going as a whole.",
    args: z.object({}),
    run: async (deps, root) => {
      await deps.owner.postDashboard(root);
      return ok("posted");
    },
  },
  {
    name: "show_status",
    description:
      "Post a build's status card in this thread: its stage, progress, blockers, pull requests and Dive in.",
    args: z.object({ work: WORK }),
    run: async (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return f;
      const card = await deps.card(f.key);
      if (card === null) return refused("That work has no build record, so it has no status card.");
      await deps.owner.postCard(root, card);
      return ok("posted");
    },
  },
  {
    name: "ask_choice",
    description:
      'Ask the owner a question in this thread, with one button per option. The owner\'s click comes back as your next message: "The owner picked: <option>."',
    args: z.object({
      question: z.string(),
      options: z.array(z.string().min(1).max(75)).min(2).max(5),
    }),
    run: async (deps, root, a) => {
      const options = z.array(z.string()).parse(a["options"]);
      return (await deps.owner.ask(String(a["question"]), options, root))
        ? ok("asked; wait for the owner's pick")
        : refused("The chat refused the post");
    },
  },
  {
    name: "read_thread",
    description:
      "Read this whole thread as the chat holds it, the root first: every post by the owner and by the supervisor, including what the command center posted here without telling you, such as a build's answer. Read it before writing a build's brief.",
    args: z.object({}),
    run: async (deps, root) => ok(await deps.owner.thread(root)),
  },
  {
    name: "start_session",
    description:
      "Start a new Claude Code session in a project, and post that it started with Dive in. kind build runs /ob:build with the task: for any work that changes a project's files, such as a feature, a fix or a design to build. kind session starts a plain session with the task as its first message: only for work that is clearly not a build, such as an investigation or an operation on this machine. When you can't tell which, ask the owner with ask_choice and start nothing. Ask which project with ask_choice when the owner named none.",
    args: z.object({
      project: z.string().describe("The project's name from list_projects"),
      kind: z
        .enum(["build", "session"])
        .describe("build for work that changes a project's files; session for other work"),
      task: z
        .string()
        .describe(
          "The session's brief, standing alone, written from the whole thread: the goal; the owner's request quoted in their words; what was found or proposed; each question the owner answered with the answer beside it; what was decided and what is open; every ticket, name, file and link mentioned. Never the owner's last message alone.",
        ),
    }),
    run: async (deps, root, a) => {
      const project = String(a["project"]);
      const kind = a["kind"] === "session" ? "session" : "build";
      if (!deps.projects().some((p) => p.name === project || p.dir === project))
        return refused(`No project named ${project}. Call list_projects for the names.`);
      const id = await deps.owner.startIn(project, kind, String(a["task"]), root);
      return id === null
        ? refused(`The ${kind} didn't start. The thread already tells the owner why.`)
        : ok({
            sessionId: id,
            told: `The thread already tells the owner the ${kind} started, with a button to go to it.`,
          });
    },
  },
  {
    name: "dive",
    description:
      "Post a Dive in button in this thread: the owner clicks it to open the live conversation of the session working on a piece of work, and talks with that session directly there.",
    args: z.object({ work: WORK }),
    run: async (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return f;
      const session = sessionOf(f.piece);
      if (session === undefined) return refused("No session works on that.");
      await deps.owner.offerDive(session.id, f.piece, root);
      return ok("The thread already shows the owner the Dive in button.");
    },
  },
  {
    name: "ask_session",
    description:
      "Ask the session working on a piece of work a question of your own, when neither the work's details nor its transcript answer what the owner asked. The question goes as yours, never as the owner's words, and the session's answer comes back in this thread. To tell a session something for the owner, use send_to_session.",
    args: z.object({
      work: WORK,
      question: z.string().describe("Your question for the session"),
    }),
    run: async (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return f;
      return (await deps.owner.askSession(String(a["question"]), root, f.piece))
        ? ok("Asked. Its answer comes back in this thread.")
        : refused("Not asked. The thread already tells the owner why.");
    },
  },
  {
    name: "send_to_session",
    description:
      "Send the session working on a piece of work a message on the owner's behalf: an instruction, an answer or more information the owner wants it to have. It reaches the session marked as from you, for the owner, and the thread says whether it was delivered.",
    args: z.object({
      work: WORK,
      message: z
        .string()
        .describe("The message for the session, keeping every fact, name and link the owner gave"),
    }),
    run: async (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return f;
      return (await deps.owner.tellSession(String(a["message"]), root, f.piece))
        ? ok("Delivered. The thread already tells the owner it was delivered.")
        : refused("Not delivered. The thread already tells the owner why.");
    },
  },
  {
    name: "abandon",
    description:
      "Abandon a build: ob drops its work record and its session is told to stop. Only when the owner asks.",
    args: z.object({ work: WORK }),
    run: async (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return f;
      return (await deps.owner.abandonWork(f.piece, root))
        ? ok("abandoned")
        : refused("Not abandoned. The thread already tells the owner why.");
    },
  },
  {
    name: "check_updates",
    description:
      "Whether ob is up to date on this machine: the ob plugin's installed and latest version, and whether envd and the command center run the plugin's builds (outdated: false means current; absent means not set up here). Takes up to a minute, since it fetches the plugin's marketplace first.",
    args: z.object({}),
    run: async (deps) => {
      try {
        return ok(await deps.updates.check());
      } catch (err) {
        return refused(`The check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  },
  {
    name: "update",
    description:
      "Update ob on this machine, only when the owner asks: the plugin from its marketplace, then envd, then the command center, whose restart ends this conversation's session, so reply to the owner first. Without force it starts nothing while any session is mid-turn: then offer the owner a force update with ask_choice. force: true restarts the command center anyway, terminating every session it runs.",
    args: z.object({ force: z.boolean().optional() }),
    run: async (deps, _root, a) => {
      const force = a["force"] === true;
      const busy = deps.updates.busy();
      if (!force && busy.length > 0)
        return refused(
          `Not started: ${busy.length} session${busy.length === 1 ? " is" : "s are"} mid-turn, and the command center's restart would end ${busy.length === 1 ? "it" : "them"}: ${busy.map((b) => `${b.sessionId} in ${b.dir}`).join(", ")}. Offer the owner a force update, which ends ${busy.length === 1 ? "it" : "them"}.`,
        );
      try {
        const r = await deps.updates.start(force);
        return r.started
          ? ok(
              "Started. The update runs on its own; the command center restarts within minutes if it is out of date, ending this conversation's session.",
            )
          : refused(`Not started: ${r.message ?? "ob gave no reason"}`);
      } catch (err) {
        return refused(`Not started: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  },
  {
    name: "chat_login",
    description:
      "Renew the chat tool's own sign-in on this machine, which the command center needs to update the chat app's settings, such as its status command. Without code it starts a new sign-in and posts what the owner does for it in this thread: use it when the owner asks for a ticket, a chat login or a new link, or says one expired. With code, the code the chat tool showed the owner, it signs in, pushes the app's settings when they wait, and posts the outcome in this thread.",
    args: z.object({ code: z.string().optional() }),
    offered: (deps) => deps.chatLogin !== undefined,
    run: async (deps, root, a) => {
      const login = deps.chatLogin;
      if (login === undefined)
        return refused("This command center's chat tool has no sign-in to renew.");
      const code = a["code"];
      let text: string;
      try {
        text = typeof code === "string" ? await login.code(code) : await login.ticket();
      } catch (err) {
        return refused(`The sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return (await deps.owner.reply(text, root))
        ? ok(`Posted in the thread, so the owner has it. Post nothing more about it: ${text}`)
        : refused("The chat refused the post");
    },
  },
  {
    name: "watch",
    description:
      "Tell the owner later, when a build reaches a point, such as its design ready. When it does, even hours later, you get a message from the command center's supervisor in this conversation, and you tell the owner then. A watch tells once.",
    args: z.object({
      work: WORK,
      point: z.enum(Object.keys(WATCH_POINTS)).describe(
        Object.entries(WATCH_POINTS)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; "),
      ),
    }),
    run: (deps, root, a) => {
      const f = found(deps, a["work"]);
      if (!("piece" in f)) return Promise.resolve(f);
      const point = String(a["point"]);
      if (!isWatchPoint(point)) return Promise.resolve(refused(`No point named ${point}.`));
      return Promise.resolve(ok({ id: deps.owner.watch(root, f.key, point) }));
    },
  },
  {
    name: "list_watches",
    description: "The watches of this conversation that haven't told the owner yet.",
    args: z.object({}),
    run: (deps, root) => Promise.resolve(ok(deps.owner.watchesOf(root))),
  },
  {
    name: "cancel_watch",
    description: "Cancel a watch of this conversation, by its id from list_watches.",
    args: z.object({ id: z.number().int() }),
    run: (deps, root, a) =>
      Promise.resolve(
        deps.owner.cancelWatch(Number(a["id"]), root)
          ? ok("cancelled")
          : refused("This conversation has no watch with that id."),
      ),
  },
];

const rpcSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const PROTOCOL = "2025-06-18";

const bearer = (header: string | undefined): string =>
  header?.startsWith("Bearer ") === true ? header.slice("Bearer ".length) : "";

/** One JSON-RPC message's answer; null for a notification. */
const answer = async (
  deps: AgentToolsDeps,
  root: string,
  msg: z.infer<typeof rpcSchema>,
): Promise<object | null> => {
  if (msg.id === undefined) return null;
  const done = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return done({
        protocolVersion:
          typeof msg.params?.["protocolVersion"] === "string"
            ? msg.params["protocolVersion"]
            : PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "supervisor", version: "1" },
      });
    case "ping":
      return done({});
    case "tools/list":
      return done({
        tools: TOOLS.filter((t) => t.offered?.(deps) ?? true).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.args),
        })),
      });
    case "tools/call": {
      const tool = TOOLS.find(
        (t) => t.name === msg.params?.["name"] && (t.offered?.(deps) ?? true),
      );
      if (tool === undefined)
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `no tool ${String(msg.params?.["name"])}` },
        };
      const args = tool.args.safeParse(msg.params?.["arguments"] ?? {});
      const result = args.success
        ? await tool.run(deps, root, args.data)
        : refused(args.error.message);
      return done({
        content: [{ type: "text", text: result.text }],
        ...(result.isError ? { isError: true } : {}),
      });
    }
    default:
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `method not found: ${msg.method}` },
      };
  }
};

/** The tools and the thread each agent session answers, once the supervisor runs. */
export type AgentToolsHost = { deps: AgentToolsDeps; rootOf: (sessionId: string) => string | null };

/**
 * The tools' MCP endpoint, as streamable HTTP answering each POST with JSON. A call is taken only
 * with the token of a running supervisor agent session, whose thread every tool acts in.
 */
export const agentRoutes = (o: {
  sessionOfToken: (token: string) => string | null;
  host: () => AgentToolsHost | null;
}) =>
  new Hono()
    .post("/mcp", async (c) => {
      const host = o.host();
      if (host === null) return c.json({ error: "the supervisor isn't running" }, 503);
      const sessionId = o.sessionOfToken(bearer(c.req.header("authorization")));
      const root = sessionId === null ? null : host.rootOf(sessionId);
      if (root === null) return c.json({ error: "not a supervisor agent session's token" }, 401);
      const msg = rpcSchema.safeParse(await c.req.json().catch(() => null));
      if (!msg.success)
        return c.json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
          400,
        );
      const out = await answer(host.deps, root, msg.data);
      return out === null ? c.body(null, 202) : c.json(out);
    })
    // No server-to-client stream: the tools answer each call in its response.
    .get("/mcp", (c) => c.body(null, 405));
