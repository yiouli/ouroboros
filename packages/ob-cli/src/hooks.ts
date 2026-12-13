/**
 * ob's hooks (hooks/hooks.json): each reads the hook's JSON from stdin and returns an exit code: 0
 * lets the event through, 2 blocks it with the message on stderr; a hook that only advises prints its
 * advice on stdout and exits 0. Every unexpected failure allows, so a hook can never break a session.
 * Every hook but services does nothing outside a project set up for ob, or in a nested session.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { repoStateDir } from "./work.js";
import { recordsHome } from "./records.js";
import { practicesHook } from "./practices.js";
import { requirementsJudge } from "./session.js";
import { servicesHook } from "./services.js";
import { loadProfile } from "./profile.js";
import { queueHere, queueView, type QueueView } from "./queue.js";
import { checkProse } from "./prose-rules.js";
import { readerWords } from "./prose.js";
import { proseFingerprint } from "./prose-read.js";

export interface HookResult { code: 0 | 2; stderr?: string; stdout?: string }
const allow: HookResult = { code: 0 };

type Payload = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

// ---- reading a command -----------------------------------------------------------------------

const SEPARATORS = new Set(["&&", "||", "|", ";", "&", "\n"]);

/** Shell-aware tokens with separators kept as their own tokens. Throws on an unclosed quote. */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  const push = () => { if (has) out.push(cur); cur = ""; has = false; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === "'" || c === '"') {
      const end = cmd.indexOf(c, i + 1);
      if (end < 0) throw new Error("unclosed quote");
      cur += cmd.slice(i + 1, end);
      has = true;
      i = end;
    } else if (c === "\\" && i + 1 < cmd.length) { cur += cmd[++i]; has = true; }
    else if (c === "\n" || c === ";") { push(); out.push(c); }
    else if (c === "&" || c === "|") { push(); const two = cmd[i + 1] === c; out.push(two ? c + c : c); if (two) i++; }
    else if (/\s/.test(c)) push();
    else { cur += c; has = true; }
  }
  push();
  return out;
}

function* segments(tokens: string[]): Generator<string[]> {
  let cur: string[] = [];
  for (const t of tokens) { if (SEPARATORS.has(t)) { if (cur.length) yield cur; cur = []; } else cur.push(t); }
  if (cur.length) yield cur;
}


/** gh's flags that take a value, so a value is never read as a positional argument. */
const GH_VALUE_FLAGS = new Set([
  "-R", "--repo", "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-H", "--head", "-a", "--assignee",
  "-l", "--label", "-m", "--milestone", "-p", "--project", "-r", "--reviewer", "-T", "--template", "--match-head-commit",
  "--subject", "-A", "--author-email", "-X", "--method", "-f", "--raw-field", "--field", "--input", "-q", "--jq", "--json",
  "-H", "--header", "--hostname", "--cache",
]);

/** The value of a flag, given as `--flag value` or `--flag=value`. */
function flagValue(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    for (const n of names) {
      if (a === n) return args[i + 1];
      if (n.startsWith("--") && a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return undefined;
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("-")) { if (GH_VALUE_FLAGS.has(a)) i++; continue; }
    out.push(a);
  }
  return out;
}

const readText = (file: string | undefined, cwd: string): string | undefined => {
  if (!file || file === "-") return undefined;
  const abs = file.startsWith("/") ? file : join(cwd, file);
  try { return readFileSync(abs, "utf8"); } catch { return undefined; }
};

/** gh api's fields, `-f key=value` and `-F key=value` (whose `@file` value is the file's text). */
function apiFields(args: string[], cwd: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const typed = a === "-F" || a === "--field";
    if (!typed && a !== "-f" && a !== "--raw-field") continue;
    const m = /^([^=]+)=(.*)$/s.exec(args[i + 1] ?? "");
    if (!m) continue;
    fields[m[1]!] = typed && m[2]!.startsWith("@") ? (readText(m[2]!.slice(1), cwd) ?? m[2]!) : m[2]!;
  }
  return fields;
}

/** The arguments after `gh` when this segment runs gh, else undefined. */
function ghArgs(seg: string[]): string[] | undefined {
  let i = 0;
  while (i < seg.length && seg[i]!.includes("=") && !seg[i]!.startsWith("-")) i++;
  return seg[i]?.split("/").pop() === "gh" ? seg.slice(i + 1) : undefined;
}

// ---- prose-guard -----------------------------------------------------------------------------

/** What the guard says when it stops a message (docs/writing-style/implementation.md, "The send guard"). */
export const PROSE_GUARD_ADVICE = "Write the message to a file, run `ob prose read <file>`, and send it with `--body-file <file>`. Run the same command again to send it as it is.";
/** A message of this many words or more is a lasting one that needs a read; a shorter one gets the rule check only. */
export const READ_FROM_WORDS = 80;

/** One text a tool call sends to a person: its text, or `undefined` when the guard cannot resolve it. */
interface Sent { what: string; text: string | undefined; question?: boolean }

/** The command with every heredoc body taken out, so a file that only mentions a send is not one. */
export function dropHeredocs(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const ends = [...line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map((m) => m[2]!);
    for (const end of ends) {
      while (i + 1 < lines.length && lines[i + 1]!.replace(/^\t+/, "") !== end) i++;
      if (i + 1 < lines.length) i++;
    }
  }
  return out.join("\n");
}

const GH_SENDS: Record<string, string[]> = { pr: ["create", "edit", "comment", "review"], issue: ["create", "edit", "comment"] };
// A pull request, an issue, an issue's comments, a pull request's reviews, a review comment and its replies.
const SEND_PATH = /^\/?repos\/[^/]+\/[^/]+\/(?:pulls|issues)(?:\/\d+(?:\/(?:comments|reviews))?|\/comments\/\d+(?:\/replies)?)?\/?$|^\/?repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments\/\d+\/replies\/?$/;
const unresolved = (v: string | undefined) => v === undefined || /\$\(|`|\$\{?[A-Za-z_]/.test(v);

/** The texts one gh invocation sends to a person. */
function ghSends(args: string[], cwd: string, heredoc: boolean): Sent[] {
  const [group, cmd, ...rest] = args;
  if (group && GH_SENDS[group]?.includes(cmd ?? "")) {
    const what = `gh ${group} ${cmd}`;
    const body = flagValue(rest, "--body", "-b");
    if (body !== undefined) return [{ what, text: unresolved(body) ? undefined : body }];
    const file = flagValue(rest, "--body-file", "-F");
    if (file !== undefined) return [{ what, text: file === "-" || heredoc || unresolved(file) ? undefined : readText(file, cwd) }];
    return [];
  }
  if (group !== "api") return [];
  const rest2 = args.slice(1);
  const path = positionals(rest2)[0] ?? "";
  if (!SEND_PATH.test(path)) return [];
  const fields = apiFields(rest2, cwd);
  const inputFile = flagValue(rest2, "--input");
  let input: Record<string, unknown> = {};
  let inputUnread = false;
  if (inputFile !== undefined) {
    const t = inputFile === "-" || heredoc ? undefined : readText(inputFile, cwd);
    if (t === undefined) inputUnread = true;
    else try { input = JSON.parse(t) as Record<string, unknown>; } catch { inputUnread = true; }
  }
  const method = (flagValue(rest2, "-X", "--method") ?? (Object.keys(fields).length || inputFile !== undefined ? "POST" : "GET")).toUpperCase();
  if (method !== "POST" && method !== "PATCH") return [];
  const what = `gh api ${path}`;
  const out: Sent[] = [];
  const raw = rest2.find((a, i) => /^(?:-F|--field)$/.test(rest2[i - 1] ?? "") && a.startsWith("body=@"));
  if (raw) out.push({ what, text: unresolved(raw) || raw === "body=@-" ? undefined : readText(raw.slice(6), cwd) });
  else if (fields.body !== undefined) out.push({ what, text: unresolved(fields.body) ? undefined : fields.body });
  if (inputUnread) out.push({ what, text: undefined });
  if (typeof input.body === "string") out.push({ what, text: input.body });
  if (Array.isArray(input.comments)) for (const c of input.comments as { body?: unknown }[]) if (typeof c?.body === "string") out.push({ what: `${what}, a review comment`, text: c.body });
  return out;
}

/** The texts a tool call sends to a person: a Bash command's gh sends, a GitHub or Slack tool's text, a question's words. */
export function proseSends(tool: string, input: Payload, cwd: string): Sent[] {
  if (tool === "Bash") {
    const command = str(input.command);
    const heredoc = /<<-?\s*['"]?[A-Za-z_]/.test(command);
    const kept = dropHeredocs(command);
    let tokens: string[];
    try { tokens = tokenize(kept); } catch {
      return /\bgh\s+(?:pr|issue)\s+(?:create|edit|comment|review)\b|\bgh\s+api\b/.test(kept) ? [{ what: "a command the guard cannot read", text: undefined }] : [];
    }
    const out: Sent[] = [];
    for (const seg of segments(tokens)) { const a = ghArgs(seg); if (a) out.push(...ghSends(a, cwd, heredoc)); }
    return out;
  }
  if (tool === "AskUserQuestion") {
    const qs = Array.isArray(input.questions) ? (input.questions as Payload[]) : [];
    const parts = qs.flatMap((q) => [str(q.question), str(q.header), ...(Array.isArray(q.options) ? (q.options as Payload[]).flatMap((o) => [str(o.label), str(o.description)]) : [])]);
    return parts.filter(Boolean).map((text) => ({ what: "a question", text, question: true }));
  }
  if (/^mcp__/.test(tool) && /github/i.test(tool) && /(create|update|add).*(pull_request|issue|comment|review)/i.test(tool)) {
    const out: Sent[] = typeof input.body === "string" ? [{ what: tool, text: input.body }] : [];
    if (Array.isArray(input.comments)) for (const c of input.comments as { body?: unknown }[]) if (typeof c?.body === "string") out.push({ what: `${tool}, a review comment`, text: c.body });
    return out;
  }
  if (/^mcp__/.test(tool) && /slack/i.test(tool) && /(send_message|send_message_draft|schedule_message)$/.test(tool)) {
    const text = [input.text, input.message, input.markdown_text, input.content].find((v) => typeof v === "string") as string | undefined;
    return text ? [{ what: tool, text }] : [];
  }
  return [];
}

/**
 * The send guard: before a message goes to a person, ob's rule check on its text, and for a lasting
 * message of 80 words or more, a look for the outside reader's record of that exact text. The first
 * time a text fails in a session it is refused with the hits and the advice; the same text again
 * goes through with the same words as added context.
 */
export function proseGuard(p: Payload, stateDir = repoStateDir(str(p.cwd) || process.cwd())): HookResult {
  if (str(p.hook_event_name) && str(p.hook_event_name) !== "PreToolUse") return allow;
  const cwd = str(p.cwd) && existsSync(str(p.cwd)) ? str(p.cwd) : process.cwd();
  const input = (p.tool_input ?? {}) as Payload;
  const sends = proseSends(str(p.tool_name), input, cwd);
  if (!sends.length) return allow;
  let extra: Record<string, string> = {};
  try { extra = readerWords(); } catch { /* ob's own list alone */ }
  const problems: string[] = [];
  const prints: string[] = [];
  for (const s of sends) {
    if (s.text === undefined) {
      problems.push(`${s.what}: the guard cannot read this message's text (a command substitution, a variable, a heredoc or standard input), so it counts as a lasting message nobody read.`);
      prints.push(createHash("sha256").update(str(input.command) || JSON.stringify(input)).digest("hex"));
      continue;
    }
    const hits = checkProse(s.text, { extraWords: extra });
    const words = s.text.split(/\s+/).filter(Boolean).length;
    const fp = proseFingerprint(s.text);
    const unread = !s.question && words >= READ_FROM_WORDS && !existsSync(join(stateDir, "prose", "reads", `${fp}.json`));
    if (!hits.length && !unread) continue;
    for (const h of hits) problems.push(`${s.what}: line ${h.line}: ${h.rule}: ${h.message}`);
    if (unread) problems.push(`${s.what}: a message of ${words} words that the outside reader has not read.`);
    prints.push(fp);
  }
  if (!problems.length) return allow;
  const marks = join(stateDir, "hooks", "prose-guard");
  const mark = (fp: string) => join(marks, `${str(p.session_id)}_${fp}`.replace(/[^A-Za-z0-9_.-]/g, "_"));
  const fresh = prints.filter((fp) => !existsSync(mark(fp)));
  const said = ["ob's send guard:", ...problems, "", PROSE_GUARD_ADVICE].join("\n");
  if (fresh.length) {
    mkdirSync(marks, { recursive: true });
    for (const fp of fresh) writeFileSync(mark(fp), "");
    return { code: 2, stderr: said };
  }
  return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: said } }) };
}

/**
 * Whether a hook acts here: the repository holding `cwd` has `.ouroboros/profile.yaml`, and this is
 * not a session ob started for itself (OB_NESTED=1). Installing ob changes no other project.
 */
export function inObProject(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OB_NESTED) return false;
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return existsSync(join(root, ".ouroboros", "profile.yaml"));
  } catch {
    return false;
  }
}

/** Runs `ob <args>` in the background, so the session never waits for it. */
const startOb = (args: string[], cwd: string) => spawn(process.execPath, [process.argv[1]!, ...args], { cwd, detached: true, stdio: "ignore" }).unref();

/** The session's log, which ingestion reads: one JSON object a line (docs/project-context/resource-footprint.md). */
export const sessionLog = (session: string) => join(process.env.OB_STATE_HOME ?? join(homedir(), ".ouroboros"), "sessions", `${session.replace(/[^\w-]/g, "_")}.jsonl`);

/** Whether the project's graph is set up: its records hold the ontology, which `ob context init` writes. */
const graphSetUp = (cwd: string) => existsSync(join(recordsHome(cwd) ?? cwd, "context", "ontology.yaml"));

/**
 * UserPromptSubmit: adds what the owner said to the session's log. A session's first message starts the log with the
 * commit the session started on, when the project's graph is set up; the Stop hook adds the agent's reply at the
 * end of each turn to a log that exists.
 */
export function logOwner(p: Payload): void {
  const session = str(p.session_id);
  const prompt = str(p.prompt).trim();
  if (!session || !prompt) return;
  const cwd = str(p.cwd) || process.cwd();
  const log = sessionLog(session);
  if (!existsSync(log)) {
    if (!graphSetUp(cwd)) return;
    mkdirSync(dirname(log), { recursive: true });
    let head = "";
    try { head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { /* no commit yet */ }
    appendFileSync(log, JSON.stringify({ head }) + "\n");
  }
  appendFileSync(log, JSON.stringify({ owner: prompt }) + "\n");
}

const gitLines = (args: string[], cwd: string) => { try { return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().split("\n").filter(Boolean); } catch { return []; } };

/** The repository files changed since commit `head`, committed or not, and the new files git doesn't track yet. */
function changedSince(head: string, cwd: string): string[] {
  return [...(head ? gitLines(["diff", "--name-only", head], cwd) : []), ...gitLines(["ls-files", "--others", "--exclude-standard"], cwd)];
}

/** The files a worktree changed since `at`: committed since then, changed and not committed, and new. */
function changedOn(dir: string, at: number): string[] {
  return [
    ...gitLines(["log", `--since=@${Math.floor(at / 1000) - 60}`, "--name-only", "--format=", "HEAD"], dir),
    ...gitLines(["diff", "--name-only", "HEAD"], dir),
    ...gitLines(["ls-files", "--others", "--exclude-standard"], dir),
  ];
}

/** The worktrees of the repository a session moved into, each with when it first did, one a line. */
const worktreesOf = (session: string) => sessionLog(session).replace(/\.jsonl$/, ".worktrees");

/** The checkout or worktree at or above `path`: the first folder that holds a .git entry. */
function checkoutOf(path: string): string | undefined {
  for (let d = path; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** The repository's own git folder: a checkout's .git, or the one a worktree's .git file points into. */
function gitCommon(checkout: string): string {
  const git = join(checkout, ".git");
  try {
    const to = /^gitdir: (.+)$/m.exec(readFileSync(git, "utf8"))?.[1];
    if (to) return resolve(checkout, to.trim(), "../..");
  } catch { /* a folder: the checkout's own */ }
  return git;
}

/**
 * PreToolUse on Bash: notes each other worktree of the session's repository that a command moves into, with `cd` or
 * `git -C`, so the session's end can add the files changed there: ob's sessions work in worktrees of their own, which
 * a diff in the session's folder doesn't see. It reads only the file system, to stay cheap on every command.
 */
export function logWorktrees(p: Payload): void {
  const session = str(p.session_id);
  if (!session || str(p.tool_name) !== "Bash" || !existsSync(sessionLog(session))) return;
  const home = checkoutOf(str(p.cwd) || process.cwd());
  if (!home) return;
  const file = worktreesOf(session);
  let seen = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const [, dir] of str(((p.tool_input ?? {}) as Payload).command).matchAll(/(?:\bcd|\s-C)\s+["']?(\/[^\s"';&|)]+)/g)) {
    const at = checkoutOf(dir!);
    if (!at || at === home || seen.includes(`${at}\t`) || gitCommon(at) !== gitCommon(home)) continue;
    const line = `${at}\t${Date.now()}\n`;
    appendFileSync(file, line);
    seen += line;
  }
}

/**
 * SessionEnd and PreCompact: starts `ob context sync`, and `ob context ingest` on the lines of the session's log that
 * no earlier run read, which it keeps count of per session, after adding the files the session changed.
 */
export function ingestHook(p: Payload, d: { stateDir?: string; start?: (args: string[], cwd: string) => void } = {}): HookResult {
  const cwd = str(p.cwd) || process.cwd();
  const session = str(p.session_id);
  const log = session && sessionLog(session);
  if (!log || !existsSync(log)) return allow;
  const mark = join(d.stateDir ?? repoStateDir(cwd), "hooks", "ingest", session);
  const from = existsSync(mark) ? Number(readFileSync(mark, "utf8")) || 0 : 0;
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  if (lines.length <= from) return allow;
  let head = "";
  try { head = str((JSON.parse(lines[0]!) as Payload).head); } catch { /* not the log's first line */ }
  const worktrees = existsSync(worktreesOf(session)) ? readFileSync(worktreesOf(session), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
  const files = [...changedSince(head, cwd), ...worktrees.flatMap(([dir, at]) => changedOn(dir!, Number(at)))];
  appendFileSync(log, JSON.stringify({ files: [...new Set(files)] }) + "\n");
  const to = lines.length + 1;
  mkdirSync(dirname(mark), { recursive: true });
  writeFileSync(mark, String(to));
  const start = d.start ?? startOb;
  // No other process indexes the code, so each session's end also brings the graph up to date with it.
  start(["context", "sync"], cwd);
  start(["context", "ingest", log, "--lines", `${from}:${to}`, "--session", session], cwd);
  return allow;
}

// ---- the pull-request base ---------------------------------------------------------------------

/** One pull request a tool call opens or moves: its repository (owner/name) when the call names one, its base and its head. */
interface PrAsk { repo?: string; base?: string; head?: string; edit: boolean }

const PULLS_PATH = /^\/?repos\/([^/]+\/[^/]+)\/pulls(\/\d+)?\/?$/;

/** The pull requests a tool call opens, or moves onto a base. */
export function prAsks(tool: string, input: Payload): PrAsk[] {
  if (tool === "Bash") {
    let tokens: string[];
    try { tokens = tokenize(dropHeredocs(str(input.command))); } catch { return []; }
    const out: PrAsk[] = [];
    for (const seg of segments(tokens)) {
      const a = ghArgs(seg);
      if (!a) continue;
      const [group, cmd, ...rest] = a;
      const repo = flagValue(rest, "-R", "--repo");
      if (group === "pr" && cmd === "create") out.push({ repo, base: flagValue(rest, "--base", "-B"), head: flagValue(rest, "--head", "-H"), edit: false });
      else if (group === "pr" && cmd === "edit" && flagValue(rest, "--base", "-B") !== undefined) out.push({ repo, base: flagValue(rest, "--base", "-B"), edit: true });
      else if (group === "api") {
        const m = PULLS_PATH.exec(positionals(a.slice(1))[0] ?? "");
        const fields = apiFields(a.slice(1), "/");
        if (m && fields.base !== undefined) out.push({ repo: m[1], base: fields.base, head: fields.head, edit: m[2] !== undefined });
      }
    }
    return out;
  }
  if (/^mcp__/.test(tool) && /github/i.test(tool) && /(create|update).*pull_request/i.test(tool) && typeof input.base === "string") {
    const repo = typeof input.owner === "string" && typeof input.repo === "string" ? `${input.owner}/${input.repo}` : undefined;
    return [{ repo, base: input.base, head: typeof input.head === "string" ? input.head : undefined, edit: /update/i.test(tool) }];
  }
  return [];
}

/** The base of the open pull request whose head is `branch`, through gh, or undefined when there is none. */
function openPrBase(repo: string, branch: string): string | undefined {
  try {
    const out = execFileSync("gh", ["pr", "list", "-R", repo, "--head", branch, "--state", "open", "--json", "baseRefName", "--jq", ".[0].baseRefName"], { stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).toString().trim();
    return out || undefined;
  } catch { return undefined; }
}

const gitOut = (cwd: string, ...args: string[]) => { try { return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || undefined; } catch { return undefined; } };

/**
 * The pull-request base guard, before a tool call opens a pull request or moves one onto another base: it lets the
 * call through when the base is the profile's trunk, when the head is the trunk (a release), or when the base is the
 * head of an open pull request whose chain of bases reaches the trunk (a stack); it refuses any other base. A call
 * for another repository than the profile's passes.
 */
export function prBaseHook(p: Payload, d: { stackBase?: (repo: string, branch: string) => string | undefined } = {}): HookResult {
  const asks = prAsks(str(p.tool_name), (p.tool_input ?? {}) as Payload);
  if (!asks.length) return allow;
  const cwd = str(p.cwd) && existsSync(str(p.cwd)) ? str(p.cwd) : process.cwd();
  const root = gitOut(cwd, "rev-parse", "--show-toplevel") ?? cwd;
  const values = loadProfile({ dir: join(root, ".ouroboros") }).values;
  const trunk = str(values["source_control.trunk"]);
  const repo = str(values["project.repo"]);
  if (!trunk) return allow;
  const stackBase = d.stackBase ?? openPrBase;
  const stacked = (branch: string) => {
    let b: string | undefined = branch;
    for (let i = 0; i < 10 && b; i++) { b = stackBase(repo, b); if (b === trunk) return true; }
    return false;
  };
  for (const ask of asks) {
    if (ask.repo && repo && ask.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const base = ask.base ?? gitOut(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "");
    const head = ask.edit ? ask.head : (ask.head ?? gitOut(cwd, "branch", "--show-current"));
    if (base === trunk || head === trunk || (base && repo && stacked(base))) continue;
    return {
      code: 2,
      stderr: `This project's trunk is ${trunk} (source_control.trunk in .ouroboros/profile.yaml), and this pull request's base is ${base ?? "the remote's default branch"}. ` +
        `Open it with --base ${trunk}. A base other than ${trunk} is allowed only for a stack, when it is the branch of an open pull request whose bases lead to ${trunk}, ` +
        `or for a release, a pull request from ${trunk} itself.`,
    };
  }
  return allow;
}

// ---- the queue ---------------------------------------------------------------------------------

const queued = (seg: string[]) => seg[0] !== undefined && basename(seg[0]) === "ob" && seg[1] === "queue" && seg[2] === "run";

/**
 * The queue hook, before each Bash call: on a machine whose command center holds the heavy-run queue, it refuses
 * a heavy command (one matching the profile's `queue.commands`) run without `ob queue run`, and a queued call in
 * the foreground while another request holds the queue, saying in each case what to run instead.
 */
export function queueHook(p: Payload, d: { env?: NodeJS.ProcessEnv; view?: () => QueueView } = {}): HookResult {
  const env = d.env ?? process.env;
  if (str(p.tool_name) !== "Bash" || !queueHere(env)) return allow;
  const input = (p.tool_input ?? {}) as Payload;
  const command = str(input.command);
  const cwd = str(p.cwd) && existsSync(str(p.cwd)) ? str(p.cwd) : process.cwd();
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const patterns = ((loadProfile({ dir: join(root, ".ouroboros") }).values["queue.commands"] ?? []) as string[]).map((c) => new RegExp(c));
  if (!patterns.length) return allow;

  const segs = [...segments(tokenize(command))];
  if (segs.some(queued)) {
    if (input.run_in_background === true) return allow;
    let view: QueueView;
    try { view = (d.view ?? (() => queueView(env)))(); } catch { return allow; }
    const h = view.holder;
    if (!h) return allow;
    const held = Math.max(0, Math.round((Date.now() - Date.parse(h.at)) / 1000));
    const more = view.waiting.length ? `, with ${view.waiting.length} more waiting` : "";
    return { code: 2, stderr: `The machine's queue of heavy runs is busy: ${h.label} holds it (pid ${h.pid}, ${held} s)${more}. In the foreground this call would sit idle until its turn. Make the same call with run_in_background: true. The command center starts the command when its turn comes, Claude Code tells you when it ends, with its output, and you can keep working meanwhile.` };
  }

  for (const seg of segs) {
    const hit = patterns.map((re) => seg.join(" ").match(re)).find((m) => m);
    if (!hit) continue;
    const wrapped = segs.length > 1 ? `bash -c '${command.replaceAll("'", `'\\''`)}'` : command;
    return { code: 2, stderr: `This command runs ${hit[0]} outside the machine's queue of heavy runs. Builds, test suites, environments and evals from parallel sessions take turns through the command center, so they don't run the machine out of memory. Run it through the queue: ob queue run --label "${hit[0]}" -- ${wrapped}. The command center answers approved or waiting, and the call runs the command when its turn comes.` };
  }
  return allow;
}

export function runHook(name: string, raw: string): HookResult {
  let p: Payload = {};
  try { const parsed = JSON.parse(raw) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) p = parsed as Payload; } catch { return allow; }
  const r = dispatch(name, p);
  // OB_HOOK_LOG names a file that gets one line per hook run, so a test can see which hooks a
  // session registered, when they fired, on what source, and what they printed.
  if (process.env.OB_HOOK_LOG) {
    const line = { hook: name, event: str(p.hook_event_name), source: str(p.source), session: str(p.session_id), at: new Date().toISOString(), printed: r.stdout ?? "" };
    try { appendFileSync(process.env.OB_HOOK_LOG, JSON.stringify(line) + "\n"); } catch { /* never block on logging */ }
  }
  return r;
}

function dispatch(name: string, p: Payload): HookResult {
  try {
    // envd and the command center belong to the machine, so their updater runs in every folder (GH-972).
    if (name === "services") return servicesHook();
    if (!inObProject(str(p.cwd) && existsSync(str(p.cwd)) ? str(p.cwd) : process.cwd())) return allow;
    if (name === "prose-guard") {
      try { logWorktrees(p); } catch { /* the guard still runs */ }
      return proseGuard(p);
    }
    if (name === "practices") return practicesHook(p);
    if (name === "requirements") { logOwner(p); return requirementsJudge(p); }
    if (name === "ingest") return ingestHook(p);
    if (name === "queue") return queueHook(p);
    if (name === "pr-base") return prBaseHook(p);
  } catch {
    return allow;
  }
  return allow;
}
