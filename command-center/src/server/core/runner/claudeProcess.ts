/* oxlint-disable no-restricted-imports */
/* Exception: a session is a child process with pipes, which the runner owns outside any Effect layer. */
import { type ChildProcess, spawn as nodeSpawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

/**
 * Variables a running Claude Code session sets for its children. When the service itself runs
 * inside a Claude Code session, passing these on would make each session a child session
 * (transcripts off, which breaks --resume) and leak the parent's messaging socket and token.
 * User configuration such as CLAUDE_CODE_USE_BEDROCK or ANTHROPIC_API_KEY is kept.
 */
const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "AI_AGENT",
  "CLAUDE_AGENT_SDK_VERSION",
  "MCP_CONNECTION_NONBLOCKING",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EMIT_STARTUP_TIMING",
  "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
  "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
  "CLAUDE_CODE_ENABLE_TASKS",
  "CC_API_URL",
  "CC_SESSION_TOKEN",
  "CC_PERMISSION_MODE",
  "CC_MODE_ANSWERS",
];

/** Slack tokens, under every name the launcher sets them; no session may read one (design §14). */
export const SLACK_TOKEN_VARS = [
  "SLACK_APP_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_CLI_XAPP",
  "SLACK_CLI_XOXB",
];

const STDERR_TAIL_BYTES = 4096;
const KILL_GRACE_MS = 5000;

/**
 * The service's environment minus a parent Claude Code session's variables and the Slack tokens,
 * with the claude.ai Artifact tools on. Under it lies the desktop session's environment, which a
 * session started in a terminal has and a service started at boot lacks (GH-1047): its display,
 * locale and the PATH folders the service's own PATH leaves out.
 */
export const sessionEnv = (
  env: NodeJS.ProcessEnv,
  desktop: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv => {
  // Claude Code switches Artifacts off by default for a `claude -p` stream session, which a
  // terminal session has (GH-639); a value the machine sets itself, an off included, is kept.
  const out: NodeJS.ProcessEnv = { CLAUDE_CODE_ARTIFACT: "1", ...desktop, ...env };
  const path = [env["PATH"], desktop["PATH"]].flatMap((p) => p?.split(":") ?? []);
  if (path.length > 0) out["PATH"] = [...new Set(path)].join(":");
  for (const key of [...PARENT_SESSION_VARS, ...SLACK_TOKEN_VARS]) delete out[key];
  // Nothing of the service's Slack side reaches a session, token or not (design §14).
  for (const key of Object.keys(out)) if (key.startsWith("SLACK_")) delete out[key];
  return out;
};

/** `systemctl --user show-environment`'s output as variables; a `$'...'` value is unquoted. */
export const parseUserManagerEnv = (text: string): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const value = line.slice(eq + 1);
    out[line.slice(0, eq)] =
      value.startsWith("$'") && value.endsWith("'")
        ? value
            .slice(2, -1)
            .replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c))
        : value;
  }
  return out;
};

/**
 * The desktop session's environment as systemd's user manager holds it now, read at each start so a
 * desktop sign-in after the service started still reaches a session; empty where there is no
 * user manager, such as on macOS or in a container.
 */
export const desktopEnv = (): NodeJS.ProcessEnv => {
  const r = spawnSync("systemctl", ["--user", "show-environment"], {
    encoding: "utf8",
    timeout: 2000,
  });
  return r.status === 0 ? parseUserManagerEnv(r.stdout) : {};
};

/** What the web app may set for a session, each passed as Claude Code's own flag. */
export type SessionFlags = {
  model?: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  disallowedTools?: readonly string[];
  settingSources?: readonly string[];
  effort?: string;
  maxBudgetUsd?: number;
  agent?: string;
  /** Inline JSON for --settings, such as a sandbox block. */
  settings?: string;
  /** Inline JSON for --mcp-config. */
  mcpConfig?: string;
  /** --strict-mcp-config: only the servers --mcp-config names. */
  strictMcpConfig?: boolean;
};

/** A flag and its value, or nothing for an unset or empty value. */
const flag = (name: string, value: string | undefined): string[] =>
  value === undefined || value === "" ? [] : [name, value];

/** `claude -p` in stream mode with the command center plugin (design §13.1). */
export const claudeArgs = (o: {
  pluginDir: string;
  /** Claude Code's permission mode name, passed through as given. */
  permissionMode?: string | undefined;
  resumeId?: string | undefined;
  newSessionId?: string | undefined;
  flags?: SessionFlags | undefined;
}): string[] => {
  const f = o.flags ?? {};
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--replay-user-messages",
    "--plugin-dir",
    o.pluginDir,
    // As an SDK host: Claude Code then offers AskUserQuestion, which the plugin answers (GH-437).
    "--permission-prompt-tool",
    "stdio",
    // A `-p` session has Claude in Chrome off unless asked, whatever the operator's settings say.
    "--chrome",
    ...flag("--permission-mode", o.permissionMode),
    ...flag("--model", f.model),
    ...flag("--system-prompt", f.systemPrompt),
    ...flag("--append-system-prompt", f.appendSystemPrompt),
    ...(f.disallowedTools !== undefined && f.disallowedTools.length > 0
      ? ["--disallowedTools", ...f.disallowedTools]
      : []),
    // An empty list stays a flag: no settings file is read, as for the supervisor agent (GH-1099).
    ...(f.settingSources === undefined ? [] : ["--setting-sources", f.settingSources.join(",")]),
    ...flag("--effort", f.effort),
    ...flag("--max-budget-usd", f.maxBudgetUsd?.toString()),
    ...flag("--agent", f.agent),
    ...flag("--settings", f.settings),
    ...flag("--mcp-config", f.mcpConfig),
    ...(f.strictMcpConfig === true ? ["--strict-mcp-config"] : []),
    ...(o.resumeId !== undefined ? ["--resume", o.resumeId] : flag("--session-id", o.newSessionId)),
  ];
};

/** One content block of a user message, as Claude Code's stream input takes it. */
export type UserContent = string | readonly object[];

export type ProcessExit = {
  code: number | null;
  signal: string | null;
  /** The last 4 KB of the process's error output. */
  stderrTail: string;
  /** Whether Claude Code reported the session started; a failed --resume exits before. */
  sawInit: boolean;
};

export type ProcessEvents = {
  /** Each line of the process's stream output, parsed. */
  message: [Record<string, unknown>];
  exit: [ProcessExit];
};

/** One `claude -p` process over pipes. */
export class ClaudeProcess extends EventEmitter<ProcessEvents> {
  private buffer = "";
  private stderrTail = "";
  private sawInit = false;
  private exited = false;
  private killTimer: NodeJS.Timeout | undefined;

  private readonly child: ChildProcess;

  constructor(child: ChildProcess) {
    super();
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => this.onStdout(data));
    child.stderr?.on("data", (data: string) => {
      this.stderrTail = (this.stderrTail + data).slice(-STDERR_TAIL_BYTES);
    });
    // A closed pipe (the process already gone) surfaces as an error on write; the exit reports it.
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      // A failed spawn (ENOENT, EACCES) has no exit event on every platform, so report one.
      this.stderrTail = `${this.stderrTail}\n${error.message}`.slice(-STDERR_TAIL_BYTES);
      this.finish(null, null);
    });
    child.on("close", (code, signal) => this.finish(code, signal));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.exited;
  }

  /** Writes one user message, which Claude Code takes as the next turn. */
  write(content: UserContent): void {
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    if (this.child.stdin?.writable === true) this.child.stdin.write(`${line}\n`);
  }

  /** Writes one control request, such as `set_model`, which Claude Code answers on its output. */
  control(request: Record<string, unknown>): void {
    const line = JSON.stringify({ type: "control_request", request_id: randomUUID(), request });
    if (this.child.stdin?.writable === true) this.child.stdin.write(`${line}\n`);
  }

  /** Ends the process now: SIGINT, then SIGTERM after 5 s. */
  kill(): void {
    if (this.exited) return;
    this.child.kill("SIGINT");
    this.killTimer ??= setTimeout(() => this.child.kill("SIGTERM"), KILL_GRACE_MS);
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    clearTimeout(this.killTimer);
    if (this.buffer.trim() !== "") this.onLine(this.buffer);
    this.emit("exit", { code, signal, stderrTail: this.stderrTail.trim(), sawInit: this.sawInit });
  }

  /**
   * The plugin answers every ask before Claude Code would prompt; one that still reaches the pipe,
   * such as an ask a permission mode leaves standing, is denied as a headless session's was (GH-437).
   */
  private denyPrompt(message: Record<string, unknown>): void {
    const request = message["request"];
    if (typeof request !== "object" || request === null || !("subtype" in request)) return;
    if (request.subtype !== "can_use_tool") return;
    const line = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message["request_id"],
        response: {
          behavior: "deny",
          message: "No answer: the command center asks only through its plugin",
        },
      },
    });
    if (this.child.stdin?.writable === true) this.child.stdin.write(`${line}\n`);
  }

  private onStdout(data: string): void {
    this.buffer += data;
    let at = this.buffer.indexOf("\n");
    while (at >= 0) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line.trim() !== "") this.onLine(line);
      at = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const message: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
    if (message["type"] === "system" && message["subtype"] === "init") this.sawInit = true;
    if (message["type"] === "control_request") this.denyPrompt(message);
    this.emit("message", message);
  }
}

/** What the runner uses of a process, so tests can stand a fake in for Claude Code. */
export type SessionProcess = {
  readonly pid: number | undefined;
  write(content: UserContent): void;
  /** A control request's body, such as `{ subtype: "set_model", model }`. */
  control(request: Record<string, unknown>): void;
  kill(): void;
  on(event: "message", listener: (message: Record<string, unknown>) => void): unknown;
  on(event: "exit", listener: (exit: ProcessExit) => void): unknown;
};

export type SpawnClaude = (o: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => SessionProcess;

/** Starts Claude Code as a plain child process over pipes. */
export const spawnClaude: SpawnClaude = ({ command, args, cwd, env }) =>
  new ClaudeProcess(
    // A group of its own, so the launcher or the next service can end it by `runner.pids` (§13.1).
    nodeSpawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    }),
  );
