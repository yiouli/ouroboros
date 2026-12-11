// The evals module's primitives, ported from eval-kit's tests/lib.test.mjs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFixture, buildHeadlessPrompt, installArtifact, pooledMap, runInProcess } from "../src/evals/drivers.js";
import { applyMutant, teethScenarios, writeReport } from "../src/evals/grade.js";
import { DRIVERS, effectiveConfig, KINDS, TEETH_SOURCES, validateManifest } from "../src/evals/manifest.js";
import { allocateRun, commandList, DEFAULTS, latestRun, loadCoreEnv, majorityPass, nextIndex, OUTPUT_CONTRACT, parseContract, passFraction, passRate, pct, resolveArtifactPath, stripBlind, toScenarioList } from "../src/evals/util.js";

const tmp = () => mkdtempSync(join(tmpdir(), "ob-engine-test-"));

describe("run ids", () => {
  it("allocates monotonic run ids and finds the latest", () => {
    const r = join(tmp(), "reports");
    expect(latestRun(r)).toBeNull();
    const a = allocateRun(r);
    const b = allocateRun(r);
    expect([a.runId, b.runId]).toEqual(["run-001", "run-002"]);
    expect(nextIndex(r)).toBe(3);
    expect(latestRun(r)).toBe("run-002");
    expect(existsSync(a.runDir) && existsSync(b.runDir)).toBe(true);
    expect(allocateRun(r, "teeth").runId).toBe("teeth-001");
  });
});

describe("scenarios and blinding", () => {
  it("reads all three scenario shapes", () => {
    const list = [{ id: "A" }, { id: "B" }];
    expect(toScenarioList(list).map((s) => s.id)).toEqual(["A", "B"]);
    expect(toScenarioList({ scenarios: list }).map((s) => s.id)).toEqual(["A", "B"]);
    expect(toScenarioList({ A: { x: 1 }, B: { x: 2 } }).map((s) => s.id)).toEqual(["A", "B"]);
    expect(() => toScenarioList(7)).toThrow();
  });
  it("strips answer-key fields and keys the blind file by id", () => {
    const blind = stripBlind([{ id: "S1", prompt: "p", answer_key: "k", expect: "e" }], ["answer_key", "expect"]);
    expect(blind).toEqual({ S1: { prompt: "p" } });
    expect(() => stripBlind([{ prompt: "p" }], [])).toThrow(/needs an id/);
  });
});

describe("output contract and aggregation", () => {
  it("parses bold labels and takes the last occurrence", () => {
    const p = parseContract("PRIMARY_ACTION: draft\nthinking...\n**PRIMARY_ACTION:** `real cmd`\nALL_COMMANDS: a, b");
    expect(p).toEqual({ primary: "real cmd", all: "a, b", parsedOk: true });
    expect(commandList(p.all)).toEqual(["a", "b"]);
    expect(parseContract("no contract here").parsedOk).toBe(false);
    expect(OUTPUT_CONTRACT).toContain("PRIMARY_ACTION");
  });
  it("computes pass rates, fractions and majorities", () => {
    expect(passRate([])).toBeNull();
    expect(passRate([{ pass: true }, { pass: false }])).toBe(0.5);
    expect(passRate([true, true, false])).toBe(2 / 3);
    expect(passFraction([{ pass: true }, { pass: false }])).toBe("1/2");
    expect(pct(null)).toBe("n/a");
    expect(pct(0.5)).toBe("50%");
    expect(majorityPass([true, true, false], 0.5)).toBe(true);
    expect(majorityPass([true, false, false], 0.67)).toBe(false);
  });
});

describe("manifests", () => {
  const good = { name: "x", kind: "skill-behavior", driver: "headless", teeth: { source: "baseline-vs-treatment" } } as const;
  it("accepts a good manifest and rejects bad ones", () => {
    expect([KINDS.length, DRIVERS.length, TEETH_SOURCES.length]).toEqual([4, 3, 4]);
    expect(validateManifest({ ...good })).toBe(true);
    expect(() => validateManifest({ ...good, kind: "nope" as never })).toThrow(/kind/);
    expect(() => validateManifest({ ...good, driver: "bogus" as never })).toThrow(/driver/);
    expect(() => validateManifest({ name: "x", kind: "skill-behavior", driver: "deterministic" })).toThrow(/teeth/);
    expect(() => validateManifest({ ...good, driver: "deterministic" })).toThrow(/needs the headless driver/);
    expect(() => validateManifest({ ...good, teeth: { source: "pre-change-file" } })).toThrow(/preChangeArtifact/);
    expect(() => validateManifest({ ...good, kind: "skill-behavior", driver: "deterministic", teeth: { source: "broken-flag" } })).toThrow(/code-deterministic/);
    expect(() => validateManifest({ ...good, samples: 0 })).toThrow(/samples/);
  });
  it("layers defaults < manifest < overrides, and the environment overrides defaults", () => {
    const core = loadCoreEnv({ MODEL: "m-core", BLIND_DROP_FIELDS: "answer_key expect" });
    expect(core.SAMPLES).toBe(DEFAULTS.SAMPLES);
    const cfg = effectiveConfig({ ...good, samples: 5, blindDropFields: ["extra"] }, core);
    expect(cfg.samples).toBe(5);
    expect(cfg.model).toBe("m-core");
    expect(cfg.treatmentMin).toBe(0.67);
    expect(cfg.blindDropFields).toEqual(["answer_key", "expect", "extra"]);
    const cfg2 = effectiveConfig({ ...good, samples: 5 }, core, { samples: 9, model: "m-cli" });
    expect([cfg2.samples, cfg2.model]).toEqual([9, "m-cli"]);
    expect(effectiveConfig({ ...good, teeth: { source: "baseline-vs-treatment", treatmentMin: 0.9 } }, core).treatmentMin).toBe(0.9);
  });
});

describe("drivers and install", () => {
  it("puts the artifact in the treatment prompt only", () => {
    const t = buildHeadlessPrompt({ artifactText: "GUIDE_TEXT", frame: "", scenarioText: "q", outputContract: "OC", condition: "treatment" });
    const b = buildHeadlessPrompt({ artifactText: "GUIDE_TEXT", frame: "", scenarioText: "q", outputContract: "OC", condition: "baseline" });
    expect(t.includes("GUIDE_TEXT") && t.includes("q") && t.includes("OC")).toBe(true);
    expect(!b.includes("GUIDE_TEXT") && b.includes("q")).toBe(true);
  });
  it("writes task.json and a TASK READY block for in-process cases", () => {
    const run = join(tmp(), "run-001");
    const out = runInProcess([{ id: "C1", name: "one", fixtureDir: null, prompt: "do it" }], run);
    expect(out).toContain("TASK READY");
    const task = JSON.parse(readFileSync(join(run, "case-C1", "task.json"), "utf8"));
    expect([task.id, task.prompt]).toEqual(["C1", "do it"]);
  });
  it("builds fixtures and installs the artifact into them", () => {
    const root = tmp();
    const script = join(root, "build.sh");
    writeFileSync(script, 'mkdir -p "$1" && echo "$2" > "$1/built.txt"\n');
    const fx = buildFixture(script, join(root, "fx"), ["S1"]);
    expect(readFileSync(join(fx, "built.txt"), "utf8").trim()).toBe("S1");
    writeFileSync(join(root, "a.md"), "ARTIFACT");
    expect(readFileSync(installArtifact(fx, join(root, "a.md"), ".claude/skills/x/SKILL.md"), "utf8")).toBe("ARTIFACT");
  });
  it("maps with bounded concurrency and keeps order", async () => {
    let live = 0, peak = 0;
    const out = await pooledMap([5, 1, 3, 2], 2, async (n) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, n)); live--; return n * 10; });
    expect(out).toEqual([50, 10, 30, 20]);
    expect(peak).toBe(2);
  });
});

describe("artifacts, mutants, teeth subsets and reports", () => {
  it("resolves @skills/ artifacts from OB_EVAL_SKILLS_DIR and plain paths from the target", () => {
    const skills = tmp();
    mkdirSync(join(skills, "z-x"), { recursive: true });
    writeFileSync(join(skills, "z-x", "SKILL.md"), "s");
    expect(resolveArtifactPath("@skills/z-x/SKILL.md", "/t", { OB_EVAL_SKILLS_DIR: skills })).toBe(join(skills, "z-x", "SKILL.md"));
    expect(resolveArtifactPath("guide.md", "/t", {})).toBe("/t/guide.md");
    expect(resolveArtifactPath(undefined, "/t", {})).toBeNull();
  });
  it("forces verdicts under a mutant and leaves them otherwise", () => {
    expect([applyMutant(false, "always-pass"), applyMutant(true, "always-fail"), applyMutant(true, null)]).toEqual([true, false, true]);
  });
  it("runs teeth on the teethRelevant subset when one is marked", () => {
    const all = [{ id: "a" }, { id: "b", teethRelevant: true }];
    expect(teethScenarios(all).map((s) => s.id)).toEqual(["b"]);
    expect(teethScenarios([{ id: "a" }]).map((s) => s.id)).toEqual(["a"]);
  });
  it("writes REPORT.md and results.json with the pass count", () => {
    const run = join(tmp(), "run-001");
    const out = writeReport(run, { target: "t", kind: "skill-behavior", rows: [{ id: "a", pass: true }, { id: "b", pass: false }], verdict: { ok: false, lines: ["1/2"] } });
    expect([out.passCount, out.total]).toEqual([1, 2]);
    expect(readFileSync(out.reportPath, "utf8")).toContain("SUITE RED");
    expect(JSON.parse(readFileSync(out.resultsPath, "utf8")).target).toBe("t");
  });
});
