/**
 * ob's hooks (hooks/hooks.json): each reads the hook's JSON from stdin and returns an exit code: 0
 * lets the event through, 2 blocks it with the message on stderr; a hook that only advises prints its
 * advice on stdout and exits 0. Every unexpected failure allows, so a hook can never break a session.
 * Every hook but services does nothing outside a project set up for ob, or in a nested session.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { repoStateDir } from "./work.js";
import { recordsHome } from "./records.js";
import { practicesHook } from "./practices.js";
import { requirementsJudge } from "./session.js";
import { servicesHook } from "./services.js";
import { renderSync, syncSkills, templateFile } from "./skills.js";
import { checkProse } from "./prose-rules.js";
import { readerWords } from "./prose.js";
import { proseFingerprint } from "./prose-read.js";
import { segments, tokenize } from "./shell.js";
import { loadProfile } from "./profile.js";
import { claudeAbove, describePeak, heavyIn, limitsOf, obHome, readUsage, thisMachine, type Machine } from "./usage.js";

export interface HookResult { code: 0 | 2; stderr?: string; stdout?: string }
const allow: HookResult = { code: 0 };

type Payload = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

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

// ---- heavy work ------------------------------------------------------------------------------------

interface HeavyDeps { env?: NodeJS.ProcessEnv; machine?: Machine; start?: (command: string) => void }

/** Starts `ob usage watch` outside the session, to measure the Bash call the hook saw. */
function startWatch(command: string, cwd: string, env: NodeJS.ProcessEnv): void {
  const claude = claudeAbove();
  if (!claude) return;
  spawn(process.execPath, [process.argv[1]!, "usage", "watch"], { cwd, detached: true, stdio: "ignore", env: { ...env, OB_USAGE_COMMAND: command, OB_USAGE_CLAUDE: String(claude) } }).unref();
}

/**
 * The heavy hook, before each Bash call (docs/ob/gh-69-drop-queue-measure-usage.md on ob-records). When the engineer
 * chose to run heavy work in the remote environment, it stops an agent's first try in a session at a command
 * measured heavy on this machine, and recommends the environment; the same command again goes through. Every call
 * it lets through is measured. Inside the remote environment (OB_REMOTE_ENV) it does nothing.
 */
export function heavyHook(p: Payload, d: HeavyDeps = {}): HookResult {
  const env = d.env ?? process.env;
  const command = str(((p.tool_input ?? {}) as Payload).command);
  if (str(p.tool_name) !== "Bash" || !command.trim() || env.OB_REMOTE_ENV) return allow;
  const cwd = str(p.cwd) && existsSync(str(p.cwd)) ? str(p.cwd) : process.cwd();
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const stateDir = repoStateDir(cwd);
  const start = () => { (d.start ?? ((c) => startWatch(c, cwd, env)))(command); return allow; };
  if (loadProfile({ dir: join(root, ".ouroboros") }).values["heavy.place"] !== "pixie") return start();
  const home = obHome(env);
  const limits = limitsOf(d.machine ?? thisMachine(home), home);
  const usage = readUsage(stateDir);
  const hit = heavyIn(command, usage, limits);
  if (!hit) return start();
  let skills: string[] = [];
  try { skills = readdirSync(join(root, ".claude", "skills")).filter((n) => /^(check|run)-/.test(n)).sort(); } catch { /* none written */ }
  const said = `ob: \`${hit}\` peaked at ${describePeak(usage[hit]!)} on this machine, above one session's share of ${describePeak(limits)} (this machine's total over ${limits.maxSessions} sessions). The engineer chose to run heavy work in the remote environment: run it there, as the project's ${skills.length ? skills.join(", ") : "check- and run-"} skill${skills.length === 1 ? " says" : "s say"}. Running the same command again runs it here.`;
  const mark = join(stateDir, "hooks", "heavy", `${str(p.session_id)}_${createHash("sha256").update(hit).digest("hex").slice(0, 16)}`.replace(/[^A-Za-z0-9_./-]/g, "_"));
  if (!existsSync(mark)) {
    mkdirSync(dirname(mark), { recursive: true });
    writeFileSync(mark, "");
    return { code: 2, stderr: said };
  }
  start();
  return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: said } }) };
}

/**
 * The skills hook, on Edit, Write and MultiEdit (docs/ob/skill-templates.md on ob-records). Before an edit of a
 * rendered skill whose template exists, it refuses and names the template, since the next render would drop the
 * edit. After an edit of a template or of the profile, it renders the skills of the checkout holding the file and
 * says which changed; a skill it can't render comes back to the agent as the hook's error.
 */
export function skillsHook(p: Payload): HookResult {
  const input = (p.tool_input ?? {}) as Payload;
  if (!str(input.file_path)) return allow;
  const file = resolve(str(p.cwd) || process.cwd(), str(input.file_path));
  const checkout = checkoutOf(dirname(file));
  if (!checkout || !existsSync(join(checkout, ".ouroboros", "profile.yaml"))) return allow;
  const rel = relative(checkout, file).split("\\").join("/");
  if (str(p.hook_event_name) === "PreToolUse") {
    const name = /^\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(rel)?.[1];
    if (!name || !existsSync(templateFile(checkout, name))) return allow;
    return { code: 2, stderr: `${rel} is rendered from its template, .ouroboros/skills/${name}/SKILL.md, and the next render would drop an edit made here. Make the edit in the template instead, naming each profile value as {{profile:<path>}}, such as {{profile:source_control.trunk}}, rather than copying it. ob renders this file after the template's edit.` };
  }
  if (!/^\.ouroboros\/skills\/[^/]+\/SKILL\.md$/.test(rel) && rel !== ".ouroboros/profile.yaml") return allow;
  let lines;
  try { lines = syncSkills({ dir: join(checkout, ".ouroboros") }); } catch (e) {
    return { code: 2, stderr: `ob could not render the project's skills: ${e instanceof Error ? e.message : String(e)}` };
  }
  const changed = lines.filter((l) => ["written", "updated", "adopted"].includes(l.status) && l.file.startsWith(".claude/")).map((l) => l.file);
  const said = changed.length ? `ob rendered ${changed.join(", ")} from ${changed.length > 1 ? "their templates" : "its template"}.` : "";
  const refused = lines.filter((l) => l.status === "refused");
  if (refused.length) return { code: 2, stderr: `${said ? `${said} ` : ""}ob could not render ${refused.map(renderSync).join("; ")}. Each keeps its old text until its template is fixed or the profile sets the value (ob profile set).` };
  return said ? { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: said } }) } : allow;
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
    if (name === "skills") return skillsHook(p);
    if (name === "heavy") return heavyHook(p);
  } catch {
    return allow;
  }
  return allow;
}
