// The check behind `ob context record`'s quotes: whether a person typed or answered the words in a session of
// the project, and whether the command center relay carried the owner's words to a session. Claude Code's
// session files are written under a test CLAUDE_CONFIG_DIR, with the shape Claude Code writes and made-up sentences.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { personSaid, relayedWords } from "../../src/graph/quotes.ts";

// ---- session files as Claude Code writes them ----------------------------------------------------

const S1 = "0f3c2a9e-5b1d-4c7a-9e21-6a0d3f4b8c12";
const S2 = "7a1e0c55-3d2f-4b6a-8c9d-0e1f2a3b4c5d";
const S3 = "8b2f1d66-4e3a-4c7b-9d0e-1f2a3b4c5d6e";
/** Claude Code's name for a project folder, stated here on its own: every character but a letter or a digit is a dash. */
const slug = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (n: number) => `2026-05-02T09:${String(10 + n).padStart(2, "0")}:44.118Z`;
type Entry = Record<string, unknown>;

/** What every user entry holds. `n` numbers the entry: its uuid and its time follow from it. */
const user = (n: number, content: unknown, more: Entry = {}): Entry => ({
  parentUuid: n > 1 ? uuid(n - 1) : null, isSidechain: false, promptId: uuid(900 + n), type: "user", message: { role: "user", content },
  uuid: uuid(n), timestamp: at(n), userType: "external", entrypoint: "cli", cwd: "/work/shop", sessionId: S1, version: "2.1.318", gitBranch: "main", ...more,
});
const turn = (n: number) => ({ turnPosition: { promptIndex: n, turnIndex: n } });
/** A prompt the person typed in the terminal. */
const typed = (n: number, text: string, more: Entry = {}) => user(n, text, { permissionMode: "auto", origin: { kind: "human" }, promptSource: "typed", turnOrigin: "human", ...turn(n), ...more });
/** A slash command that starts a turn, as the person typed it. */
const slash = (n: number, name: string, args: string) => user(n, `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`, { origin: { kind: "human" }, turnOrigin: "human", ...turn(n) });
/** A prompt a program submitted: the command center, or a headless run. */
const submitted = (n: number, text: string) => user(n, text, { entrypoint: "sdk-cli", permissionMode: "default", promptSource: "sdk", turnOrigin: "sdk", ...turn(n) });
/** A helper agent's report. */
const report = (n: number, text: string) => user(n, text, {
  isMeta: true, permissionMode: "auto", origin: { kind: "peer", from: "agent-a1b2", senderTaskId: "a1b2", name: "builder", body: text, handback: true, handbackReportText: text },
  promptSource: "system", queueSkipSlashCommands: true, turnOrigin: "peer", ...turn(n), queueSkipAttachments: true,
});
const notification = (n: number, text: string, marked = true) => user(n, `<task-notification>\n<task-id>t-17</task-id>\n<status>completed</status>\n<summary>${text}</summary>\n</task-notification>`, {
  permissionMode: "auto", origin: { kind: "task-notification", producer: "bash", runId: "r-17" }, promptSource: "system", ...(marked ? { turnOrigin: "task_notification", ...turn(n) } : {}), queueSkipAttachments: true,
});
const toolResult = (n: number, text: string) => user(n, [{ type: "tool_result", content: text, tool_use_id: `toolu_${n}` }], { toolUseResult: { stdout: text, stderr: "", interrupted: false, isImage: false, noOutputExpected: false }, sourceToolAssistantUUID: uuid(n - 1) });
const summary = (n: number, text: string, more: Entry = {}) => user(n, text, { isVisibleInTranscriptOnly: true, isCompactSummary: true, ...turn(n), ...more });
/** Text Claude Code adds as a user entry itself: a loaded skill, a hook's feedback. */
const added = (n: number, text: string, more: Entry = {}) => user(n, [{ type: "text", text }], { isMeta: true, ...more });
const localCommand = (n: number, name: string, args = "") => user(n, `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`);
const localOutput = (n: number, text: string) => user(n, `<local-command-stdout>${text}</local-command-stdout>`);
interface Asked { question: string; header: string; options: { label: string; description: string }[]; answer: string; multiSelect?: boolean }
/** The result of an answered question prompt: the questions with their options, and each answer under its question's text. */
const answered = (n: number, asked: Asked[]) => user(n, [{ type: "tool_result", content: `The person answered: ${asked.map((a) => `"${a.question}"="${a.answer}"`).join(", ")}.`, tool_use_id: `toolu_${n}` }], {
  toolUseResult: { questions: asked.map((a) => ({ question: a.question, header: a.header, options: a.options, multiSelect: a.multiSelect ?? false })), answers: Object.fromEntries(asked.map((a) => [a.question, a.answer])), annotations: {} },
  sourceToolAssistantUUID: uuid(n - 1),
});
/** A tool call the person refused, with what they typed in its place. */
const refused = (n: number, feedback: string | undefined, more: Entry = {}) => user(n, [{ type: "tool_result", content: `The tool call was refused.${feedback ? ` The person said:\n${feedback}` : ""}`, is_error: true, tool_use_id: `toolu_${n}` }], {
  toolUseResult: `Error: The tool call was refused.${feedback ? ` The person said:\n${feedback}` : ""}`, toolDenialKind: "user-rejected", ...(feedback ? { userFeedback: feedback, holdsPersonsWords: true } : {}), sourceToolAssistantUUID: uuid(n - 1), ...more,
});
const assistant = (n: number, text: string, calls: Entry[] = []): Entry => ({
  parentUuid: uuid(n - 1), isSidechain: false, type: "assistant", uuid: uuid(n), timestamp: at(n), sessionId: S1, version: "2.1.318",
  message: { role: "assistant", content: [{ type: "text", text }, ...calls.map((input, i) => ({ type: "tool_use", id: `toolu_${n}_${i}`, name: "Agent", input }))] },
});

/**
 * Writes one file per session into the folder Claude Code keeps for the checkout at `checkout`,
 * under a config folder of its own, and returns that config folder. A session's file last changed
 * `hours[id]` hours before the others.
 */
function keeps(checkout: string, sessions: Record<string, Entry[]>, opts: { config?: string; hours?: Record<string, number> } = {}): string {
  const config = opts.config ?? mkdtempSync(join(tmpdir(), "ob-claude-"));
  const dir = join(config, "projects", slug(realpathSync(checkout)));
  mkdirSync(dir, { recursive: true });
  for (const [id, entries] of Object.entries(sessions)) {
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const changed = new Date(Date.parse("2026-05-10T00:00:00Z") - (opts.hours?.[id] ?? 0) * 3_600_000);
    utimesSync(file, changed, changed);
  }
  return config;
}

// ---- the check ----------------------------------------------------------------------------------

const NOWHERE = mkdtempSync(join(tmpdir(), "ob-claude-none-"));
/** A folder of its own for the project, a git repository when `repo` says so. */
function project(repo = false): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ob-quotes-")));
  if (repo) {
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: root, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "start");
  }
  return root;
}
/** No test reads the sessions of the person running it: the config folder and the session of the caller are always the test's own. */
function said(root: string, quote: string, env: NodeJS.ProcessEnv = {}): boolean {
  const base: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: NOWHERE, HOME: NOWHERE };
  delete base.CLAUDE_CODE_SESSION_ID;
  return personSaid({ root, cwd: root, env: { ...base, ...env } }, quote);
}

const PROMPT = "Please keep it simple. The shelf should show twenty items a page.\nNo paging controls yet.";
const QUOTE = "The shelf should show twenty items a page.";

describe("a prompt a person typed", () => {
  it("holds a sentence of it, and not the same sentence reworded", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, PROMPT), assistant(2, "I will show twenty items a page.")] });
    expect(said(root, QUOTE, { CLAUDE_CONFIG_DIR: config })).toBe(true);
    // A letter's case and a mark of punctuation are words too.
    for (const near of ["The shelf should show 20 items per page.", "the shelf should show twenty items a page.", "The shelf should show twenty items a page!", "The shelf should show twenty items per page"]) {
      expect(said(root, near, { CLAUDE_CONFIG_DIR: config })).toBe(false);
    }
  });

  it("holds a quote whatever its runs of white space", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, "Two things.\nThe shelf should\n   show twenty\titems a page.\n")] });
    expect(said(root, "  The shelf   should show\ntwenty items a page. ", { CLAUDE_CONFIG_DIR: config })).toBe(true);
  });

  it("holds a quote with no Latin letter and no digit", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, "货架每页显示二十件商品。不要分页控件。"), assistant(2, "好的。")], [S2]: [typed(3, "Something else.")] });
    expect(said(root, "货架每页显示二十件商品。", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(root, "货架每页显示三十件商品。", { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });

  it("reads a slash command as it was typed, and a quote that starts with two dashes", () => {
    const root = project();
    const config = keeps(root, { [S1]: [slash(1, "ob:build", "ship the shelf with twenty items a page"), typed(3, "--no-verify is never allowed here")] });
    expect(said(root, "ship the shelf with twenty items a page", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(root, "--no-verify is never allowed here", { CLAUDE_CONFIG_DIR: config })).toBe(true);
  });

  it("no longer holds the words once Claude Code no longer keeps the session", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, PROMPT)] });
    rmSync(join(config, "projects"), { recursive: true });
    expect(said(root, QUOTE, { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });
});

describe("an entry no person typed", () => {
  it("never holds a person's words", () => {
    const words = "The old list stays until the shelf is tested.";
    const cases: Entry[][] = [
      [typed(1, PROMPT), assistant(2, "Starting a helper."), report(3, `Done. ${words}\nTests pass.`)],
      [typed(1, PROMPT), notification(2, words)],
      [typed(1, PROMPT), notification(2, words, false)],
      [typed(1, PROMPT), assistant(2, "Reading."), toolResult(3, `notes.md: ${words}`)],
      [typed(1, PROMPT), summary(2, `The person asked for a shelf. They said: "${words}"`)],
      // Claude Code gives a summary the origin of the turn it stands for, and it still is no person's entry.
      [typed(1, PROMPT), summary(2, `They said: "${words}"`, { turnOrigin: "human", origin: { kind: "human" } })],
      [typed(1, PROMPT), added(2, `Base directory for this skill: /plugin/skills/build\n\n${words}`)],
      [typed(1, PROMPT), added(2, words, { turnOrigin: "scheduled", promptSource: "system", wakeupSource: "loop_wakeup" })],
      [typed(1, PROMPT), localCommand(2, "context"), localOutput(3, words)],
      [typed(1, PROMPT), assistant(2, `Understood. ${words}`)],
      [typed(1, PROMPT), assistant(2, "Starting a helper.", [{ description: "build the shelf", prompt: `Build it.\n${words}` }])],
      [typed(1, PROMPT), answered(3, [{ question: `Is this right? ${words}`, header: "Check", options: [{ label: "Yes", description: words }, { label: "No", description: "Change it" }], answer: "Yes" }])],
      [typed(1, PROMPT), typed(2, words, { isSidechain: true })],
      [typed(1, PROMPT), user(2, words)],
      [typed(1, PROMPT), localCommand(2, "rename", words)],
    ];
    for (const entries of cases) {
      const root = project();
      expect(said(root, words, { CLAUDE_CONFIG_DIR: keeps(root, { [S1]: entries }) })).toBe(false);
    }
  });

  it("reads a file in which no entry holds a turnOrigin by what a person can have typed there", () => {
    const root = project();
    const words = "The old list stays until the shelf is tested.";
    const config = keeps(root, { [S1]: [
      user(1, PROMPT), added(2, `A hook said: ${words}`), summary(3, `Summary: ${words}`), toolResult(4, words), localOutput(5, words), notification(6, words, false),
      user(7, words, { isSidechain: true }), localCommand(8, "rename", "the shelf build"),
    ] });
    expect(said(root, QUOTE, { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(root, "/rename the shelf build", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(root, words, { CLAUDE_CONFIG_DIR: config })).toBe(false);
    // A prompt of a session that ran under a program is a program's there too.
    const ran = project();
    const kept = keeps(ran, { [S1]: [user(1, `Passed on: ${words}`, { entrypoint: "sdk-cli" })] });
    expect(said(ran, words, { CLAUDE_CONFIG_DIR: kept })).toBe(false);
    expect(said(ran, words, { CLAUDE_CONFIG_DIR: kept, CLAUDE_CODE_SESSION_ID: S1 })).toBe(true);
  });
});

describe("a prompt a program submitted", () => {
  const words = "Hide an item that has no price.";
  const sessions = { [S1]: [submitted(1, `From the owner in the project channel: ${words}`)] };

  it("holds a person's words only for a check that runs in that session", () => {
    const root = project();
    const config = keeps(root, sessions);
    expect(said(root, words, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: S1 })).toBe(true);
    expect(said(root, words, { CLAUDE_CONFIG_DIR: config })).toBe(false);
    expect(said(root, words, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: S2 })).toBe(false);
  });

  it("never holds them in a summary that keeps the origin of the prompt it stands for", () => {
    const root = project();
    const config = keeps(root, { [S1]: [summary(1, `The request was: ${words}`, { turnOrigin: "sdk" })] });
    expect(said(root, words, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: S1 })).toBe(false);
  });
});

describe("what a person typed when they refused a tool call", () => {
  const words = "Keep the old list until the new shelf is tested.";

  it("holds a sentence of it, but not of a refusal a program passed on, nor the words Claude Code puts around it", () => {
    const root = project();
    expect(said(root, words, { CLAUDE_CONFIG_DIR: keeps(root, { [S1]: [typed(1, PROMPT), assistant(2, "Removing the old list."), refused(3, `No. ${words}`)] }) })).toBe(true);
    const other = project();
    const config = keeps(other, { [S1]: [typed(1, PROMPT), refused(3, `No. ${words}`, { entrypoint: "sdk-cli" }), refused(5, undefined)] });
    expect(said(other, words, { CLAUDE_CONFIG_DIR: config })).toBe(false);
    expect(said(other, "The tool call was refused.", { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });
});

describe("the answer to a question prompt", () => {
  const size: Asked = {
    question: "How many items does a page of the shelf show?", header: "Page size",
    options: [{ label: "Twenty a page (Recommended)", description: "A screen and a half" }, { label: "Fifty a page", description: "Fewer clicks" }], answer: "Twenty a page (Recommended)",
  };
  const price: Asked = {
    question: "Should an item with no price show?", header: "No price",
    options: [{ label: "Show it greyed out", description: "The shopper sees it exists" }, { label: "Hide it", description: "Nothing without a price" }], answer: "Hide it until it has a price, then show it",
  };

  it("holds each answer, one the person typed among them, but not the question's words nor an option nobody chose", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, PROMPT), assistant(2, "Two questions."), answered(3, [size, price])] });
    expect(said(root, "Twenty a page (Recommended)", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(root, "until it has a price", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    for (const words of [size.question, "Fifty a page", "A screen and a half"]) expect(said(root, words, { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });
});

describe("the sessions it reads", () => {
  it("reads the sessions of the main checkout and of each worktree, from any of them, and no other project's", () => {
    const root = project(true);
    const tree = `${root}-tree`;
    execFileSync("git", ["worktree", "add", "-q", "-b", "side", tree], { cwd: root, stdio: "ignore" });
    const config = keeps(tree, { [S2]: [typed(1, PROMPT)] });
    keeps(root, { [S1]: [typed(3, "The shelf lists the stock.")] }, { config });
    expect(said(root, QUOTE, { CLAUDE_CONFIG_DIR: config })).toBe(true);
    expect(said(tree, "The shelf lists the stock.", { CLAUDE_CONFIG_DIR: config })).toBe(true);
    keeps(project(), { [S3]: [typed(1, "Only the other project said this.")] }, { config });
    expect(said(root, "Only the other project said this.", { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });

  it("reads no helper agent's file, and nothing that is not a session's file", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, "Something else.")] });
    const dir = join(config, "projects", slug(realpathSync(root)));
    // A helper agent's file holds the brief an agent wrote as a plain user entry, with no turnOrigin anywhere.
    mkdirSync(join(dir, S1, "subagents"), { recursive: true });
    writeFileSync(join(dir, S1, "subagents", "agent-a1b2.jsonl"), `${JSON.stringify(user(1, PROMPT, { isSidechain: true, agentId: "a1b2" }))}\n`);
    // Whatever a file of that folder holds, it is no session's file.
    writeFileSync(join(dir, S1, "subagents", "agent-c3d4.jsonl"), `${JSON.stringify(typed(1, PROMPT))}\n`);
    writeFileSync(join(dir, "notes.txt"), `${JSON.stringify(typed(1, PROMPT))}\n`);
    writeFileSync(join(dir, `${S2}.jsonl`), `not json\n\n{"type":"user"}\n${JSON.stringify({ type: "user", message: { role: "user", content: 7 }, turnOrigin: "human" })}\n`);
    expect(said(root, QUOTE, { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });
});

describe("an owner's message the command center relay carried", () => {
  const R1 = "5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f";
  const R2 = "6d5e4f3a-2b1c-4d0e-9f8a-7b6c5d4e3f2a";
  const message = "Keep the shelf to twenty items a page.\nAnd no paging controls yet.";
  const words = "Keep the shelf to twenty items a page.";
  /** The relay's prompt: the command center submits the owner's message between two lines of tags. */
  const relayPrompt = (n: number, text: string) => ({ ...submitted(n, `<owner-message>\n${text}\n</owner-message>`), cwd: "/relay", sessionId: R1 });
  /** The peer message the relay sends on: the session's own entry, with the owner's words in its body. */
  const peer = (n: number, body: string, name = "relay-73") => user(n, `Another Claude session sent a message:\n<cross-session-message from="uds:/run/user/1000/cc-socks/3278694.sock" from-name="${name}" from-mode="prompting">\n${body}\n</cross-session-message>`, {
    isMeta: true, origin: { kind: "peer", from: "uds:/run/user/1000/cc-socks/3278694.sock", verifiedPeerPid: 3278694, name, fromMode: "prompting", body }, promptSource: "system", turnOrigin: "peer", ...turn(n),
  });
  /** The relay's own folder under a state folder of the test's own, with its sessions kept under `config`. */
  function relay(config: string, sessions: Record<string, Entry[]>): string {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "ob-relay-state-")));
    const dir = join(config, "projects", slug(join(state, "relay")));
    mkdirSync(dir, { recursive: true });
    for (const [id, list] of Object.entries(sessions)) writeFileSync(join(dir, `${id}.jsonl`), `${list.map((e) => JSON.stringify(e)).join("\n")}\n`);
    return state;
  }
  const relayed = (root: string, env: NodeJS.ProcessEnv, session?: string) => relayedWords({ root, cwd: root, env: { ...process.env, CLAUDE_CODE_SESSION_ID: "", ...env } }, words, session);

  it("finds the relay's prompt that carried the words, in the named session or the one the check runs in", () => {
    const root = project();
    const config = keeps(root, { [S1]: [typed(1, "Build the shelf."), peer(5, message)] });
    const state = relay(config, { [R1]: [relayPrompt(4, message), assistant(5, "Passing it on.")] });
    const best = { session: R1, entry: uuid(4), at: Date.parse(at(4)), text: message, quote: words };
    expect(relayed(root, { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: state }, S1)).toEqual({ best });
    expect(relayed(root, { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: state, CLAUDE_CODE_SESSION_ID: S1 })).toEqual({ best });
  });

  it("takes the relay's prompt at or before the peer message, never a later one", () => {
    const root = project();
    const config = keeps(root, { [S1]: [peer(5, message)] });
    const state = relay(config, { [R1]: [relayPrompt(3, message)], [R2]: [{ ...relayPrompt(7, message), sessionId: R2 }] });
    expect(relayed(root, { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: state }, S1)).toMatchObject({ best: { session: R1, entry: uuid(3) } });
  });

  it("says why when the words are only in the peer message, in no relay's peer message, or no session is named", () => {
    const root = project();
    const config = keeps(root, { [S1]: [peer(5, message)] });
    const later = relay(config, { [R1]: [relayPrompt(4, "Something else entirely."), relayPrompt(8, message)] });
    expect(relayed(root, { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: later }, S1)).toMatchObject({ why: expect.stringMatching(/no prompt of the relay's sessions holds the quote/) });
    const none = realpathSync(mkdtempSync(join(tmpdir(), "ob-relay-state-")));
    expect(relayed(root, { CLAUDE_CONFIG_DIR: config, PIXIE_RELAY_STATE_DIR: none }, S1)).toMatchObject({ why: expect.stringMatching(/no prompt of the relay's sessions holds the quote/) });
    // A typed prompt, another peer's message and a relay's other message hold it, or nothing does.
    const other = project();
    const kept = keeps(other, { [S1]: [typed(1, message), peer(2, message, "builder"), peer(5, "Something else entirely.")] });
    const state = relay(kept, { [R1]: [relayPrompt(4, message)] });
    expect(relayed(other, { CLAUDE_CONFIG_DIR: kept, PIXIE_RELAY_STATE_DIR: state }, S1)).toMatchObject({ why: expect.stringMatching(/no peer message from the relay in session/) });
    expect(relayed(other, { CLAUDE_CONFIG_DIR: kept, PIXIE_RELAY_STATE_DIR: state }, S2)).toMatchObject({ why: expect.stringMatching(/keeps no session 7a1e0c55/) });
    expect(relayed(other, { CLAUDE_CONFIG_DIR: kept, PIXIE_RELAY_STATE_DIR: state })).toMatchObject({ why: expect.stringMatching(/names no session/) });
  });
});
