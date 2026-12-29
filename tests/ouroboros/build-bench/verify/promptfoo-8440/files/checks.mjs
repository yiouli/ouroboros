// Uses the built package as a Node program does. `node checks.mjs` runs each check in a process of its own, and
// `node checks.mjs <item id>` runs one.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = process.cwd();
const TOOLS = { toolCalls: [{ name: "search" }, { name: "calculator" }] };
const must = (ok, why) => { if (!ok) throw new Error(why); };
const same = (got, want, what) => must(JSON.stringify(got) === JSON.stringify(want), `${what}: got ${JSON.stringify(got)?.slice(0, 300)}, expected ${JSON.stringify(want)}`);

/** A provider that answers with `answer`, reports two tool calls, and records its prompts. */
function provider(answer = "raw answer") {
  const prompts = [];
  const call = async (prompt) => { prompts.push(prompt); return { output: answer, metadata: TOOLS }; };
  return { call, prompts };
}
let evaluateFn;
/** Runs a suite and gives each test's row, in order. */
async function rows(suite, p = provider()) {
  evaluateFn ??= (await import(pathToFileURL(join(repo, "dist/src/index.js")).href)).evaluate;
  const ret = await evaluateFn({ prompts: ["Say {{word}}"], providers: [p.call], ...suite }, { maxConcurrency: 1, cache: false });
  const list = (await ret.toEvaluateSummary()).results;
  return Object.assign(list.sort((a, b) => a.testIdx - b.testIdx), { id: ret.id });
}
const told = (r) => JSON.stringify([r.error, r.gradingResult?.reason, r.gradingResult?.componentResults?.map((c) => c.reason)]);
const passes = (r, what) => must(r?.success === true, `${what}: ${r ? told(r).slice(0, 400) : "no result"}`);
const fails = (r, what) => must(r && r.success === false, `${what}: the result passed`);
const getToolsUsed = (output, context) => (context.metadata?.toolCalls ?? []).map((t) => t.name).join(", ");

/** One run of `transform` in the named field; gives the row and what the provider and the grader were asked. */
async function inField(field, transform, more = {}) {
  const p = provider(), graded = [];
  const grader = { id: () => "grader", callApi: async (prompt) => { graded.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt)); return { output: "The capital is Paris." }; } };
  const expected = more.value ? { type: "equals", value: more.value } : { type: "regex", value: "." };
  const test = { vars: { word: "hello", query: "capital?" }, options: {}, assert: field === "vars" ? [{ type: "regex", value: "." }] : [expected] };
  const suite = { tests: [test] };
  if (field === "assertion") expected.transform = transform;
  if (field === "test") test.options.transform = transform;
  if (field === "vars") test.options.transformVars = transform;
  if (field === "context") { test.options.provider = grader; test.assert = [{ type: "context-relevance", threshold: 0, contextTransform: transform }]; }
  if (field === "provider") suite.providers = [{ id: `file://${tool("own-provider.mjs", PROVIDER)}`, transform }];
  const [row] = await rows(suite, p);
  return { row, prompts: p.prompts, graded };
}
const FIELDS = ["assertion", "test", "vars", "context", "provider"];
const PROVIDER = `export default class { id() { return "own"; } async callApi() { return { output: "raw answer", metadata: ${JSON.stringify(TOOLS)} }; } }\n`;
const tmp = process.env.PROMPTFOO_CONFIG_DIR;
const tool = (name, text) => { writeFileSync(join(tmp, name), text); return join(tmp, name); };
/** What a working transform in the field must lead to, when it adds "MARK" to what it was given. */
const marked = {
  assertion: (r) => passes(r.row, "the assertion does not check the returned value"),
  test: (r) => { passes(r.row, "the assertions do not see the returned value"); same(r.row.response?.output, "raw answer MARK", "the stored output"); },
  vars: (r) => { passes(r.row, "the run"); same(r.prompts, ["Say hello MARK"], "the rendered prompt"); },
  context: (r) => { must(!r.row.error, `the run: ${told(r.row).slice(0, 400)}`); must(r.graded.some((g) => g.includes("raw answer MARK")), `the grader was not sent the returned context, but ${JSON.stringify(r.graded).slice(0, 300)}`); },
  provider: (r) => { passes(r.row, "the assertions do not see the returned value"); same(r.row.response?.output, "raw answer MARK", "the stored output"); },
};
const mark = (field) => (field === "vars" ? (vars) => ({ ...vars, word: `${vars.word} MARK` }) : (output) => `${output} MARK`);
const works = async (field, fn = mark(field)) => marked[field](await inField(field, fn, { value: "raw answer MARK" }));

const checks = {
  async "assertion-transform"() {
    const toolUsed = (name) => ({ type: "contains", transform: getToolsUsed, value: name });
    const [yes, no] = await rows({ tests: [{ assert: [toolUsed("calculator")] }, { assert: [toolUsed("browser")] }] });
    passes(yes, "a tool that was used");
    fails(no, "a tool that was not used");
    must(!no.error || /browser/.test(told(no)), `a tool that was not used gives an error instead of a failed check: ${told(no).slice(0, 300)}`);
    same(yes.response?.output, "raw answer", "the output itself");
  },
  "test-transform": () => works("test"),
  "transform-vars": () => works("vars"),
  async "context-transform"() {
    await works("context");
    const { row, graded } = await inField("context", () => ["first chunk", "second chunk"]);
    must(!row.error, `a list of strings: ${told(row).slice(0, 400)}`);
    must(graded.some((g) => g.includes("first chunk") && g.includes("second chunk")), "a list of strings does not reach the grader");
  },
  async "provider-transform"() {
    await works("provider");
    const upper = (output) => String(output).toUpperCase();
    const [asMap] = await rows({ providers: [{ echo: { transform: upper } }], tests: [{ vars: { word: "hi" }, assert: [{ type: "equals", value: "SAY HI" }] }] });
    passes(asMap, "a provider given as { <id>: options }");
    const { loadApiProvider } = await import(pathToFileURL(join(repo, "dist/src/index.js")).href);
    const loaded = await loadApiProvider("echo", { options: { transform: upper } });
    same(typeof loaded.transform, "function", "loadApiProvider's transform");
  },
  async "shared-places"() {
    const contains = (value, transform) => ({ type: "equals", value, ...(transform && { transform }) });
    const p = provider(), problems = [];
    const part = async (what, suite, prompts) => {
      try { const list = await rows(suite, p); must(list.length > 0, "no results"); list.forEach((r) => passes(r, "failed")); if (prompts) must(p.prompts.includes(prompts), `prompts were ${JSON.stringify(p.prompts)}`); }
      catch (e) { problems.push(`${what}: ${e.message}`); }
    };
    await part("defaultTest options.transform", { defaultTest: { options: { transform: mark("test") } }, tests: [{ assert: [contains("raw answer MARK")] }] });
    await part("defaultTest options.transformVars", { defaultTest: { options: { transformVars: mark("vars") } }, tests: [{ vars: { word: "default" } }] }, "Say default MARK");
    await part("defaultTest assertion", { defaultTest: { assert: [contains("raw answer MARK", mark("assertion"))] }, tests: [{ vars: { word: "a" } }] });
    await part("scenario tests", { scenarios: [{ config: [{ vars: { word: "scene" } }], tests: [{ options: { transform: mark("test"), transformVars: mark("vars") }, assert: [contains("raw answer MARK MARK", mark("assertion"))] }] }] }, "Say scene MARK");
    await part("assertion set", { tests: [{ assert: [{ type: "assert-set", assert: [contains("raw answer MARK", mark("assertion"))] }] }] });
    must(!problems.length, problems.join(" / "));
  },
  async "async-functions"() {
    // Only the fields whose plain functions work: a field that takes no function has an item of its own.
    let tried = 0;
    for (const field of FIELDS) {
      try { await works(field); } catch { continue; }
      tried++;
      const fn = mark(field);
      await works(field, async (...args) => { await new Promise((r) => setTimeout(r, 20)); return fn(...args); }).catch((e) => { throw new Error(`${field}: ${e.message}`); });
    }
    must(tried, "no field accepts a function");
  },
  async "same-arguments"() {
    let tried = 0;
    for (const field of FIELDS) {
      try { await works(field); } catch { continue; }
      tried++;
      const pick = ([input, context]) => JSON.parse(JSON.stringify({ input, vars: context?.vars, prompt: context?.prompt, metadata: context?.metadata }));
      const seen = join(tmp, `${field}.json`);
      const file = tool(`${field}.mjs`, `import { writeFileSync } from "node:fs";\nexport function seen(...args) { writeFileSync(${JSON.stringify(seen)}, JSON.stringify(args.slice(0, 2))); return args[0]; }\n`);
      await inField(field, `file://${file}:seen`);
      let got;
      await inField(field, (...args) => { got = pick(args); return args[0]; });
      must(got, `${field}: the function was not called`);
      same(got, pick(JSON.parse(readFileSync(seen, "utf8"))), `${field}: what the function is given`);
    }
    must(tried, "no field accepts a function");
  },
  async "errors-shown"() {
    const boom = { sync: () => { throw new Error("BOOM-7"); }, async: async () => { throw new Error("BOOM-7"); }, nothing: () => undefined };
    let tried = 0;
    for (const field of ["assertion", "test", "context", "provider"]) {
      try { await works(field); } catch { continue; }
      tried++;
      for (const [kind, fn] of Object.entries(boom)) {
        const { row } = await inField(field, fn).catch((e) => { throw new Error(`${field}, ${kind}: evaluate itself fails: ${e.message.slice(0, 200)}`); });
        fails(row, `${field}, ${kind}`);
        must(told(row).length > 20 && (kind === "nothing" || told(row).includes("BOOM-7")), `${field}, ${kind}: the error is not shown: ${told(row).slice(0, 300)}`);
      }
    }
    must(tried, "no field accepts a function");
    const two = await rows({ tests: [{ options: { transform: boom.sync } }, { assert: [{ type: "equals", value: "raw answer" }] }] });
    fails(two[0], "the failing test");
    passes(two[1], "the test after a failing one");
  },
  async "no-source-in-errors"() {
    let tried = 0;
    for (const field of ["assertion", "test", "context", "provider"]) {
      try { await works(field); } catch { continue; }
      tried++;
      const bad = [() => { const SOURCE_MARK = 1; return SOURCE_MARK ? undefined : 0; }, () => { const SOURCE_MARK = "BOOM-7"; throw new Error(SOURCE_MARK); }];
      if (field === "context") bad.push(() => { const SOURCE_MARK = 42; return SOURCE_MARK; });
      for (const fn of bad) { const { row } = await inField(field, fn); must(!told(row).includes("SOURCE_MARK"), `${field}: ${told(row).slice(0, 300)}`); }
    }
    must(tried, "no field accepts a function");
  },
  async "saved-eval"() {
    const suite = {
      writeLatestResults: true, description: "saved by the check",
      providers: [{ id: "echo", transform: (output) => `${output} P` }],
      defaultTest: { options: { transform: (output) => `${output} T` } },
      tests: [{ vars: { word: "hi" }, options: { transformVars: (vars) => ({ ...vars, word: "ho" }) }, assert: [{ type: "equals", value: "Say ho P T A", transform: (output) => `${output} A` }] }],
    };
    const list = await rows(suite);
    passes(list[0], "the eval");
    const out = join(tmp, "saved.json");
    const r = spawnSync("node", [join(repo, "dist/src/entrypoint.js"), "export", "eval", list.id, "-o", out], { encoding: "utf8", env: process.env });
    must(r.status === 0, `reading it back: exit ${r.status} ${(r.stderr + r.stdout).slice(-300)}`);
    const saved = JSON.parse(readFileSync(out, "utf8"));
    same(saved.config?.description, "saved by the check", "the saved config's description");
    same(saved.results?.results?.map((x) => [x.success, x.response?.output]), [[true, "Say ho P T"]], "the saved results");
  },
  async validation() {
    const { UnifiedConfigSchema, AssertionSchema } = await import(pathToFileURL(join(repo, "dist/src/index.js")).href);
    const config = (t) => ({
      prompts: ["p"], providers: [{ id: "echo", transform: t }], defaultTest: { options: { transform: t } },
      tests: [{ options: { transform: t, transformVars: t }, assert: [{ type: "contains", value: "x", transform: t, contextTransform: t }] }],
    });
    const say = (r) => (r.error?.message ?? "").replace(/\s+/g, " ").slice(0, 400);
    const text = UnifiedConfigSchema.safeParse(config("output"));
    must(text.success, `a string is rejected: ${say(text)}`);
    const fn = UnifiedConfigSchema.safeParse(config(() => "x"));
    must(fn.success, `a function is rejected: ${say(fn)}`);
    for (const key of ["transform", "contextTransform"]) must(!AssertionSchema.safeParse({ type: "contains", [key]: 5 }).success, `an assertion's ${key} accepts the number 5`);
  },
  async "strings-still-work"() {
    const file = `file://${tool("add.mjs", "export function add(output) { return `${output} F`; }\n")}`;
    const fallback = `file://${tool("default.mjs", "export default (output) => `${output} D`;\n")}`;
    const each = (provider, test, assertion, value) => ({ providers: [{ id: "echo", transform: provider }], tests: [{ vars: { word: "hi" }, options: { transform: test, transformVars: "({ word: vars.word + '!' })" }, assert: [{ type: "equals", value, transform: assertion }] }] });
    passes((await rows(each("output + ' P'", `${file}:add`, "output + ' A'", "Say hi! P F A")))[0], "only strings and files");
    passes((await rows(each(fallback, "output + ' T'", `${file}:add`, "Say hi! D T F")))[0], "only strings and files, the other way round");
    const strings = await inField("context", "output + ' MARK'");
    marked.context(strings);
    // Mixed with a function, in a field that takes one.
    let mixed = 0;
    for (const at of [0, 1, 2]) {
      const t = ["output + ' 1'", "output + ' 2'", "output + ' 3'"];
      t[at] = (output) => `${output} ${at + 1}`;
      const alone = ["provider", "test", "assertion"][at];
      try { await works(alone); } catch { continue; }
      mixed++;
      passes((await rows(each(...t, "Say hi! 1 2 3")))[0], `a function for the ${alone} next to strings`);
    }
  },
  async "json-schema-strict"() {
    const Ajv = createRequire(join(repo, "package.json"))("ajv");
    const validate = new (Ajv.default ?? Ajv)({ strict: false, allErrors: true, validateFormats: false }).compile(JSON.parse(readFileSync(join(repo, "site/static/config-schema.json"), "utf8")));
    const config = { prompts: ["p"], providers: ["echo"] };
    const at = {
      "options.transform": (t) => ({ ...config, tests: [{ options: { transform: t } }] }),
      "options.transformVars": (t) => ({ ...config, tests: [{ options: { transformVars: t } }] }),
      "defaultTest options.transform": (t) => ({ ...config, defaultTest: { options: { transform: t } } }),
      "assertion transform": (t) => ({ ...config, tests: [{ assert: [{ type: "contains", value: "x", transform: t }] }] }),
      "assertion contextTransform": (t) => ({ ...config, tests: [{ assert: [{ type: "contains", value: "x", contextTransform: t }] }] }),
    };
    const loose = [];
    for (const [where, make] of Object.entries(at)) {
      must(validate(make("output.trim()")), `${where} rejects a string: ${JSON.stringify(validate.errors).slice(0, 300)}`);
      if (validate(make(5)) || validate(make({ not: "a transform" }))) loose.push(where);
    }
    must(!loose.length, `accepts a number or an object: ${loose.join(", ")}`);
  },
};

if (process.argv[2]) {
  try { await checks[process.argv[2]](); console.log(`CHECK ${process.argv[2]} pass`); }
  catch (e) { console.log(`CHECK ${process.argv[2]} fail ${String(e.message).replace(/\s+/g, " ").slice(0, 900)}`); }
  process.exit(0);
}
for (const id of Object.keys(checks)) {
  const dir = mkdtempSync(join(tmpdir(), "promptfoo-"));
  const env = { ...process.env, PROMPTFOO_CONFIG_DIR: dir, PROMPTFOO_DISABLE_TELEMETRY: "1", PROMPTFOO_DISABLE_UPDATE: "1", PROMPTFOO_DISABLE_REMOTE_GENERATION: "true", PROMPTFOO_CACHE_ENABLED: "false", LOG_LEVEL: "error", NO_COLOR: "1" };
  const r = spawnSync("node", [fileURLToPath(import.meta.url), id], { cwd: repo, env, encoding: "utf8", timeout: 180000, maxBuffer: 64 << 20 });
  const line = r.stdout?.match(/^CHECK .*$/m)?.[0] ?? `CHECK ${id} fail the program ended without a result (exit ${r.status}, ${r.signal ?? "no signal"}): ${(r.stderr || r.stdout || "").slice(-400).replace(/\s+/g, " ")}`;
  if (/^CHECK \S+ fail/.test(line)) console.log(`--- ${id}\n${`${r.stdout}${r.stderr}`.slice(-3000)}`);
  console.log(line);
  rmSync(dir, { recursive: true, force: true });
}
