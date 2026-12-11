// This repository's extension of the catalog of cases (docs/ouroboros/implementation.md, sections 12.8
// and 19, increment 14): a Slack driver and a runner for a Claude Code session. The tests call the
// extension as the engine does, one word as its last argument and a JSON request on its standard
// input, against a fake Slack Web API and a fake `claude` on PATH, so no test posts in Slack or starts
// a model session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const REPO = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
const EXTENSION = join(REPO, "tests/ouroboros/verify/extension.mjs");
const scratch = (name) => mkdtempSync(join(tmpdir(), `ob-verify-${name}-`));

/** One call of a word, as the engine makes it: the answer, the exit code and the standard error. */
function call(word, request, { cwd = REPO, env = {} } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [EXTENSION, word], { cwd, env: { PATH: process.env.PATH, HOME: scratch("home"), ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => { stdout += b; });
    child.stderr.on("data", (b) => { stderr += b; });
    child.stdin.end(JSON.stringify(request));
    child.on("close", (code) => {
      let answer;
      try { answer = JSON.parse(stdout); } catch { answer = undefined; }
      done({ code, answer, stdout, stderr });
    });
  });
}

/** A file only its owner reads, as a credential must be. */
function secret(dir, name, text) {
  const file = join(dir, name);
  writeFileSync(file, text);
  chmodSync(file, 0o600);
  return file;
}

/** A project root whose shared profile names the test workspace, or none. */
function project(workspace) {
  const root = scratch("project");
  mkdirSync(join(root, ".ouroboros"));
  writeFileSync(join(root, ".ouroboros/profile.yaml"), `schema_version: 4\nproject:\n  name: shop\n${workspace ? `proof:\n  live:\n    slack_workspace: ${workspace}\n` : ""}`);
  return root;
}

describe("describe", () => {
  it("offers the claude-session runner and the slack driver, and needs the test workspace", async () => {
    const r = await call("describe", { protocol: 1 });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.answer.protocol, 1);
    assert.equal(r.answer.name, "pixie-swe");
    assert.deepEqual(r.answer.runners.map((x) => [x.name, x.block, x.modes]), [["claude-session", "run", ["agentic"]]]);
    assert.ok(r.answer.runners[0].fields.turns, "the runner says what its turns field holds");
    assert.deepEqual(r.answer.drivers.map((x) => [x.name, Object.keys(x.actions), Object.keys(x.observations)]), [["slack", ["post"], ["message"]]]);
    assert.deepEqual(r.answer.needs, ["setting:proof.live.slack_workspace"]);
  });
  it("answers an unknown word with a non-zero exit", async () => {
    const r = await call("teleport", {});
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /teleport/);
  });
});

// ---- the Slack driver ----------------------------------------------------------------------------

/** A fake Slack Web API: auth.test answers `team`, and posted messages are kept per channel. */
async function fakeSlack(team) {
  const calls = [];
  const messages = [];
  let seq = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (b) => { body += b; });
    req.on("end", () => {
      const method = req.url.replace(/^\/+/, "").split("?")[0];
      const args = Object.fromEntries(new URLSearchParams(body));
      calls.push({ method, auth: req.headers.authorization, args });
      const send = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== "Bearer xoxb-test") return send({ ok: false, error: "invalid_auth" });
      if (method === "auth.test") return send({ ok: true, team_id: team, user_id: "UBOT" });
      if (method === "chat.postMessage") {
        const ts = `${Math.floor(Date.now() / 1000)}.${String(++seq).padStart(6, "0")}`;
        messages.push({ channel: args.channel, text: args.text, ts, thread_ts: args.thread_ts, user: "UBOT" });
        return send({ ok: true, channel: args.channel, ts });
      }
      if (method === "conversations.history") return send({ ok: true, messages: messages.filter((m) => m.channel === args.channel && !m.thread_ts && Number(m.ts) >= Number(args.oldest ?? 0)).reverse() });
      if (method === "conversations.replies") return send({ ok: true, messages: messages.filter((m) => m.channel === args.channel && (m.ts === args.ts || m.thread_ts === args.ts) && Number(m.ts) >= Number(args.oldest ?? 0)) });
      return send({ ok: false, error: "unknown_method" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  after(() => server.close());
  return { api: `http://127.0.0.1:${server.address().port}`, calls, messages };
}

describe("the slack driver", () => {
  const since = new Date(Date.now() - 60_000).toISOString();

  it("posts in the test workspace, then sees the message it posted and not one never posted", async () => {
    const slack = await fakeSlack("T0TEST");
    const env = { PIXIE_VERIFY_SLACK_API: slack.api, PIXIE_VERIFY_SLACK_TOKEN_FILE: secret(scratch("token"), "slack", "xoxb-test\n") };
    const cwd = project("T0TEST");
    const posted = await call("act", { driver: "slack", call: { post: "hello from the case", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    assert.equal(posted.code, 0, posted.stderr);
    assert.equal(posted.answer.ok, true);
    assert.equal(posted.answer.value.channel, "C1");
    assert.match(posted.answer.value.ts, /^\d+\.\d+$/);
    assert.deepEqual(slack.messages.map((m) => [m.channel, m.text]), [["C1", "hello from the case"]]);

    const seen = await call("observe", { driver: "slack", call: { message: "from the case", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    assert.equal(seen.code, 0, seen.stderr);
    assert.equal(seen.answer.ok, true);
    assert.equal(seen.answer.value.ts, posted.answer.value.ts);

    const reply = await call("act", { driver: "slack", call: { post: "a reply", channel: "C1", thread: posted.answer.value.ts }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    assert.equal(reply.code, 0, reply.stderr);
    const inThread = await call("observe", { driver: "slack", call: { message: "/^a rep/", channel: "C1", thread: posted.answer.value.ts }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    assert.equal(inThread.answer.ok, true, inThread.stderr);

    const never = await call("observe", { driver: "slack", call: { message: "goodbye", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    assert.equal(never.code, 0, never.stderr);
    assert.equal(never.answer.ok, false);
    assert.match(never.answer.seen, /goodbye/);
  });

  it("reads only messages posted since the step began", async () => {
    const slack = await fakeSlack("T0TEST");
    const env = { PIXIE_VERIFY_SLACK_API: slack.api, PIXIE_VERIFY_SLACK_TOKEN_FILE: secret(scratch("token"), "slack", "xoxb-test\n") };
    const cwd = project("T0TEST");
    await call("act", { driver: "slack", call: { post: "old news", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd, env });
    const later = new Date(Date.now() + 60_000).toISOString();
    const r = await call("observe", { driver: "slack", call: { message: "old news", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since: later }, { cwd, env });
    assert.equal(r.answer.ok, false);
    assert.equal(slack.calls.find((c) => c.method === "conversations.history").args.oldest, String(Date.parse(later) / 1000));
  });

  it("refuses a token of another workspace before it posts anything", async () => {
    const slack = await fakeSlack("TREAL");
    const env = { PIXIE_VERIFY_SLACK_API: slack.api, PIXIE_VERIFY_SLACK_TOKEN_FILE: secret(scratch("token"), "slack", "xoxb-test\n") };
    const r = await call("act", { driver: "slack", call: { post: "hello", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd: project("T0TEST"), env });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /TREAL/);
    assert.match(r.stderr, /T0TEST/);
    assert.deepEqual(slack.calls.map((c) => c.method), ["auth.test"]);
    assert.doesNotMatch(r.stderr, /xoxb-test/, "the token never reaches the output");
  });

  it("refuses to run while the profile names no test workspace", async () => {
    const slack = await fakeSlack("T0TEST");
    const env = { PIXIE_VERIFY_SLACK_API: slack.api, PIXIE_VERIFY_SLACK_TOKEN_FILE: secret(scratch("token"), "slack", "xoxb-test\n") };
    const r = await call("act", { driver: "slack", call: { post: "hello", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd: project(), env });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /proof\.live\.slack_workspace/);
    assert.deepEqual(slack.calls, []);
  });

  it("refuses a token file others can read", async () => {
    const slack = await fakeSlack("T0TEST");
    const file = join(scratch("token"), "slack");
    writeFileSync(file, "xoxb-test\n");
    chmodSync(file, 0o644);
    const r = await call("act", { driver: "slack", call: { post: "hello", channel: "C1" }, target: {}, outDir: scratch("out"), vars: {}, since }, { cwd: project("T0TEST"), env: { PIXIE_VERIFY_SLACK_API: slack.api, PIXIE_VERIFY_SLACK_TOKEN_FILE: file } });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /0600/);
    assert.deepEqual(slack.calls, []);
  });
});

// ---- the Claude Code session runner --------------------------------------------------------------

/**
 * A fake `claude` on PATH: it records its arguments and environment, and answers each stream-json
 * user turn with an assistant message that calls the Skill tool and a result echoing the turn.
 */
function fakeClaude() {
  const dir = scratch("bin");
  const record = join(dir, "calls.jsonl");
  const file = join(dir, "claude");
  writeFileSync(file, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, config: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "system", subtype: "init", session_id: "s-1" });
let buf = "";
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const text = JSON.parse(line).message.content;
    out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "ob:help" } }] } });
    out({ type: "result", subtype: "success", result: "You said: " + text, session_id: "s-1" });
  }
});
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(file, 0o755);
  return { dir, calls: () => readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}

/** A session case as the engine hands it over. */
const sessionCase = (run) => ({ schema: "ouroboros/case@1", id: "help-answers", title: "help answers", component: "ouroboros", tier: "system", mode: "agentic", runner: "claude-session", run });

describe("the claude-session runner", () => {
  const plugin = () => { const d = scratch("plugin"); mkdirSync(join(d, "plugins/demo/.claude-plugin"), { recursive: true }); writeFileSync(join(d, "plugins/demo/.claude-plugin/plugin.json"), '{"name":"demo"}'); mkdirSync(join(d, "fixture")); writeFileSync(join(d, "fixture/README.md"), "a fixture\n"); return d; };

  it("drives a clean Claude Code with the plugin under test through each turn, and passes when every expectation holds", async () => {
    const claude = fakeClaude();
    const root = plugin();
    const outDir = scratch("out");
    const token = secret(scratch("token"), "claude", "sk-ant-oat-test\n");
    const r = await call("run", { runner: "claude-session", case: sessionCase({ plugin: "plugins/demo", fixture: "fixture", turns: ["what can ob do?", "and fix?"], expect: { final: "You said: and fix", skills: ["ob:help"] } }), target: { name: "worktree", kind: "worktree", root, urls: {} }, settings: {}, outDir, timeoutMs: 60_000 },
      { env: { PATH: `${claude.dir}:${process.env.PATH}`, PIXIE_VERIFY_CLAUDE_TOKEN_FILE: token } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.answer.verdict, "pass", JSON.stringify(r.answer));
    assert.deepEqual(r.answer.steps.map((s) => [s.id, s.role, s.status]), [["session", "action", "ok"], ["final", "expectation", "ok"], ["skill ob:help", "expectation", "ok"]]);
    const [first] = claude.calls();
    assert.ok(first.argv.includes("--plugin-dir") && first.argv[first.argv.indexOf("--plugin-dir") + 1] === join(root, "plugins/demo"), first.argv.join(" "));
    assert.ok(first.argv.includes("--strict-mcp-config"), "the session loads no MCP server of the machine's");
    assert.equal(first.token, "sk-ant-oat-test", "the session signs in with the test token, read at run time");
    assert.ok(first.config.startsWith(outDir), "the session's configuration lives in the run's folder");
    assert.ok(existsSync(join(first.cwd, "README.md")), "the fixture was copied into the session's folder");
    assert.deepEqual(r.answer.evidence.map((e) => e.kind).sort(), ["file", "log"]);
    for (const e of r.answer.evidence) assert.ok(existsSync(join(outDir, e.path)), e.path);
    assert.doesNotMatch(readFileSync(join(outDir, "session.log"), "utf8"), /sk-ant-oat-test/, "the token never reaches the evidence");
  });

  it("fails at the expectation that does not hold, with what it saw", async () => {
    const claude = fakeClaude();
    const r = await call("run", { runner: "claude-session", case: sessionCase({ plugin: "plugins/demo", turns: ["hello"], expect: { final: "/^Goodbye/", skills: ["ob:fix"] } }), target: { name: "worktree", kind: "worktree", root: plugin(), urls: {} }, settings: {}, outDir: scratch("out"), timeoutMs: 60_000 },
      { env: { PATH: `${claude.dir}:${process.env.PATH}`, PIXIE_VERIFY_CLAUDE_TOKEN_FILE: secret(scratch("token"), "claude", "t\n") } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.answer.verdict, "fail");
    assert.equal(r.answer.failedStep, "final");
    const final = r.answer.steps.find((s) => s.id === "final");
    assert.equal(final.status, "failed");
    assert.match(final.seen, /You said: hello/);
    assert.equal(r.answer.steps.find((s) => s.id === "skill ob:fix").status, "failed");
  });

  it("counts a skill named with or without its plugin's prefix as the one the session called", async () => {
    const claude = fakeClaude();
    const r = await call("run", { runner: "claude-session", case: sessionCase({ plugin: "plugins/demo", turns: ["hello"], expect: { skills: ["help", "ob:help"] } }), target: { name: "worktree", kind: "worktree", root: plugin(), urls: {} }, settings: {}, outDir: scratch("out"), timeoutMs: 60_000 },
      { env: { PATH: `${claude.dir}:${process.env.PATH}`, PIXIE_VERIFY_CLAUDE_TOKEN_FILE: secret(scratch("token"), "claude", "t\n") } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.answer.verdict, "pass", JSON.stringify(r.answer.steps));
  });

  it("gives error, and starts no session, when the machine has no test token", async () => {
    const claude = fakeClaude();
    const r = await call("run", { runner: "claude-session", case: sessionCase({ plugin: "plugins/demo", turns: ["hello"], expect: { final: "hello" } }), target: { name: "worktree", kind: "worktree", root: plugin(), urls: {} }, settings: {}, outDir: scratch("out"), timeoutMs: 60_000 },
      { env: { PATH: `${claude.dir}:${process.env.PATH}`, PIXIE_VERIFY_CLAUDE_TOKEN_FILE: join(scratch("token"), "absent") } });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /claude setup-token/);
    assert.ok(!existsSync(join(claude.dir, "calls.jsonl")), "no session started");
  });

  it("refuses a case with no turns", async () => {
    const r = await call("run", { runner: "claude-session", case: sessionCase({ turns: [] }), target: { name: "worktree", kind: "worktree", root: plugin(), urls: {} }, settings: {}, outDir: scratch("out"), timeoutMs: 60_000 });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /turns/);
  });
});
