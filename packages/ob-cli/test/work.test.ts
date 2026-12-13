import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWork, listWork, main, renderWorkList, startWork, workForSession } from "../src/index.js";
import {
  abandonWork, addDesign, addPr, block, openWorktree, repoStateDir, setCriteria, setRequirements, setStage, setTaskState, setTasks, unblock,
  verifyCriterion, type Moment,
} from "../src/work.js";
import { callTool, reply, replyToLine, TOOLS } from "../src/work-mcp.js";
import { thisMachine } from "../src/work.js";

const state = () => mkdtempSync(join(tmpdir(), "ob-state-"));
const T0 = new Date("2026-12-01T10:00:00Z");
const T1 = new Date("2026-12-01T11:00:00Z");
const T2 = new Date("2026-12-01T12:00:00Z");
/** A refusal's message, or "" when the call went through. */
const refused = (f: () => unknown) => { try { f(); return ""; } catch (e) { return (e as Error).message; } };

describe("a build's work record", () => {
  it("starts at understanding, empty, with the session that started it", () => {
    const s = state();
    const rec = startWork("GH-912", s, T0, "a");
    expect(rec).toEqual({
      id: "2026-12-01-build-gh-912", machine: thisMachine(), sessions: ["a"], ticket: "GH-912", stage: "understanding", requirements: "",
      designs: [], criteria: [], tasks: [], prs: [], blockers: [], issued: { criteria: 0, tasks: 0 }, updated_at: T0.toISOString(),
    });
    expect(JSON.parse(readFileSync(join(s, "work", `${rec.id}.json`), "utf8"))).toEqual(rec);
    expect(startWork(undefined, s, T0, "b").id).toBe("2026-12-01-build");
    expect(startWork(undefined, s, T0, "c").id).toBe("2026-12-01-build-2");
  });

  it("starts a setup's record with kind setup and its own id, and keeps a build's record without a kind (GH-1153)", () => {
    const s = state();
    const setup = startWork(undefined, s, T0, "a", "setup");
    expect(setup).toMatchObject({ id: "2026-12-01-setup", kind: "setup", stage: "understanding" });
    expect(JSON.parse(readFileSync(join(s, "work", `${setup.id}.json`), "utf8")).kind).toBe("setup");
    expect(listWork(s, true).find((r) => r.id === setup.id)?.kind).toBe("setup");
    expect("kind" in startWork(undefined, s, T0, "b")).toBe(false);
    expect(refused(() => startWork(undefined, s, T0, "c", "party"))).toContain("kind");
  });

  it("returns the build a session already has in flight instead of starting another, and starts anew once it ended", () => {
    const s = state();
    const first = startWork("GH-1", s, T0, "a");
    expect(startWork("GH-2", s, T1, "a").id).toBe(first.id);
    setStage("delivered", { state: s, now: T1, session: "a" });
    expect(startWork("GH-2", s, T2, "a").id).not.toBe(first.id);
  });

  it("records each moment of a build on the calling session's build, stamping the time", () => {
    const s = state();
    const { id } = startWork(undefined, s, T0, "a");
    const m: Moment = { state: s, now: T1, session: "a" };
    expect(setStage("setting_criteria", m)).toBe("setting_criteria");
    expect(setRequirements("Totals print with two decimals", m)).toBe("Totals print with two decimals");
    expect(setCriteria(["12.5 prints as 12.50", "Totals fit one line"], m)).toEqual([{ id: "C1", text: "12.5 prints as 12.50" }, { id: "C2", text: "Totals fit one line" }]);
    expect(verifyCriterion("C2", "passed", m)).toEqual({ id: "C2", text: "Totals fit one line", status: "passed" });
    expect(addDesign("Receipts", "https://github.com/acme/shop/blob/b/docs/r.md", m)).toEqual({ title: "Receipts", url: "https://github.com/acme/shop/blob/b/docs/r.md" });
    expect(setTasks(["Format totals"], m)).toEqual([{ id: "T1", text: "Format totals" }]);
    expect(setTaskState("T1", "verifying", { ...m, now: T2 })).toEqual({ id: "T1", text: "Format totals", state: "verifying" });
    expect(addPr("https://github.com/acme/shop/pull/7", m)).toBe("https://github.com/acme/shop/pull/7");
    expect(getWork(id, s)).toMatchObject({
      stage: "setting_criteria", requirements: "Totals print with two decimals",
      criteria: [{ id: "C1", status: "pending" }, { id: "C2", status: "passed" }],
      designs: [{ title: "Receipts" }], tasks: [{ id: "T1", title: "Format totals", state: "verifying" }],
      prs: ["https://github.com/acme/shop/pull/7"], updated_at: T1.toISOString(),
    });
  });

  it("gives a replaced list new ids and refuses an id from the old one, listing the ids it has (teeth)", () => {
    const s = state();
    startWork(undefined, s, T0, "a");
    const m: Moment = { state: s, now: T1, session: "a" };
    setCriteria(["a", "b"], m);
    verifyCriterion("C1", "passed", m);
    expect(setCriteria(["a", "c"], m)).toEqual([{ id: "C3", text: "a" }, { id: "C4", text: "c" }]);
    expect(refused(() => verifyCriterion("C1", "passed", m))).toBe("no criterion C1 in this build; its criteria are: C3 (a), C4 (c)");
    expect(refused(() => setTaskState("T9", "done", m))).toBe("no task T9 in this build; its tasks are: none yet");
    setTasks(["x"], m);
    expect(setTasks(["y"], m)).toEqual([{ id: "T2", text: "y" }]);
  });

  it("refuses a value outside each moment's shape, and a call from a session with no build in flight", () => {
    const s = state();
    startWork(undefined, s, T0, "a");
    const m: Moment = { state: s, now: T1, session: "a" };
    expect(refused(() => setStage("abandoned", m))).toContain("stage must be one of understanding, setting_criteria");
    expect(refused(() => setStage("planning", m))).toContain("stage must be one of");
    expect(refused(() => setCriteria([], m))).toBe("criteria must be a list of one or more non-empty texts");
    expect(refused(() => setCriteria(["ok", " "], m))).toBe("criteria must be a list of one or more non-empty texts");
    setCriteria(["a"], m);
    expect(refused(() => verifyCriterion("C1", "pending", m))).toBe("result must be one of passed, failed, skipped_by_owner");
    expect(refused(() => addPr("https://github.com/acme/shop/issues/7", m))).toContain("must be a pull request's URL");
    expect(refused(() => addDesign("Receipts", "docs/r.md", m))).toContain("must be the design file's URL");
    expect(refused(() => setRequirements("x", { ...m, session: "nobody" }))).toBe("this session has no build in flight: call work_start first");
    setStage("delivered", m);
    expect(refused(() => addPr("https://github.com/acme/shop/pull/8", m))).toMatch(/^this session's build 2026-12-01-build is delivered, so it records nothing more$/);
  });

  it("opens a blocker once per need, clears it by id, and refuses a blocker that isn't open", () => {
    const s = state();
    const { id } = startWork(undefined, s, T0, "a");
    const m = (now: Date): Moment => ({ state: s, now, session: "a" });
    expect(block("Staging access", m(T0))).toEqual({ id: "B1", text: "Staging access" });
    expect(block("Staging access", m(T1))).toEqual({ id: "B1", text: "Staging access" });
    expect(block("A Slack token", m(T1))).toEqual({ id: "B2", text: "A Slack token" });
    expect(unblock("B1", m(T2))).toEqual({ id: "B1", text: "Staging access" });
    expect(refused(() => unblock("B1", m(T2)))).toBe("no open blocker B1 in this build; its open blockers are: B2 (A Slack token)");
    expect(getWork(id, s).blockers).toEqual([
      { id: "B1", needs: "Staging access", opened_at: T0.toISOString(), cleared_at: T2.toISOString() },
      { id: "B2", needs: "A Slack token", opened_at: T1.toISOString(), cleared_at: null },
    ]);
    expect(block("Staging access", m(T2))).toEqual({ id: "B3", text: "Staging access" });
  });

  it("keeps a blocker's why beside the actions that clear it", () => {
    const s = state();
    const { id } = startWork(undefined, s, T0, "a");
    const why = "The live proof runs a builder in that account, and the default profile has no access";
    expect(block("Run aws sso login --profile pixie", { state: s, now: T0, session: "a" }, why)).toEqual({ id: "B1", text: "Run aws sso login --profile pixie" });
    expect(getWork(id, s).blockers).toEqual([
      { id: "B1", needs: "Run aws sso login --profile pixie", why, opened_at: T0.toISOString(), cleared_at: null },
    ]);
  });

  it("keeps a blocker's question with its options, for a question only the owner can answer (GH-1017, teeth)", () => {
    const s = state();
    const { id } = startWork(undefined, s, T0, "a");
    const question = { text: "Which AWS account hosts the builders?", options: ["pixie-dev", "pixie-prod"] };
    block("Pick the account the builders run in", { state: s, now: T0, session: "a" }, "Every proof needs a builder", question);
    expect(getWork(id, s).blockers[0]).toEqual({
      id: "B1",
      needs: "Pick the account the builders run in",
      why: "Every proof needs a builder",
      question,
      opened_at: T0.toISOString(),
      cleared_at: null,
    });
    for (const bad of [{ text: "Which?", options: [] }, { text: "", options: ["a"] }, { text: "Which?" }])
      expect(() => block("Pick", { state: s, now: T0, session: "a" }, "why", bad)).toThrow(/question/);
  });

  it("lists builds in flight, every record with all, the latest first, and skips a record an earlier ob wrote", () => {
    const s = state();
    const a = startWork("GH-1", s, T0, "a");
    const b = startWork("GH-2", s, T1, "b");
    abandonWork(a.id, s, T2);
    writeFileSync(join(s, "work", "old.json"), JSON.stringify({ id: "old", kind: "fix", phase: "started", status: "active", prs: [], updated_at: "2026-12-01T13:00:00.000Z" }));
    writeFileSync(join(s, "work", "cut.json"), JSON.stringify({ id: "cut", stage: "building", sessions: ["c"] }));
    expect(listWork(s).map((r) => r.id)).toEqual([b.id]);
    expect(listWork(s, true).map((r) => r.id)).toEqual([a.id, b.id]);
    expect(getWork(a.id, s).stage).toBe("abandoned");
    expect(workForSession("b", s)?.id).toBe(b.id);
    expect(workForSession("a", s)).toBeUndefined();
    expect(() => getWork("old", s)).toThrow(/no work record old/);
    expect(() => getWork("cut", s)).toThrow(/no work record cut/);
  });

  it("renders a build's stage and progress in one line each", () => {
    const s = state();
    const { id } = startWork("GH-9", s, T0, "a");
    const m: Moment = { state: s, now: T1, session: "a" };
    setStage("building", m);
    setTasks(["a", "b"], m);
    setTaskState("T1", "done", m);
    setCriteria(["c", "d"], m);
    verifyCriterion("C1", "passed", m);
    addPr("https://github.com/acme/shop/pull/7", m);
    block("x", m);
    expect(renderWorkList([getWork(id, s)])).toBe(`${id}  building  ticket: GH-9\n    tasks 1/2 done, criteria 1/2 passed, 1 PRs, 1 blocker open`);
    expect(renderWorkList([])).toBe("no work in flight");
  });
});

describe("ob work", () => {
  const saved = { home: process.env.OB_STATE_HOME, session: process.env.CLAUDE_CODE_SESSION_ID };
  beforeEach(() => { process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-cli-state-")); process.env.CLAUDE_CODE_SESSION_ID = "cli"; });
  afterEach(() => {
    if (saved.home === undefined) delete process.env.OB_STATE_HOME; else process.env.OB_STATE_HOME = saved.home;
    if (saved.session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved.session;
  });
  const run = (...argv: string[]) => {
    const out: string[] = []; const err: string[] = [];
    const code = main(argv, { out: (x) => out.push(x), err: (x) => err.push(x) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("starts, gets, lists and abandons a build's record", () => {
    const started = JSON.parse(run("work", "start", "--ticket", "GH-5").out) as { id: string; sessions: string[] };
    expect(started.sessions).toEqual(["cli"]);
    expect(JSON.parse(run("work", "get", started.id).out)).toMatchObject({ stage: "understanding", ticket: "GH-5" });
    expect(JSON.parse(run("work", "list", "--json", "--all").out)).toEqual([getWork(started.id, repoStateDir())]);
    expect(run("work", "list").out).toContain(`${started.id}  understanding  ticket: GH-5`);
    expect(run("work", "abandon", started.id)).toMatchObject({ code: 0, out: `${started.id}: abandoned` });
    expect(run("work", "list").out).toBe("no work in flight");
  });

  it("prints the build in flight a session id belongs to, and exits 1 when it has none (teeth)", () => {
    const { id } = JSON.parse(run("work", "start").out) as { id: string };
    expect(run("work", "session", "cli")).toMatchObject({ code: 0 });
    expect(JSON.parse(run("work", "session", "cli").out)).toMatchObject({ id, sessions: ["cli"] });
    expect(run("work", "session", "other")).toEqual({ code: 1, out: "", err: "" });
    expect(run("work", "session").code).toBe(64);
    run("work", "abandon", id);
    expect(run("work", "session", "cli").code).toBe(1);
  });

  it("opens and clears the supervisor's one blocker, leaving the build's own blockers alone (GH-38)", () => {
    const { id } = JSON.parse(run("work", "start").out) as { id: string };
    block("Merge #4", { state: repoStateDir(), session: "cli" });
    expect(run("work", "block", id)).toMatchObject({ code: 0, out: `${id}: B2 manual dive in needed` });
    expect(run("work", "block", id)).toMatchObject({ code: 0, out: `${id}: B2 manual dive in needed` });
    const open = getWork(id, repoStateDir()).blockers;
    expect(open.map((b) => [b.id, b.by, b.cleared_at])).toEqual([["B1", undefined, null], ["B2", "supervisor", null]]);
    expect(open[1]?.needs).toContain("Dive in");
    expect(run("work", "unblock", id)).toMatchObject({ code: 0, out: `${id}: B2 cleared` });
    expect(run("work", "unblock", id)).toMatchObject({ code: 0, out: `${id}: no supervisor blocker open` });
    const after = getWork(id, repoStateDir()).blockers;
    expect(after[0]?.cleared_at).toBeNull();
    expect(after[1]?.cleared_at).not.toBeNull();
    expect(run("work", "block", id)).toMatchObject({ code: 0, out: `${id}: B3 manual dive in needed` });
    expect(run("work", "block").code).toBe(64);
    expect(run("work", "unblock", "nope").code).toBe(1);
  });

  it("refuses the commands it no longer has", () => {
    const { id } = JSON.parse(run("work", "start").out) as { id: string };
    expect(run("work", "set", id, "stage", '"building"').code).toBe(64);
    expect(run("work", "task", id, "open", "5.9").code).toBe(64);
    expect(run("work", "new", "build", "x").code).toBe(64);
    expect(run("work", "abandon", "nope").code).toBe(1);
    expect(run("work", "abandon", id).code).toBe(0);
    expect(run("work", "abandon", id)).toMatchObject({ code: 1, err: `ob: build ${id} is already abandoned` });
  });
});

describe("the work MCP server", () => {
  const saved = { home: process.env.OB_STATE_HOME, session: process.env.CLAUDE_CODE_SESSION_ID };
  beforeEach(() => { process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-mcp-state-")); process.env.CLAUDE_CODE_SESSION_ID = "mcp"; });
  afterEach(() => {
    if (saved.home === undefined) delete process.env.OB_STATE_HOME; else process.env.OB_STATE_HOME = saved.home;
    if (saved.session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved.session;
  });
  const body = (r: ReturnType<typeof callTool>): unknown => JSON.parse(r.content[0]!.text);

  it("answers initialize and lists one tool for each moment of a build", () => {
    expect(reply({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).toMatchObject({ result: { capabilities: { tools: {} }, serverInfo: { name: "ob-work" } } });
    expect((reply({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toEqual([
      "work_start", "work_stage", "work_requirements", "work_criteria", "work_verified", "work_design", "work_tasks", "work_task", "work_pr", "work_block", "work_unblock",
    ]);
    expect(reply({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    expect(TOOLS.find((t) => t.name === "work_stage")!.inputSchema).toMatchObject({ required: ["stage"], properties: { stage: { enum: ["understanding", "setting_criteria", "designing", "planning_tasks", "building", "delivering", "delivered"] } } });
  });

  it("runs a build's moments for the session it runs in, returning each new item as an id and text pair", () => {
    expect(body(callTool("work_start", { ticket: "GH-7" }))).toMatchObject({ stage: "understanding", ticket: "GH-7" });
    expect(TOOLS.find((t) => t.name === "work_start")!.inputSchema).toMatchObject({ required: [], properties: { kind: { enum: ["build", "setup"] } } });
    expect(body(callTool("work_criteria", { criteria: ["12.5 prints as 12.50"] }))).toEqual({ criteria: [{ id: "C1", text: "12.5 prints as 12.50" }] });
    expect(body(callTool("work_tasks", { tasks: ["Format totals", "Fit the page"] }))).toEqual({ tasks: [{ id: "T1", text: "Format totals" }, { id: "T2", text: "Fit the page" }] });
    expect(TOOLS.find((t) => t.name === "work_block")!.inputSchema).toMatchObject({ required: ["actions", "why"], properties: { question: { type: "object" } } });
    expect(TOOLS.find((t) => t.name === "work_block")!.description).not.toContain("AskUserQuestion");
    expect((TOOLS.find((t) => t.name === "work_block")!.inputSchema as { properties: { actions: { description: string } } }).properties.actions.description).toContain("`! ob …`");
    expect(body(callTool("work_block", { actions: "Printer access", why: "The receipt proof prints a page" }))).toEqual({ id: "B1", text: "Printer access" });
    expect(body(callTool("work_verified", { criterion: "C1", result: "passed" }))).toEqual({ id: "C1", text: "12.5 prints as 12.50", status: "passed" });
    expect(body(callTool("work_stage", { stage: "building" }))).toEqual({ stage: "building" });
    // A resumed session, as after compaction, gets its ids back from work_start.
    expect(body(callTool("work_start", {}))).toMatchObject({
      stage: "building",
      criteria: [{ id: "C1", text: "12.5 prints as 12.50", status: "passed" }],
      tasks: [{ id: "T1", text: "Format totals", state: "pending" }, { id: "T2", text: "Fit the page", state: "pending" }],
      blockers: [{ id: "B1", text: "Printer access" }],
    });
    expect(body(callTool("work_block", { actions: "Pick a printer", why: "The proof prints", question: { text: "Which printer?", options: ["Lobby", "Office"] } }))).toEqual({ id: "B2", text: "Pick a printer" });
    const rec = getWork(String((workForSession("mcp") ?? { id: "" }).id));
    expect(rec.blockers[1]?.question).toEqual({ text: "Which printer?", options: ["Lobby", "Office"] });
    expect(rec).toMatchObject({ ticket: "GH-7", stage: "building", sessions: ["mcp"], criteria: [{ status: "passed" }], blockers: [{ id: "B1", why: "The receipt proof prints a page", cleared_at: null }, { id: "B2" }] });
  });

  it("returns an error the agent can read for a wrong id, a bad value, an unknown tool, and no build in flight", () => {
    expect(callTool("work_stage", { stage: "building" })).toMatchObject({ isError: true, content: [{ text: "this session has no build in flight: call work_start first" }] });
    callTool("work_start", {});
    callTool("work_tasks", { tasks: ["a"] });
    expect(callTool("work_task", { task: "T7", state: "done" })).toMatchObject({ isError: true, content: [{ text: "no task T7 in this build; its tasks are: T1 (a)" }] });
    expect(callTool("work_task", { task: "T1", state: "pending" })).toMatchObject({ isError: true, content: [{ text: "state must be one of building, verifying, done" }] });
    expect(callTool("work_stop", {})).toMatchObject({ isError: true, content: [{ text: "no tool work_stop" }] });
  });

  it("starts a setup's record when work_start gets kind setup (GH-1153)", () => {
    expect(body(callTool("work_start", { kind: "setup" }))).toMatchObject({ stage: "understanding", kind: "setup" });
    expect(getWork(String((workForSession("mcp") ?? { id: "" }).id)).kind).toBe("setup");
  });

  it("answers a line that isn't JSON, or isn't an object, with a JSON-RPC error instead of failing", () => {
    expect(replyToLine("not json")).toMatchObject({ id: null, error: { code: -32700 } });
    expect(replyToLine("null")).toMatchObject({ id: null, error: { code: -32600 } });
    expect(replyToLine("[1]")).toMatchObject({ error: { code: -32600 } });
    expect(replyToLine("  ")).toBeUndefined();
    expect(replyToLine('{"jsonrpc":"2.0","id":3,"method":"ping"}')).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });
});

describe("the state directory", () => {
  it("prints the repo's state directory, the one its records use", () => {
    const savedHome = process.env.OB_STATE_HOME;
    process.env.OB_STATE_HOME = mkdtempSync(join(tmpdir(), "ob-cli-state-"));
    const out: string[] = [];
    main(["work", "dir"], { out: (x) => out.push(x), err: () => {} });
    expect(out[0]).toBe(repoStateDir());
    if (savedHome === undefined) delete process.env.OB_STATE_HOME; else process.env.OB_STATE_HOME = savedHome;
  });
});

describe("a build's worktree", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  /** A clone whose origin has dev and a main ahead of it, and whose profile names `trunk`. */
  function repo(trunk: string | undefined): string {
    const root = mkdtempSync(join(tmpdir(), "ob-wt-"));
    git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(root, "clone", "-q", "origin.git", "app");
    const app = join(root, "app");
    git(app, "config", "user.email", "t@example.com");
    git(app, "config", "user.name", "t");
    mkdirSync(join(app, ".ouroboros"));
    writeFileSync(join(app, ".ouroboros", "profile.yaml"), `schema_version: 8\n${trunk ? `source_control:\n  trunk: ${trunk}\n` : ""}`);
    git(app, "add", ".");
    git(app, "commit", "-q", "-m", "profile");
    git(app, "push", "-q", "origin", "HEAD:main", "HEAD:dev");
    git(app, "commit", "-q", "--allow-empty", "-m", "only on main");
    git(app, "push", "-q", "origin", "HEAD:main");
    return app;
  }

  it("creates the worktree and branch from origin/<trunk>, records them, and returns the same pair again", () => {
    const s = state();
    const app = repo("dev");
    const { id } = startWork(undefined, s, T0, "a");
    const m = { state: s, now: T1, session: "a", cwd: app };
    const wt = openWorktree(m);
    expect(wt).toEqual({ path: join(app, "..", `app-${id}`), branch: `ob/${id}` });
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(git(app, "rev-parse", "origin/dev"));
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`ob/${id}`);
    expect(getWork(id, s).worktree).toEqual(wt);
    expect(openWorktree(m)).toEqual(wt);
  });

  it("refuses with what is missing when the profile names no trunk or origin lacks it", () => {
    const s = state();
    startWork(undefined, s, T0, "a");
    expect(refused(() => openWorktree({ state: s, session: "a", cwd: repo(undefined) }))).toContain("source_control.trunk");
    expect(refused(() => openWorktree({ state: s, session: "a", cwd: repo("release") }))).toContain("origin has no branch release");
  });

  it("work_start returns a build's worktree, and a setup's record has none", () => {
    const app = repo("dev");
    const prev = { root: process.env.OB_PROFILE_ROOT, home: process.env.OB_STATE_HOME, session: process.env.CLAUDE_CODE_SESSION_ID };
    process.env.OB_PROFILE_ROOT = app;
    process.env.OB_STATE_HOME = state();
    try {
      process.env.CLAUDE_CODE_SESSION_ID = "build-session";
      const build = JSON.parse(callTool("work_start", {}).content[0]!.text);
      expect(build.worktree.branch).toBe(`ob/${build.id}`);
      process.env.CLAUDE_CODE_SESSION_ID = "setup-session";
      expect(JSON.parse(callTool("work_start", { kind: "setup" }).content[0]!.text).worktree).toBeUndefined();
    } finally {
      for (const [k, v] of [["OB_PROFILE_ROOT", prev.root], ["OB_STATE_HOME", prev.home], ["CLAUDE_CODE_SESSION_ID", prev.session]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});
