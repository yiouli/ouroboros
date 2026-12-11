import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessState, headlessArgs, headlessEnv, main, proveAccess, proveHeadless, readProofFile, recordHash, type ProveInput } from "../src/index.js";

/**
 * A stand-in for `claude -p`: it reads the prompt the runner gives it, and for each `--inner`
 * command writes a result into the inner file itself, failing when the variable named by
 * OB_STUB_NEEDS is missing from its own environment. For each tool call the prompt asks for, it
 * prints the stream events a session would, with OB_STUB_TOOL_RESULT and OB_STUB_TOOL_ERROR.
 */
const STUB = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
if (process.env.OB_STUB_ARGS) writeFileSync(process.env.OB_STUB_ARGS, JSON.stringify(argv));
if (process.env.OB_STUB_ENV) writeFileSync(process.env.OB_STUB_ENV, JSON.stringify(process.env));
if (process.env.OB_STUB_HANG) { setTimeout(() => {}, 1e9); return; }
const prompt = argv[argv.indexOf("-p") + 1];
for (const m of prompt.matchAll(/access prove (\\w+) --inner (\\S+?)\`/g)) {
  const [, name, file] = m;
  const f = JSON.parse(readFileSync(file, "utf8"));
  const need = process.env.OB_STUB_NEEDS;
  const ok = !need || !!process.env[need];
  f.results[name] = { at: new Date().toISOString(), ok, ms: 5, detail: ok ? "level=info" : need + " is not set" };
  writeFileSync(file, JSON.stringify(f));
}
let id = 0;
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
for (const m of prompt.matchAll(/Call the tool \`([^\`]+)\` with exactly these arguments: (\\{.*\\})/g)) {
  const toolUseId = "toolu_" + ++id;
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: m[1], input: JSON.parse(m[2]) }] } });
  say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: process.env.OB_STUB_TOOL_ERROR === "1", content: [{ type: "text", text: process.env.OB_STUB_TOOL_RESULT ?? "ts=1 level=info" }] }] } });
}
say({ type: "result", subtype: "success", result: "done" });
`;

const NOW = new Date("2026-11-15T12:00:00Z");
const saved = { ...process.env };
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ob-headless-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "logs"), "#!/bin/sh\necho level=info\n");
  chmodSync(join(root, "bin", "logs"), 0o755);
  writeFileSync(join(root, "stub"), STUB);
  chmodSync(join(root, "stub"), 0o755);
  process.env.OB_ACCESS_HEADLESS_CMD = join(root, "stub");
});
afterEach(() => { process.env = { ...saved }; });

const input = (values: Record<string, unknown>, extra: Partial<ProveInput> = {}): ProveInput =>
  ({ root, stateDir: join(root, ".state"), values, unconfirmed: new Set(), now: NOW, part: "api", ...extra });
const logsUnit = (check: Record<string, unknown>) => ({ units: { api: { paths: ["api/**"], observe: { logs: { check } } } } });
const logs = logsUnit({ call: "./bin/logs", expect: "level=" });
const PLUGIN_CALL = 'mcp__plugin_datadog_datadog__search_datadog_logs {"query":"*","from":"now-5m"}';
const plugin = logsUnit({ call: PLUGIN_CALL, expect: "level=" });
const stateOf = (values: Record<string, unknown>) => accessState("logs", values, new Set(), readProofFile(join(root, ".state"), "logs", "api"), NOW, "api");

describe("the headless proof of a command", () => {
  it("proves a --try candidate absent from the profile, so the record is proven once it is written", () => {
    const tries = { "units.api.observe.logs.check.call": "./bin/logs", "units.api.observe.logs.check.expect": "level=" };
    expect(proveAccess("logs", input({}, { tries })).ok).toBe(true);
    const [o] = proveHeadless(["logs"], input({}, { tries }));
    expect(o).toMatchObject({ name: "logs", code: 0, ok: true });
    expect(stateOf(logs)).toBe("proven");
  });

  it("is desk only when a variable the proof needs reaches the desk and not a headless session", () => {
    process.env.ACME_TOKEN = "t";
    process.env.OB_STUB_NEEDS = "ACME_TOKEN";
    proveAccess("logs", input(logs));
    const [o] = proveHeadless(["logs"], input(logs));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o!.detail).toContain("ACME_TOKEN is not set");
    expect(stateOf(logs)).toBe("desk only");
  });

  it("fails every name when the session never ends, after the limit", () => {
    process.env.OB_STUB_HANG = "1";
    process.env.OB_ACCESS_HEADLESS_TIMEOUT_MS = "1500";
    proveAccess("logs", input(logs));
    const [o] = proveHeadless(["logs"], input(logs));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o!.detail).toMatch(/did not end within/);
    expect(stateOf(logs)).toBe("desk only");
  });

  it("leaves the environment out, since it has no headless half", () => {
    expect(proveHeadless(["environment"], input({ units: { api: { paths: ["**"], run: { launch: "true" } } } }))[0]).toMatchObject({ code: 2 });
  });
});

describe("a tool server's tool", () => {
  it("is proven when the session's stream holds the tool's result, stored as both results", () => {
    const o = proveAccess("logs", input(plugin));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    const file = readProofFile(join(root, ".state"), "logs", "api")!;
    expect(file.record).toBe(recordHash("logs", plugin, "api"));
    expect(file.desk?.ok && file.headless?.ok).toBe(true);
    expect(stateOf(plugin)).toBe("proven");
  });

  it("is failing when the tool's result is an error", () => {
    process.env.OB_STUB_TOOL_ERROR = "1";
    process.env.OB_STUB_TOOL_RESULT = "401 Unauthorized";
    const o = proveAccess("logs", input(plugin));
    expect(o).toMatchObject({ code: 1, ok: false });
    expect(o.detail).toContain("401 Unauthorized");
    expect(stateOf(plugin)).toBe("failing");
  });

  it("refuses a call whose tool is not a tool server's, so a profile can never widen what the session may run", () => {
    process.env.OB_STUB_ARGS = join(root, "args.json");
    for (const call of ['Bash {"command":"id"}', 'Write {"file_path":"/x"}', "mcp__x {}"]) {
      const o = proveAccess("logs", input(logsUnit({ call, expect: "" })));
      expect(o, call).toMatchObject({ ok: false });
      expect(o.detail).toMatch(/runs commands or changes files|not a tool server's tool/);
    }
    expect(() => readFileSync(join(root, "args.json"))).toThrow();
  });

  it("is failing when the result doesn't match what the check expects", () => {
    process.env.OB_STUB_TOOL_RESULT = "no rows";
    expect(proveAccess("logs", input(plugin)).ok).toBe(false);
  });
});

describe("one of Claude Code's own tools", () => {
  const artifact = { "docs.check.call": 'Artifact {"action":"list","limit":1}', "docs.check.expect": "" };

  it("is proven through the session, which has the artifact tools on and may call that tool", () => {
    process.env.OB_STUB_ARGS = join(root, "args.json");
    process.env.OB_STUB_ENV = join(root, "env.json");
    process.env.OB_STUB_TOOL_RESULT = "1 artifact";
    const o = proveAccess("docs", input(artifact));
    expect(o, o.detail).toMatchObject({ code: 0, ok: true });
    expect(JSON.parse(readFileSync(join(root, "env.json"), "utf8")).CLAUDE_CODE_ARTIFACT).toBe("1");
    const args = JSON.parse(readFileSync(join(root, "args.json"), "utf8")) as string[];
    expect(args.slice(args.indexOf("--allowedTools") + 1)).toContain("Artifact");
    expect(accessState("docs", artifact, new Set(), readProofFile(join(root, ".state"), "docs"), NOW)).toBe("proven");
  });
});

describe("the session the runner starts", () => {
  it("lets the session run only the inner proofs and the named tools, without asking", () => {
    const args = headlessArgs("the prompt", ["mcp__plugin_datadog_datadog__search_datadog_logs"], "/opt/ob/bin/ob");
    expect(args.slice(0, 2)).toEqual(["-p", "the prompt"]);
    expect(args).toEqual(expect.arrayContaining(["--output-format", "stream-json", "--verbose", "--no-session-persistence"]));
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    const allowed = args.slice(args.indexOf("--allowedTools") + 1);
    expect(allowed).toEqual(["Bash(/opt/ob/bin/ob access prove * --inner *)", "mcp__plugin_datadog_datadog__search_datadog_logs"]);
  });

  it("starts with a login service's variables, never a parent session's, and keeps Claude Code's own config", () => {
    const env = headlessEnv({ HOME: "/h", PATH: "/bin", CLAUDE_CONFIG_DIR: "/h/.c", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", ANTHROPIC_API_KEY: "k", OB_STATE_HOME: "/s", LC_ALL: "C", ACME_TOKEN: "t", SLACK_BOT_TOKEN: "x" });
    expect(env).toEqual({ HOME: "/h", PATH: "/bin", CLAUDE_CONFIG_DIR: "/h/.c", ANTHROPIC_API_KEY: "k", OB_STATE_HOME: "/s", LC_ALL: "C" });
  });

  it("names the tools the proofs call and runs from the repo root", () => {
    process.env.OB_STUB_ARGS = join(root, "args.json");
    proveAccess("logs", input(plugin));
    const args = JSON.parse(readFileSync(join(root, "args.json"), "utf8")) as string[];
    expect(args).toContain("mcp__plugin_datadog_datadog__search_datadog_logs");
  });
});

describe("ob access prove --inner", () => {
  it("proves the check the inner file holds, never the profile's, and writes its result back", () => {
    const file = join(root, ".inner-test.json");
    writeFileSync(file, JSON.stringify({ names: { logs: { call: "./bin/logs", expect: "level=" } }, results: {} }));
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(main(["access", "prove", "logs", "--inner", file], { out: () => {}, err: () => {} })).toBe(0);
    } finally { process.chdir(cwd); }
    const back = JSON.parse(readFileSync(file, "utf8")) as { results: Record<string, { ok: boolean; detail: string }> };
    expect(back.results.logs).toMatchObject({ ok: true, detail: "level=info" });
  });
});
