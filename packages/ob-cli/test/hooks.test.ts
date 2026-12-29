import { afterEach, describe, expect, it } from "vitest";
import { beforeAll } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { main, repoStateDir, runHook } from "../src/index.js";
import { proseFingerprint } from "../src/prose-read.js";
import { ingestHook, logOwner, sessionLog } from "../src/hooks.js";
import { fixtureRepo, profileOf } from "./proof-repo.js";

describe("runHook", () => {
  it("allows on input that is not a JSON object", () => {
    expect(runHook("prose-guard", "not json").code).toBe(0);
    expect(runHook("prose-guard", "[1,2]").code).toBe(0);
    expect(runHook("unknown", "{}").code).toBe(0);
  });
});

describe("OB_HOOK_LOG", () => {
  it("logs each hook run with its event, and still decides the same way", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { runHook } = await import("../src/index.js");
    const log = join(mkdtempSync(join(tmpdir(), "ob-hooklog-")), "hooks.jsonl");
    process.env.OB_HOOK_LOG = log;
    try {
      const r = runHook("prose-guard", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } }));
      expect(r.code).toBe(0);
      expect(JSON.parse(readFileSync(log, "utf8").trim())).toMatchObject({ hook: "prose-guard", event: "PreToolUse", session: "s1" });
    } finally {
      delete process.env.OB_HOOK_LOG;
    }
  });
});

// ---- the proof gates (docs/ouroboros/implementation.md §14, §18) ------------------------------------

const REPO = join(import.meta.dirname, "../../..");

/** Runs `ob hook <name>` in `cwd` with the event on stdin and `env` set for the run. */
function hook(name: string, event: Record<string, unknown>, cwd: string, given: Record<string, string | undefined> = {}) {
  // Each hook reads the profile of the repository it runs in, named for the run.
  const env = { OB_PROFILE_DIR: profileOf(cwd), ...given };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const out: string[] = [];
  const err: string[] = [];
  const here = process.cwd();
  process.chdir(cwd);
  try {
    const code = main(["hook", name], { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => JSON.stringify({ cwd, ...event }) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.chdir(here);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/** The fixture repository with a committed-looking profile, so ob's hooks act there. */
function obRepo(): string {
  const root = fixtureRepo();
  mkdirSync(join(root, ".ouroboros"), { recursive: true });
  writeFileSync(join(root, ".ouroboros/profile.yaml"), "schema_version: 3\n");
  return root;
}

describe("the profile check of every ob hook", () => {
  it("does nothing outside a project set up for ob, or when OB_NESTED=1", () => {
    const send = { hook_event_name: "PreToolUse", session_id: "s", tool_name: "Bash", tool_input: { command: 'gh pr comment 1 --body "Shipped it — all green."' } };
    const state = { OB_STATE_HOME: mkdtempSync(join(tmpdir(), "ob-gate-state-")) };
    expect(hook("prose-guard", send, fixtureRepo(), state).code).toBe(0);
    const set = obRepo();
    expect(hook("prose-guard", send, set, { ...state, OB_NESTED: "1" }).code).toBe(0);
    expect(hook("prose-guard", send, set, state).code).toBe(2);
  });
});

describe("practices", () => {
  const text = () => readFileSync(join(REPO, "plugins/ouroboros/guidance/practices.md"), "utf8");
  const start = (event: string, source: string | undefined, cwd: string, env: Record<string, string | undefined> = {}) =>
    hook("practices", { hook_event_name: event, session_id: "s", ...(source ? { source } : {}) }, cwd, env);

  const core = () => { const s = readFileSync(join(REPO, "plugins/ouroboros/guidance/writing/standard.md"), "utf8"); return s.slice(s.indexOf("<!-- core -->") + 13, s.indexOf("<!-- /core -->")).trim(); };
  const context = (r: { out: string }) => JSON.parse(r.out).hookSpecificOutput.additionalContext as string;

  it("prints the practices and the reader's description as the session's additional context at start, resume, clear and compaction (teeth)", () => {
    const root = obRepo();
    for (const source of ["startup", "resume", "clear", "compact"]) {
      const r = start("SessionStart", source, root);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(context(r).startsWith(text())).toBe(true);
      expect(context(r)).toContain("The reader:\nThe project owner.");
      expect(context(r)).not.toContain("<!-- core -->");
    }
  });
  it("prints them, with the writing standard's core block, on a helper agent's first turn, which gets no output style", () => {
    const c = context(start("SubagentStart", undefined, obRepo()));
    expect(c.startsWith(text())).toBe(true);
    expect(core().split("\n").length).toBeGreaterThan(14);
    expect(c).toContain(core());
    expect(c).toContain("The reader:");
  });
  it("leaves the reader's corrections out, and cuts the description to stay under 8,000 characters", () => {
    const root = obRepo();
    writeFileSync(join(root, ".ouroboros/profile.local.yaml"), `schema_version: 3\ncommunication:\n  reader: "${"A reader who reads slowly. ".repeat(400)}"\n  reader_skips: [how the fix was found]\n`);
    const c = context(start("SubagentStart", undefined, root));
    expect(c.length).toBeLessThan(8000);
    expect(c).toContain(core());
    expect(c).not.toContain("how the fix was found");
  });
  it("prints nothing with OB_PRACTICES=off, outside a project set up for ob, or in a nested session", () => {
    expect(start("SessionStart", "startup", obRepo(), { OB_PRACTICES: "off" }).out).toBe("");
    expect(start("SessionStart", "startup", fixtureRepo()).out).toBe("");
    expect(start("SessionStart", "startup", obRepo(), { OB_NESTED: "1" }).out).toBe("");
  });
  it("stays under the 8,000 characters past which Claude Code shows a hook's output only as a preview", () => {
    expect(text().length).toBeGreaterThan(0);
    expect(context(start("SubagentStart", undefined, obRepo())).length).toBeLessThan(8000);
  });
  it("logs the hook input's source and what the hook printed", () => {
    const root = obRepo();
    const log = join(mkdtempSync(join(tmpdir(), "ob-hooklog-")), "hooks.jsonl");
    const r = start("SessionStart", "compact", root, { OB_HOOK_LOG: log });
    expect(JSON.parse(readFileSync(log, "utf8").trim())).toMatchObject({ hook: "practices", event: "SessionStart", source: "compact", session: "s", printed: r.out });
  });
});

describe("prose-guard", () => {
  let root: string;
  let state: string;
  beforeAll(() => {
    root = obRepo();
    state = mkdtempSync(join(tmpdir(), "ob-prose-guard-state-"));
  });
  let sessions = 0;
  const call = (tool_name: string, tool_input: Record<string, unknown>, session = `p${sessions++}`) =>
    hook("prose-guard", { hook_event_name: "PreToolUse", session_id: session, tool_name, tool_input }, root, { OB_STATE_HOME: state });
  const bash = (command: string, session?: string) => call("Bash", { command }, session);
  // About 90 words, clean of the rule check.
  const LONG = Array.from({ length: 9 }, (_, i) => `The cart total now prints with two decimals in case ${i + 1}, so twenty reads as twenty dollars.`).join(" ");
  const file = (text: string) => { const f = join(mkdtempSync(join(tmpdir(), "ob-prose-guard-")), "pr.md"); writeFileSync(f, text); return f; };

  it("refuses an unread description of 80 words or more once, with the advice, then lets the same command through (teeth)", () => {
    const f = file(LONG);
    const first = bash(`gh pr create --draft --title x --body-file ${f}`, "same");
    expect(first.code).toBe(2);
    expect(first.err).toContain("has not read");
    expect(first.err).toContain("Write the message to a file, run `ob prose read <file>`, and send it with `--body-file <file>`. Run the same command again to send it as it is.");
    const again = bash(`gh pr create --draft --title x --body-file ${f}`, "same");
    expect(again.code).toBe(0);
    expect(again.out).toContain("ob prose read");
  });

  it("lets a description through once the outside reader has a record of that exact text", () => {
    const text = `${LONG} Read.`;
    const fp = proseFingerprint(text);
    const saved = process.env.OB_STATE_HOME;
    process.env.OB_STATE_HOME = state;
    const reads = join(repoStateDir(root), "prose", "reads");
    if (saved === undefined) delete process.env.OB_STATE_HOME; else process.env.OB_STATE_HOME = saved;
    mkdirSync(reads, { recursive: true });
    writeFileSync(join(reads, `${fp}.json`), "{}");
    expect(bash(`gh pr comment 7 --body-file ${file(text)}`).code).toBe(0);
  });

  it("gives a short message the rule check only: a dash is refused, a clean line goes through", () => {
    expect(bash(`gh issue comment 3 --body 'The deploy finished — late.'`).code).toBe(2);
    expect(bash(`gh issue comment 3 --body 'The deploy finished late.'`).code).toBe(0);
  });

  it("counts a body it cannot resolve as an unread lasting message", () => {
    expect(bash("gh pr create --draft --title x --body \"$(cat pr.md)\"").code).toBe(2);
    expect(bash("gh pr comment 7 --body-file -").code).toBe(2);
  });

  it("drops heredoc bodies, so a file that only mentions a send is not one", () => {
    expect(bash("cat > notes.md <<'EOF'\nThen run gh pr create --body 'The deploy finished — late.'\nEOF").code).toBe(0);
  });

  it("reads gh api bodies: a field, a file and each comment of a review", () => {
    expect(bash("gh api -X PATCH repos/o/r/pulls/7 -f body='The deploy finished — late.'").code).toBe(2);
    expect(bash(`gh api repos/o/r/issues/7/comments -F body=@${file(LONG)}`).code).toBe(2);
    const review = file(JSON.stringify({ event: "COMMENT", body: "Two notes.", comments: [{ path: "a.ts", line: 1, body: "Bottom line: rename this." }] }));
    expect(bash(`gh api repos/o/r/pulls/7/reviews --input ${review}`).code).toBe(2);
    expect(bash("gh api repos/o/r/pulls/7").code).toBe(0);
  });

  it("checks a question's words with the rule check alone, however long", () => {
    expect(call("AskUserQuestion", { questions: [{ question: LONG, header: "Decimals", options: [{ label: "Two", description: "Always two decimals." }] }] }).code).toBe(0);
    expect(call("AskUserQuestion", { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "Bottom line: it is faster." }] }] }).code).toBe(2);
  });

  it("checks a Slack message and a GitHub tool's body", () => {
    expect(call("mcp__plugin_slack_slack__slack_send_message", { channel_id: "C1", text: LONG }).code).toBe(2);
    expect(call("mcp__github__create_pull_request", { title: "x", body: "The deploy finished — late.", draft: true }).code).toBe(2);
    expect(call("mcp__plugin_slack_slack__slack_read_channel", { channel_id: "C1" }).code).toBe(0);
  });

  it("does nothing outside a project set up for ob", () => {
    const bare = fixtureRepo();
    const r = hook("prose-guard", { hook_event_name: "PreToolUse", session_id: "x", tool_name: "Bash", tool_input: { command: "gh issue comment 3 --body 'A — B.'" } }, bare, { OB_STATE_HOME: state });
    expect(r.code).toBe(0);
  });
});



describe("ob hook ingest", () => {
  const setup = (graph: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "ob-ingest-hook-"));
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(join(dir, "a.txt"), "a\n");
    execFileSync("git", ["-C", dir, "add", "."]);
    execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "start"]);
    mkdirSync(join(dir, ".ouroboros"));
    writeFileSync(join(dir, ".ouroboros/profile.yaml"), "schema_version: 7\n");
    // A project's graph is set up once its records hold the ontology, which `ob context init` writes.
    if (graph) { mkdirSync(join(dir, "context")); writeFileSync(join(dir, "context/ontology.yaml"), "entities: {}\n"); }
    process.env.OB_STATE_HOME = join(dir, "home");
    const runs: string[][] = [];
    const said = (prompt: string) => logOwner({ hook_event_name: "UserPromptSubmit", prompt, session_id: "s-1", cwd: dir });
    const hook = () => ingestHook({ hook_event_name: "SessionEnd", session_id: "s-1", cwd: dir }, { stateDir: join(dir, "state"), start: (args) => runs.push(args) });
    const log = () => existsSync(sessionLog("s-1")) ? readFileSync(sessionLog("s-1"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { dir, runs, said, hook, log };
  };
  afterEach(() => { delete process.env.OB_STATE_HOME; });

  it("logs what the owner said, and the files the session changed when it ingests, with nothing from the transcript", () => {
    const s = setup(true);
    s.said("Keep totals in cents.");
    writeFileSync(join(s.dir, "a.txt"), "b\n");
    writeFileSync(join(s.dir, "new.txt"), "n\n");
    s.hook();
    expect(s.log()).toEqual([
      { head: expect.stringMatching(/^[0-9a-f]{40}$/) },
      { owner: "Keep totals in cents." },
      { files: expect.arrayContaining(["a.txt", "new.txt"]) },
    ]);
  });

  it("adds the files the session changed in another worktree of the repository that a command moved into (teeth)", () => {
    const s = setup(true);
    s.said("Keep totals in cents.");
    const tree = join(mkdtempSync(join(tmpdir(), "ob-ingest-tree-")), "w");
    execFileSync("git", ["-C", s.dir, "worktree", "add", "-q", tree, "-b", "w"]);
    // An unrelated repository the session also visits: its files are not this project's.
    const other = mkdtempSync(join(tmpdir(), "ob-ingest-other-"));
    execFileSync("git", ["init", "-q", other]);
    writeFileSync(join(other, "x.txt"), "x\n");
    const bash = (command: string) => runHook("prose-guard", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: "s-1", cwd: s.dir }));
    bash(`cd ${tree}/src && echo hi`);
    bash(`git -C ${tree} status; cd ${other} && ls`);
    writeFileSync(join(tree, "done.txt"), "d\n");
    execFileSync("git", ["-C", tree, "add", "done.txt"]);
    execFileSync("git", ["-C", tree, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "done"]);
    writeFileSync(join(tree, "a.txt"), "edited\n");
    writeFileSync(join(tree, "new.txt"), "n\n");
    s.hook();
    const files = s.log().at(-1).files;
    expect(files).toEqual(expect.arrayContaining(["done.txt", "a.txt", "new.txt"]));
    expect(files).not.toContain("x.txt");
  });

  it("starts ob context sync, and ob context ingest on the log's lines no earlier run read, and only on those", () => {
    const s = setup(true);
    s.said("first");
    s.hook();
    s.hook();
    s.said("second");
    s.hook();
    expect(s.runs).toEqual([
      ["context", "sync"],
      ["context", "ingest", sessionLog("s-1"), "--lines", "0:3", "--session", "s-1"],
      ["context", "sync"],
      ["context", "ingest", sessionLog("s-1"), "--lines", "3:5", "--session", "s-1"],
    ]);
  });

  it("logs nothing and starts nothing in a project with no context graph set up", () => {
    const s = setup(false);
    s.said("first");
    s.hook();
    expect(s.log()).toEqual([]);
    expect(s.runs).toEqual([]);
  });
});

describe("ob hook skills (docs/ob/skill-templates.md)", () => {
  const edit = (event: string, file: string) => ({ hook_event_name: event, tool_name: "Edit", tool_input: { file_path: file } });

  /** A repository set up for ob whose check-api skill is rendered from a template naming the trunk. */
  function rendered(): { root: string; tpl: string; out: string } {
    const root = fixtureRepo();
    mkdirSync(join(root, ".ouroboros/skills/check-api"), { recursive: true });
    writeFileSync(join(root, ".ouroboros/profile.yaml"), "schema_version: 9\nsource_control:\n  trunk: main\nunits:\n  api:\n    paths: ['api/**']\n");
    const tpl = join(root, ".ouroboros/skills/check-api/SKILL.md");
    writeFileSync(tpl, "---\nname: check-api\ndescription: Test api.\n---\nBranch from {{profile:source_control.trunk}}.\n");
    expect(hook("skills", edit("PostToolUse", tpl), root).code).toBe(0);
    return { root, tpl, out: join(root, ".claude/skills/check-api/SKILL.md") };
  }

  it("refuses an edit of a rendered skill whose template exists, naming the template, and allows other files", () => {
    const { root, out } = rendered();
    const r = hook("skills", edit("PreToolUse", out), root);
    expect(r.code).toBe(2);
    expect(r.err).toContain(".ouroboros/skills/check-api/SKILL.md");
    expect(r.err).toContain("{{profile:source_control.trunk}}");
    expect(hook("skills", edit("PreToolUse", join(root, ".claude/skills/other/SKILL.md")), root).code).toBe(0);
    expect(hook("skills", edit("PreToolUse", join(root, "README.md")), root).code).toBe(0);
  });

  it("renders after an edit of a template or the profile, and says which skill changed", () => {
    const { root, tpl, out } = rendered();
    writeFileSync(tpl, readFileSync(tpl, "utf8") + "Run the tests.\n");
    const r = hook("skills", edit("PostToolUse", tpl), root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).hookSpecificOutput.additionalContext).toBe("ob rendered .claude/skills/check-api/SKILL.md from its template.");
    expect(readFileSync(out, "utf8")).toBe("---\nname: check-api\ndescription: Test api.\n---\nBranch from main.\nRun the tests.\n");
    const profile = join(root, ".ouroboros/profile.yaml");
    writeFileSync(profile, readFileSync(profile, "utf8").replace("trunk: main", "trunk: dev"));
    expect(hook("skills", edit("PostToolUse", profile), root).code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("Branch from dev.");
  });

  it("returns a template it can't render to the agent as an error, and keeps the old skill", () => {
    const { root, tpl, out } = rendered();
    const before = readFileSync(out, "utf8");
    writeFileSync(tpl, readFileSync(tpl, "utf8") + "See {{profile:source_control.nope}}.\n");
    const r = hook("skills", edit("PostToolUse", tpl), root);
    expect(r.code).toBe(2);
    expect(r.err).toContain("refused  .claude/skills/check-api/SKILL.md");
    expect(r.err).toContain("{{profile:source_control.nope}}");
    expect(readFileSync(out, "utf8")).toBe(before);
  });
});
