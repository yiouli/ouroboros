/** I1 Agent tools (design §5.1): the only surface an agent sees. Each maps to one I2 method. */
import { tools as verifierTools } from "@pixie/verify";
import type { Method, Params } from "../protocol/ipc.js";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** Builds the IPC call from the tool arguments. `cwd` is the session's directory. */
  toCall(args: Record<string, any>, cwd: string): { method: Method; params: Params[Method] };
}

const env = { type: "string", description: "Env id or slug, from env_up or env_status." };
const call = <M extends Method>(method: M, params: Params[M]) => ({ method, params: params as Params[Method] });
const opt = <T>(k: string, v: T | undefined) => (v === undefined || v === null || v === "" ? {} : { [k]: v });

export const TOOLS: ToolDef[] = [
  {
    name: "env_up",
    description:
      "Bring up (or update) the full-stack environment for a worktree, running its current code including uncommitted edits. " +
      "Idempotent: with unchanged code it returns at once. Returns the env id, phase, URLs and whether it is behind. " +
      "Pass wait_seconds to wait for ready (with progress); otherwise poll env_status or call env_wait.",
    inputSchema: {
      type: "object",
      properties: {
        worktree: { type: "string", description: "Path inside the worktree. Default: this session's directory." },
        name: { type: "string", description: "For envs not tied to a worktree, e.g. nightly-e2e." },
        runtime: { type: "string", enum: ["local-compose", "ec2"] },
        project: { type: "string", description: "The project in envd's config, when several projects name this worktree's repo. Default: the worktree's own." },
        wait_seconds: { type: "number", maximum: 600 },
        services: {
          type: "array", items: { type: "string" },
          description: "Start only these compose services and what they depend on, when the task needs no others; a later env_up with another list changes it. Default: every service.",
        },
        public: {
          type: "boolean",
          description: "true gives the project's public routes their internet addresses; false takes them away. You may ask whenever you choose; " +
            "ask when verifying the work needs the env reached from the internet, such as a callback, a webhook or any other third-party connection. " +
            "Without it the env keeps what it had. Only in a project whose spec names a provider (x-env.public.provider); env_status says why a public route has no address.",
        },
        hold: {
          type: "string",
          description: "How long the env outlives this machine's last renewal, such as 2h or 3d (default 2h, at most the project's lifecycle.max_hold). " +
            "Once it runs out, the account's sweeper snapshots and deletes the env. A later env_up that names one changes it.",
        },
      },
    },
    toCall: (a, cwd) => call("env.up", { worktree: a.worktree ?? cwd, ...opt("name", a.name), ...opt("runtime", a.runtime), ...opt("project", a.project), ...opt("waitSeconds", a.wait_seconds), ...opt("hold", a.hold), ...(Array.isArray(a.services) && a.services.length ? { services: a.services } : {}), ...(typeof a.public === "boolean" ? { public: a.public } : {}) }),
  },
  {
    name: "env_wait",
    description: "Wait until an env is ready, sleeping or destroyed (or failed), up to timeout_seconds. Returns its status and recent job events.",
    inputSchema: { type: "object", properties: { env, until: { type: "string", enum: ["ready", "sleeping", "destroyed"] }, timeout_seconds: { type: "number", maximum: 3600 } }, required: ["env"] },
    toCall: (a) => call("env.wait", { env: a.env, until: a.until ?? "ready", timeoutSeconds: a.timeout_seconds ?? 600 }),
  },
  {
    name: "env_status",
    description:
      "Status of an env (default: this worktree's): phase, each service's state and health, URLs, deadlines, the tree it serves vs the worktree's, " +
      "`behind` (verify_run refuses while set), the last error, and needsHuman when only a person can fix it.",
    inputSchema: { type: "object", properties: { env } },
    toCall: (a, cwd) => call("env.status", a.env ? { env: a.env } : { worktree: cwd }),
  },
  {
    name: "env_logs",
    description: "Recent log lines of an env's services (secrets redacted). Filter with service, since (epoch ms), tail and grep.",
    inputSchema: { type: "object", properties: { env, service: { type: "string" }, since: { type: "number" }, tail: { type: "number", maximum: 2000 }, grep: { type: "string" } }, required: ["env", "service"] },
    toCall: (a) => call("env.logs", { env: a.env, service: a.service, ...opt("since", a.since), ...opt("tail", a.tail), ...opt("grep", a.grep) }),
  },
  {
    name: "env_exec",
    description: "Run a command inside one of the env's services. Returns exit code, stdout and stderr (capped, redacted).",
    inputSchema: { type: "object", properties: { env, service: { type: "string" }, argv: { type: "array", items: { type: "string" } }, timeout: { type: "number", description: "Seconds, default 120." } }, required: ["env", "service", "argv"] },
    toCall: (a) => call("env.exec", { env: a.env, service: a.service, argv: a.argv, ...opt("timeoutSeconds", a.timeout) }),
  },
  {
    name: "env_sql",
    description: "Run SQL in the env's Postgres. Read-only transaction unless write is true. Use it to check the end state a change should produce.",
    inputSchema: { type: "object", properties: { env, service: { type: "string" }, db: { type: "string" }, query: { type: "string" }, write: { type: "boolean" } }, required: ["env", "query"] },
    toCall: (a) => call("env.sql", { env: a.env, query: a.query, ...opt("service", a.service), ...opt("db", a.db), ...opt("write", a.write) }),
  },
  {
    name: "env_rebuild",
    description: "Force-rebuild the named services and restart the env on them.",
    inputSchema: { type: "object", properties: { env, services: { type: "array", items: { type: "string" } } }, required: ["env", "services"] },
    toCall: (a) => call("env.rebuild", { env: a.env, services: a.services }),
  },
  {
    name: "env_reset_data",
    description: "Reset the env's data to the post-seed state without rebuilding.",
    inputSchema: { type: "object", properties: { env }, required: ["env"] },
    toCall: (a) => call("env.resetData", { env: a.env }),
  },
  // The verifier's own tools (design §5.11): routed as the verifier.* method each names, their arguments passed on unread.
  ...verifierTools.map((t): ToolDef => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, toCall: (a) => call(t.method as Method, a as never) })),
  {
    name: "env_sleep",
    description: "Put an env to sleep. Data is kept; env_up wakes it.",
    inputSchema: { type: "object", properties: { env }, required: ["env"] },
    toCall: (a) => call("env.sleep", { env: a.env }),
  },
  {
    name: "env_down",
    description: "Destroy an env when the work is finished: containers, host and local files. The record is kept for audit.",
    inputSchema: { type: "object", properties: { env }, required: ["env"] },
    toCall: (a) => call("env.down", { env: a.env }),
  },
  {
    name: "env_extend",
    description: "Keep an env awake longer: pushes its idle deadline out by hours (default 4).",
    inputSchema: { type: "object", properties: { env, hours: { type: "number" } }, required: ["env"] },
    toCall: (a) => call("env.extend", { env: a.env, ...opt("hours", a.hours) }),
  },
  {
    name: "env_list",
    description: "The envs this session can see.",
    inputSchema: { type: "object", properties: {} },
    toCall: () => call("env.list", {}),
  },
];
