// The plugin-session driver against a fake stream-json claude: turns sent one at a time, the
// transcript summarized, a target run with samples and teeth, and the CLI over a tests root.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { drive, pluginCli, pluginTargets, runPluginTarget, summarize, type PluginScenario, type PluginTarget } from "../src/evals/plugin-session.js";

const FAKE = fileURLToPath(new URL("./fake-stream/claude", import.meta.url));
const PLUGIN = fileURLToPath(new URL("../../../plugins/ouroboros", import.meta.url));
const ANSWER_HOOK = fileURLToPath(new URL("../../../tests/ouroboros/lib/answer-questions.mjs", import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "ob-engine-ps-"));

describe("drive and summarize", () => {
  it("sends each turn after the previous result, and runs a turn's before() first", async () => {
    const seen: string[] = [];
    const { events, code } = await drive({ bin: FAKE, cwd: tmp(), turns: ["one", { text: "two", before: () => seen.push("before two") }], args: ["--plugin-dir", "/x"] });
    expect(code).toBe(0);
    const s = summarize(events);
    expect(s.texts).toEqual(["intact: turn 1 got one", "intact: turn 2 got two"]);
    expect(seen).toEqual(["before two"]);
    expect(s.skills).toEqual(["ob:help", "ob:help"]);
    expect(s.bash).toEqual(["echo turn 1", "echo turn 2"]);
    expect(s.toolResults).toEqual(["turn 1 ok", "turn 2 ok"]);
    expect(s.final).toBe("intact: turn 2 got two");
    expect(s.init?.subtype).toBe("init");
  });
  it("stamps each event with the milliseconds since the session started, as ms", async () => {
    const started = Date.now();
    const { events } = await drive({ bin: FAKE, cwd: tmp(), turns: ["one", "two"] });
    const took = Date.now() - started;
    expect(events.length).toBeGreaterThan(0);
    const ms = events.map((e) => e.ms as number);
    expect(ms.every((m) => typeof m === "number" && m >= 0 && m <= took)).toBe(true);
    expect(ms).toEqual([...ms].sort((a, b) => a - b));
  });
  it("says when a session ends before answering every turn, instead of dying on the closed pipe", async () => {
    const r = await drive({ bin: FAKE, cwd: tmp(), turns: ["one", "two", "three"], env: { ...process.env, FAKE_STREAM_EXIT_AFTER: "1" } });
    expect(summarize(r.events).texts).toEqual(["intact: turn 1 got one"]);
    expect(r.error).toMatch(/ended \(exit 3\) after answering 1 of 3 turns/);
  });
  it("says when the binary cannot start", async () => {
    const r = await drive({ bin: "/nonexistent/claude", cwd: tmp(), turns: ["one"] });
    expect(r.error).toMatch(/could not start \/nonexistent\/claude: .*ENOENT/);
  });
});

const target = (): PluginTarget => ({
  name: "fake",
  scenarios: [
    { id: "says-intact", setup: () => tmp(), turns: ["hello"], grade: (ctx) => ({ pass: /^intact/.test(ctx.final), detail: ctx.final }) },
    { id: "always", setup: () => tmp(), turns: ["hi"], grade: () => ({ pass: true }) },
  ],
  teeth: { mutate: (dir) => writeFileSync(join(dir, "BROKEN"), ""), mustFail: ["says-intact"] },
});

describe("runPluginTarget", () => {
  it("passes a target whose teeth copy fails, and runs teeth only on mustFail scenarios", async () => {
    const r = await runPluginTarget(target(), { plugin: PLUGIN, bin: FAKE, model: "m", samples: 2, parallel: 2 });
    expect(r.verdict).toBe("PASS");
    expect(r.teeth).toBe("TEETH");
    expect(r.conditions.treatment?.["says-intact"]?.passes).toBe(2);
    expect(Object.keys(r.conditions.teeth ?? {})).toEqual(["says-intact"]);
    expect(r.conditions.teeth?.["says-intact"]?.passes).toBe(0);
  });
  it("reports NO TEETH when the broken copy still passes", async () => {
    const t = target();
    t.teeth = { mutate: () => {}, mustFail: ["says-intact"] };
    const r = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1 });
    expect([r.verdict, r.teeth]).toEqual(["FAIL", "NO TEETH"]);
  });
  it("loads the plugin, its MCP config and the model into each session, and none of the user's own settings", async () => {
    const log = join(tmp(), "argv.log");
    process.env.FAKE_STREAM_ARGV_LOG = log;
    try { await runPluginTarget({ ...target(), teeth: undefined }, { plugin: PLUGIN, bin: FAKE, model: "the-model", samples: 1, parallel: 1 }); } finally { delete process.env.FAKE_STREAM_ARGV_LOG; }
    for (const l of readFileSync(log, "utf8").split("\n").filter(Boolean)) {
      expect(l).toContain(`--plugin-dir ${PLUGIN}`);
      expect(l).toMatch(/--strict-mcp-config --mcp-config \S+mcp\.json/);
      expect(l).toContain("--model the-model");
      expect(l).toContain("--setting-sources project,local");
    }
  });
  it("runs a plugin that has no ob of its own, with no MCP servers", async () => {
    const plugin = tmp();
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plain" }));
    const r = await runPluginTarget({ ...target(), teeth: undefined }, { plugin, bin: FAKE, model: "m", samples: 1, parallel: 1 });
    expect(r.verdict).toBe("PASS");
  });
  it("fails a sample whose session ends early with a clear detail, and still reports the run", async () => {
    const t: PluginTarget = { name: "early", scenarios: [{ id: "dies", setup: () => tmp(), turns: ["one", "two"], env: () => ({ FAKE_STREAM_EXIT_AFTER: "1" }), grade: () => ({ pass: true }) }] };
    const r = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 2, parallel: 2 });
    expect(r.verdict).toBe("FAIL");
    expect(r.conditions.treatment?.dies?.results.map((x) => x.detail)).toEqual([expect.stringMatching(/after answering 1 of 2 turns/), expect.stringMatching(/after answering 1 of 2 turns/)]);
  });
  it("gives a scenario that sets timeoutMs its own limit, and calls a sample void, not failed, when it runs out", async () => {
    const t: PluginTarget = { name: "slow", scenarios: [{ id: "short", setup: () => tmp(), turns: ["one"], timeoutMs: 300, env: () => ({ FAKE_STREAM_HANG: "1" }), grade: () => ({ pass: true }) }] };
    const r = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1 });
    const s = r.conditions.treatment?.short;
    // Void on its run and on its one run again alone: nothing graded, so no call either way.
    expect(s?.results.map((x) => [x.void, x.detail])).toEqual([["timeout", expect.stringMatching(/timed out after 300ms/)], ["timeout", expect.stringMatching(/timed out after 300ms/)]]);
    expect([s?.passes, s?.samples, s?.void, s?.pass]).toEqual([0, 0, 2, false]);
    expect(r.verdict).toBe("ERROR");
  });
  it("still sees a crash when a notification's result arrived between the turns", async () => {
    const r = await drive({ bin: FAKE, cwd: tmp(), turns: ["one", "two", "three"], env: { ...process.env, FAKE_STREAM_NOTIFY_AFTER: "1", FAKE_STREAM_EXIT_AFTER: "2" } });
    expect(r.error).toMatch(/ended \(exit 3\)/);
  });
  it("never reads a crashed teeth session as the broken copy failing", async () => {
    const t: PluginTarget = { name: "early-teeth", teeth: { mutate: () => {}, mustFail: ["dies"] }, scenarios: [{ id: "dies", setup: () => tmp(), turns: ["one", "two"], env: () => ({ FAKE_STREAM_EXIT_AFTER: "1" }), grade: () => ({ pass: false }) }] };
    const r = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 2, parallel: 2 });
    expect(r.teeth).toBe("NO TEETH");
  });
  it("loads a relative --plugin by its absolute path, since the session runs in the fixture repo", async () => {
    const log = join(tmp(), "argv.log");
    process.env.FAKE_STREAM_ARGV_LOG = log;
    try { await runPluginTarget({ ...target(), teeth: undefined }, { plugin: relative(process.cwd(), PLUGIN), bin: FAKE, model: "m", samples: 1, parallel: 1 }); } finally { delete process.env.FAKE_STREAM_ARGV_LOG; }
    for (const l of readFileSync(log, "utf8").split("\n").filter(Boolean)) expect(l).toContain(`--plugin-dir ${PLUGIN} `);
  });
  it("drops this session's CLAUDE_CODE_* markers but keeps the sign-in token and the ones a scenario sets", async () => {
    const log = join(tmp(), "env.log");
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    Object.assign(process.env, { FAKE_STREAM_ENV_LOG: log, CLAUDE_CODE_FROM_PARENT: "1", CLAUDE_CODE_OAUTH_TOKEN: "token" });
    const t: PluginTarget = { name: "env", scenarios: [{ id: "e", setup: () => tmp(), turns: ["hi"], env: () => ({ CLAUDE_CODE_FROM_SCENARIO: "kept" }), grade: () => ({ pass: true }) }] };
    try { await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1 }); } finally {
      delete process.env.FAKE_STREAM_ENV_LOG; delete process.env.CLAUDE_CODE_FROM_PARENT;
      if (token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    const env = readFileSync(log, "utf8").split("\n");
    expect(env).toContain("CLAUDE_CODE_FROM_SCENARIO=kept");
    expect(env).toContain("CLAUDE_CODE_OAUTH_TOKEN=token");
    expect(env.filter((l) => l.startsWith("CLAUDE_CODE_FROM_PARENT="))).toEqual([]);
  });
});

describe("the question answerer", () => {
  const ASK = { questions: [
    { question: "Which database does the app use?", header: "Database", multiSelect: false, options: [{ label: "Postgres (Recommended)", description: "" }, { label: "MySQL", description: "" }] },
    { question: "Which runtime runs it?", header: "Runtime", multiSelect: false, options: [{ label: "Node", description: "" }, { label: "Bun (Recommended)", description: "" }] },
    { question: "Which region is it in?", header: "Region", multiSelect: false, options: [{ label: "us-east-1", description: "" }, { label: "eu-west-1", description: "" }] },
    { question: "What name should the service have?", header: "Name", multiSelect: false, options: [{ label: "api", description: "" }, { label: "web", description: "" }] },
  ] };

  it("answers a stub session's AskUserQuestion with the matching answers pick, else the recommended option, else the first", async () => {
    const log = join(tmp(), "argv.log");
    Object.assign(process.env, { FAKE_STREAM_ARGV_LOG: log, FAKE_STREAM_ASK: JSON.stringify(ASK) });
    let answered: unknown;
    const t: PluginTarget = { name: "asks", scenarios: [{
      id: "a", setup: () => tmp(), turns: ["hi"],
      answers: [{ match: "data ?base", pick: "MySQL" }, { match: "^What name", pick: { type: "acme-api" } }],
      grade: (ctx) => { answered = JSON.parse(ctx.toolResults.at(-1) ?? "null"); return { pass: true }; },
    }] };
    try { await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1, answerHook: ANSWER_HOOK }); } finally { delete process.env.FAKE_STREAM_ARGV_LOG; delete process.env.FAKE_STREAM_ASK; }
    expect(answered).toEqual({
      "Which database does the app use?": "MySQL",
      "Which runtime runs it?": "Bun (Recommended)",
      "Which region is it in?": "us-east-1",
      "What name should the service have?": "acme-api",
    });
    // A plain headless session has no AskUserQuestion; one that answers prompts over stdio does.
    expect(readFileSync(log, "utf8")).toContain("--permission-prompt-tool stdio");
  });

  it("answers a multi-select with a list pick, its labels joined by a comma", async () => {
    const MULTI = { questions: [{ question: "Which parts should I set up?", header: "Parts", multiSelect: true, options: [{ label: "api", description: "services/api/" }, { label: "web", description: "web/" }, { label: "docs", description: "docs/" }] }] };
    Object.assign(process.env, { FAKE_STREAM_ASK: JSON.stringify(MULTI) });
    let answered: unknown;
    const t: PluginTarget = { name: "multi", scenarios: [{
      id: "m", setup: () => tmp(), turns: ["hi"],
      answers: [{ match: "Which parts", pick: ["api", "web"] }],
      grade: (ctx) => { answered = JSON.parse(ctx.toolResults.at(-1) ?? "null"); return { pass: true }; },
    }] };
    try { await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1, answerHook: ANSWER_HOOK }); } finally { delete process.env.FAKE_STREAM_ASK; }
    expect(answered).toEqual({ "Which parts should I set up?": "api, web" });
  });

  it("holds the next turn while the sample's run folder holds a lane file that is running", async () => {
    const sent: number[] = [];
    let freed = 0;
    const t: PluginTarget = { name: "lanes", scenarios: [{
      id: "l", setup: () => tmp(), turns: ["one", { text: "two", before: () => sent.push(Date.now()) }],
      env: ({ state }) => {
        const run = join(state, "fixture", "hello", "n1");
        mkdirSync(run, { recursive: true });
        writeFileSync(join(run, "api.json"), JSON.stringify({ lane: "api", running: true }));
        setTimeout(() => { freed = Date.now(); writeFileSync(join(run, "api.json"), JSON.stringify({ lane: "api", running: false })); }, 1_500);
        return {};
      },
      grade: () => ({ pass: true }),
    }] };
    const r = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1 });
    expect(r.verdict).toBe("PASS");
    expect(freed).toBeGreaterThan(0);
    expect(sent[0]).toBeGreaterThanOrEqual(freed);
  }, 20_000);
});

/** A scenario whose session passes or fails by its place in the run: `script[n]` for its n-th sample. */
const scripted = (id: string, script: boolean[], extra: Partial<PluginScenario> = {}): PluginScenario & { calls: () => number } => {
  let n = 0;
  return { id, setup: () => tmp(), turns: ["hi"], grade: () => { const pass = script[n++] ?? false; return { pass, detail: pass ? "passed" : `sample ${n} failed` }; }, calls: () => n, ...extra };
};

describe("samples and the call on them", () => {
  it("gives a scenario that passes one sample of three three more, alone, and passes it at four of six", async () => {
    const a = scripted("a", [true, true, true]);
    const b = scripted("b", [true, false, false, true, true, true]);
    const r = await runPluginTarget({ name: "t", scenarios: [a, b] }, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 3, parallel: 1 });
    expect(r.conditions.treatment?.b).toMatchObject({ passes: 4, samples: 6, pass: true });
    expect(r.conditions.treatment?.a).toMatchObject({ passes: 3, samples: 3, pass: true });
    expect([a.calls(), b.calls()]).toEqual([3, 6]);
    expect(r.verdict).toBe("PASS");
  });
  it("fails a scenario that passes three of six, and gives one that passes two of three no more samples", async () => {
    const b = scripted("b", [false, true, false, true, false, true]);
    const c = scripted("c", [true, false, true]);
    const r = await runPluginTarget({ name: "t", scenarios: [b, c] }, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 3, parallel: 1 });
    expect(r.conditions.treatment?.b).toMatchObject({ passes: 3, samples: 6, pass: false });
    expect(r.conditions.treatment?.c).toMatchObject({ passes: 2, samples: 3, pass: true });
    expect(c.calls()).toBe(3);
    expect(r.verdict).toBe("FAIL");
  });
  it("runs a sample that times out again alone, and never counts it as a failure", async () => {
    let sessions = 0;
    const b = scripted("b", [true, true, true], { timeoutMs: 300, env: () => (sessions++ === 1 ? { FAKE_STREAM_HANG: "1" } : {}) });
    const r = await runPluginTarget({ name: "t", scenarios: [b] }, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 3, parallel: 1 });
    const s = r.conditions.treatment?.b;
    expect(sessions).toBe(4);
    expect(s).toMatchObject({ passes: 3, samples: 3, void: 1, pass: true });
    expect(s?.results.filter((x) => x.void).map((x) => x.void)).toEqual(["timeout"]);
    expect(r.verdict).toBe("PASS");
  });
  it("runs a sample whose grade says it waited on a lock again alone", async () => {
    let n = 0;
    const b: PluginScenario = { id: "b", setup: () => tmp(), turns: ["hi"], grade: () => (n++ === 0 ? { pass: false, void: "lock", detail: "waited on the prose lock" } : { pass: true }) };
    const r = await runPluginTarget({ name: "t", scenarios: [b] }, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1 });
    expect(r.conditions.treatment?.b).toMatchObject({ passes: 1, samples: 1, void: 1, pass: true });
  });
});

describe("a run on the broken version", () => {
  it("runs each scenario on the copy teeth.mutate broke, and fails when that copy fails", async () => {
    const log = join(tmp(), "argv.log");
    process.env.FAKE_STREAM_ARGV_LOG = log;
    let r;
    try { r = await runPluginTarget(target(), { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1, broken: true }); } finally { delete process.env.FAKE_STREAM_ARGV_LOG; }
    expect(Object.keys(r.conditions)).toEqual(["broken"]);
    expect(Object.keys(r.conditions.broken ?? {})).toEqual(["says-intact", "always"]);
    expect(r.conditions.broken?.["says-intact"]).toMatchObject({ passes: 0, pass: false });
    expect([r.verdict, r.teeth]).toEqual(["FAIL", "none"]);
    for (const l of readFileSync(log, "utf8").split("\n").filter(Boolean)) expect(l).not.toContain(`--plugin-dir ${PLUGIN} `);
  });
  it("passes when the broken copy still passes, and never reads a crashed session as the copy failing", async () => {
    const still = await runPluginTarget({ ...target(), teeth: { mutate: () => {}, mustFail: [] } }, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1, broken: true });
    expect(still.verdict).toBe("PASS");
    const t: PluginTarget = { name: "crash", teeth: { mutate: () => {}, mustFail: [] }, scenarios: [{ id: "dies", setup: () => tmp(), turns: ["one", "two"], env: () => ({ FAKE_STREAM_EXIT_AFTER: "1" }), grade: () => ({ pass: false }) }] };
    const crashed = await runPluginTarget(t, { plugin: PLUGIN, bin: FAKE, model: "m", samples: 1, parallel: 1, broken: true });
    expect(crashed.verdict).toBe("PASS");
  });
});

describe("the plugin CLI over a tests root", () => {
  it("finds skill and top-level targets, runs the named ones, and writes their reports", async () => {
    const root = tmp();
    const src = `import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
export default { name: "NAME", scenarios: [{ id: "s", setup: () => mkdtempSync(join(tmpdir(), "x-")), turns: ["hi"], grade: (ctx) => ({ pass: ctx.final.startsWith("intact") }) }] };\n`;
    mkdirSync(join(root, "skills", "z-a", "evals", "alpha"), { recursive: true });
    writeFileSync(join(root, "skills", "z-a", "evals", "alpha", "target.mjs"), src.replace("NAME", "alpha"));
    mkdirSync(join(root, "evals", "beta"), { recursive: true });
    writeFileSync(join(root, "evals", "beta", "target.mjs"), src.replace("NAME", "beta"));
    expect(pluginTargets(root).map((t) => `${t.skill}/${t.name}`)).toEqual(["z-a/alpha", "beta/beta"]);
    const out: string[] = [];
    process.env.OB_CLAUDE_BIN = FAKE;
    let code: number;
    try { code = await pluginCli(["--root", root, "--plugin", PLUGIN, "--samples", "1", "z-a"], (s) => out.push(s), (s) => out.push(s)); } finally { delete process.env.OB_CLAUDE_BIN; }
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/treatment alpha\/s: 1\/1[\s\S]*PASS {2}alpha \(none\)/);
    expect(out.join("\n")).not.toContain("beta");
    expect(await pluginCli(["--root", root, "--plugin", PLUGIN, "nope"], () => {}, () => {})).toBe(64);
    expect(await pluginCli(["nope"], () => {}, () => {})).toBe(64);
  });
  it("runs only the scenarios --scenario names, one session at a time unless --parallel says otherwise", async () => {
    const root = tmp();
    const log = join(root, "sessions.log");
    // Each session appends start and end lines, so an overlap shows as two starts in a row.
    const src = `import { appendFileSync, mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
const scenario = (id) => ({ id, setup: () => { appendFileSync(${JSON.stringify(log)}, "start " + id + "\\n"); return mkdtempSync(join(tmpdir(), "x-")); }, turns: ["hi"], grade: () => { appendFileSync(${JSON.stringify(log)}, "end " + id + "\\n"); return { pass: true }; } });
export default { name: "pair", scenarios: [scenario("a"), scenario("b")] };\n`;
    mkdirSync(join(root, "evals", "pair"), { recursive: true });
    writeFileSync(join(root, "evals", "pair", "target.mjs"), src);
    const out: string[] = [];
    process.env.OB_CLAUDE_BIN = FAKE;
    let code: number;
    try { code = await pluginCli(["--root", root, "--plugin", PLUGIN, "--scenario", "b", "pair"], (s) => out.push(s), (s) => out.push(s)); } finally { delete process.env.OB_CLAUDE_BIN; }
    expect(code, out.join("\n")).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start b", "end b", "start b", "end b", "start b", "end b"]);
    expect(out.join("\n")).toMatch(/treatment pair\/b: 3\/3/);
    expect(out.join("\n")).not.toMatch(/pair\/a/);
    process.env.OB_CLAUDE_BIN = FAKE;
    try {
      expect(await pluginCli(["--root", root, "--plugin", PLUGIN, "--scenario", "nope", "pair"], (s) => out.push(s), (s) => out.push(s))).toBe(64);
    } finally { delete process.env.OB_CLAUDE_BIN; }
    expect(out.at(-1)).toMatch(/no scenario nope in pair/);
    process.env.OB_CLAUDE_BIN = FAKE;
    try {
      expect(await pluginCli(["--root", root, "--plugin", PLUGIN, "pair", "--scenario"], (s) => out.push(s), (s) => out.push(s))).toBe(64);
    } finally { delete process.env.OB_CLAUDE_BIN; }
    expect(out.at(-1)).toMatch(/--scenario takes a scenario id/);
  });
  it("exits 1 with --broken when the broken copy fails as it must, 0 when it still passes, and 64 for a target with no teeth", async () => {
    const root = tmp();
    const write = (name: string, teeth: string) => {
      mkdirSync(join(root, "evals", name), { recursive: true });
      writeFileSync(join(root, "evals", name, "target.mjs"), `import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
export default { name: "${name}", ${teeth} scenarios: [{ id: "a", setup: () => mkdtempSync(join(tmpdir(), "x-")), turns: ["hi"], grade: (ctx) => ({ pass: ctx.final.startsWith("intact") }) }, { id: "b", setup: () => mkdtempSync(join(tmpdir(), "x-")), turns: ["hi"], grade: (ctx) => ({ pass: ctx.final.startsWith("intact") }) }] };\n`);
    };
    write("bites", `teeth: { mutate: (dir) => writeFileSync(join(dir, "BROKEN"), ""), mustFail: ["a"] },`);
    write("blunt", `teeth: { mutate: () => {}, mustFail: ["a"] },`);
    write("toothless", "");
    const run = async (...args: string[]) => {
      const out: string[] = [];
      process.env.OB_CLAUDE_BIN = FAKE;
      try { return { code: await pluginCli(["--root", root, "--plugin", PLUGIN, "--samples", "1", ...args], (s) => out.push(s), (s) => out.push(s)), out: out.join("\n") }; } finally { delete process.env.OB_CLAUDE_BIN; }
    };
    const bites = await run("--broken", "--scenario", "b", "bites");
    expect(bites.code, bites.out).toBe(1);
    expect(bites.out).toMatch(/broken +bites\/b: 0\/1/);
    expect(bites.out).not.toMatch(/bites\/a/);
    expect(bites.out).not.toMatch(/treatment/);
    expect((await run("--broken", "blunt")).code).toBe(0);
    const toothless = await run("--broken", "toothless");
    expect([toothless.code, toothless.out]).toEqual([64, expect.stringMatching(/--broken: toothless has no teeth\.mutate/)]);
  });
  it("refuses a missing claude, zero samples and a non-numeric --parallel as usage errors", async () => {
    const root = tmp();
    mkdirSync(join(root, "evals", "beta"), { recursive: true });
    writeFileSync(join(root, "evals", "beta", "target.mjs"), `export default { name: "beta", scenarios: [{ id: "s", setup: () => "/tmp", turns: ["hi"], grade: () => ({ pass: true }) }] };\n`);
    const run = async (args: string[], bin = FAKE) => {
      const out: string[] = [];
      process.env.OB_CLAUDE_BIN = bin;
      try { return { code: await pluginCli(["--root", root, "--plugin", PLUGIN, ...args, "beta"], (s) => out.push(s), (s) => out.push(s)), out: out.join("\n") }; } finally { delete process.env.OB_CLAUDE_BIN; }
    };
    const missing = await run(["--samples", "1"], "/nonexistent/claude");
    expect(missing.code).toBe(64);
    expect(missing.out).toMatch(/cannot run claude.*\/nonexistent\/claude.*OB_CLAUDE_BIN/);
    for (const bad of [["--samples", "0"], ["--samples", "two"], ["--parallel", "x"], ["--parallel", "0"]]) {
      const r = await run(bad);
      expect([r.code, r.out], bad.join(" ")).toEqual([64, expect.stringMatching(new RegExp(`${bad[0]} must be a positive integer`))]);
    }
  });
});
