// The evals CLI end to end, hermetic: throwaway targets, reports under a temp directory, and a fake
// `claude` on PATH for the headless driver (no model, no network). Ported from eval-kit's
// tests/run.sh: deterministic runs with teeth, all four teeth sources, a headless run, blinding,
// target lookup, and the refusal of an artifact that does not resolve.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evalCli } from "../src/evals/cli.js";
import { BLINDING_ARGS } from "../src/evals/drivers.js";

const FAKE_BIN = fileURLToPath(new URL("./fake-bin", import.meta.url));
const saved = { ...process.env };
let work = "";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ob-engine-cli-"));
  process.env.PATH = `${FAKE_BIN}:${saved.PATH}`;
  process.env.OB_EVAL_REPORTS_DIR = join(work, "reports");
  process.env.FAKE_CLAUDE_ARGV_LOG = join(work, "argv.log");
  process.env.FAKE_CLAUDE_CWD_LOG = join(work, "cwd.log");
  process.env.MAX_PARALLEL = "2";
  delete process.env.OB_EVAL_TARGETS_DIR;
});
afterEach(() => { for (const k of Object.keys(process.env)) delete process.env[k]; Object.assign(process.env, saved); });

async function cli(...argv: string[]) {
  const out: string[] = [];
  const code = await evalCli(argv, { out: (s) => out.push(s), err: (s) => out.push(s) });
  return { code, out: out.join("\n") };
}

function detTarget(dir: string, verdict: "pass" | "fail", source = "broken-flag") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: `det-${verdict}`, kind: "code-deterministic", driver: "deterministic", teeth: { source } }));
  writeFileSync(join(dir, "scenarios.json"), JSON.stringify({ scenarios: [{ id: "S1", answer_key: "x" }, { id: "S2" }] }));
  writeFileSync(join(dir, "grade.mjs"), `export function gradeDeterministic({ scenarios, broken }) { return scenarios.map((s) => ({ id: s.id, pass: ${verdict === "pass"} && !broken })); }\n`);
  return dir;
}
function headlessTarget(dir: string, source: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "guide.md"), "Use the sanctioned path. SANCTIONED_TOKEN\n");
  writeFileSync(join(dir, "old-guide.md"), "Boot it however you like.\n");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ name: "headless", kind: "instruction-adherence", driver: "headless", artifact: "guide.md", samples: 2, teeth: { source, ...(source === "pre-change-file" ? { preChangeArtifact: "old-guide.md" } : {}) } }));
  writeFileSync(join(dir, "scenarios.json"), JSON.stringify([{ id: "H1", prompt: "start the stack", expect: "sanctioned" }]));
  writeFileSync(join(dir, "grade.mjs"), "export function gradeSample(scenario, parsed) { return parsed.primary.startsWith('sanctioned-tool'); }\n");
  return dir;
}

describe("deterministic targets", () => {
  it("grades a passing target green and a failing one red (the harness has teeth)", async () => {
    const good = await cli("run", detTarget(join(work, "good"), "pass"));
    expect(good.code).toBe(0);
    expect(good.out).toContain("2/2 pass -> ALL GREEN");
    const bad = await cli("run", detTarget(join(work, "bad"), "fail"));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("SUITE RED");
  });
  it("broken-flag teeth: normal passes, --broken fails", async () => {
    const r = await cli("teeth", detTarget(join(work, "t"), "pass", "broken-flag"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("TEETH ✓");
  });
  it("mutant-cmd teeth: always-pass gives 1 and always-fail gives 0", async () => {
    const r = await cli("teeth", detTarget(join(work, "m"), "pass", "mutant-cmd"));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/mutant always-pass rate 1\.00[\s\S]*mutant always-fail rate 0\.00/);
  });
  it("broken-flag teeth fail on a target that fails anyway", async () => {
    const r = await cli("teeth", detTarget(join(work, "f"), "fail", "broken-flag"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("NO TEETH");
  });
  it("writes the blind file without answer keys", async () => {
    const dir = detTarget(join(work, "b"), "pass");
    expect((await cli("blind", dir)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "scenarios-blind.json"), "utf8"))).toEqual({ S1: {}, S2: {} });
  });
  it("reports where the latest run is", async () => {
    const dir = detTarget(join(work, "r"), "pass");
    await cli("run", dir);
    const r = await cli("report", dir);
    expect(r.out).toMatch(/run: run-001[\s\S]*ALL GREEN/);
  });
});

describe("headless targets through a fake claude", () => {
  it("baseline-vs-treatment teeth: the guided arm passes and the unguided arm fails", async () => {
    const r = await cli("teeth", headlessTarget(join(work, "h"), "baseline-vs-treatment"));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/baseline rate 0\.00[\s\S]*treatment rate 1\.00[\s\S]*TEETH ✓/);
  });
  it("pre-change-file teeth: the current artifact passes and the old one fails", async () => {
    const r = await cli("teeth", headlessTarget(join(work, "p"), "pre-change-file"));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/current artifact rate 1\.00[\s\S]*pre-change artifact rate 0\.00/);
  });
  it("a run writes baseline FAIL and treatment PASS, and --treatment-only skips the baseline", async () => {
    const dir = headlessTarget(join(work, "run"), "baseline-vs-treatment");
    expect((await cli("run", dir)).code).toBe(0);
    const raw = readdirSync(join(work, "reports", "run-001", "raw"));
    expect(raw.some((f) => f.includes("__baseline__"))).toBe(true);
    expect((await cli("run", dir, "--treatment-only")).code).toBe(0);
    expect(readdirSync(join(work, "reports", "run-002", "raw")).every((f) => f.includes("__treatment__"))).toBe(true);
  });
  it("blinds every cell: the flags on each spawn, and a working directory outside the checkout", async () => {
    await cli("run", headlessTarget(join(work, "bl"), "baseline-vs-treatment"));
    const lines = readFileSync(join(work, "argv.log"), "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) for (const f of ["--disable-slash-commands", "--strict-mcp-config", "--tools", "disableAllHooks"]) expect(l).toContain(f);
    expect(BLINDING_ARGS).toContain("--append-system-prompt");
    for (const cwd of readFileSync(join(work, "cwd.log"), "utf8").split("\n").filter(Boolean)) expect(cwd).toMatch(/ob-eval-cell-/);
  });
  it("refuses a manifest whose artifact does not resolve, instead of running unguided", async () => {
    const dir = headlessTarget(join(work, "missing"), "baseline-vs-treatment");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), artifact: "nope.md" }));
    const r = await cli("run", dir);
    expect(r.code).toBe(2);
    expect(r.out).toContain("does not resolve");
  });
});

describe("target lookup", () => {
  it("finds a bare name under OB_EVAL_TARGETS_DIR", async () => {
    detTarget(join(work, "targets", "named"), "pass");
    process.env.OB_EVAL_TARGETS_DIR = join(work, "targets");
    expect((await cli("run", "named")).code).toBe(0);
  });
  it("finds a bare name under the project's .ouroboros/data/evals/targets", async () => {
    const repo = join(work, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    detTarget(join(repo, ".ouroboros", "data", "evals", "targets", "proj"), "pass");
    const cwd = process.cwd();
    process.chdir(repo);
    try { expect((await cli("run", "proj")).code).toBe(0); } finally { process.chdir(cwd); }
  });
  it("names where it looked when a target does not exist", async () => {
    process.env.OB_EVAL_TARGETS_DIR = join(work, "targets");
    const r = await cli("run", "ghost");
    expect(r.code).toBe(2);
    expect(r.out).toContain("no eval target named ghost");
  });
  it("defaults reports to the project's ouroboros state home", async () => {
    delete process.env.OB_EVAL_REPORTS_DIR;
    process.env.OB_STATE_HOME = join(work, "state");
    const dir = detTarget(join(work, "home-target"), "pass");
    await cli("run", dir);
    const state = readdirSync(join(work, "state"));
    expect(state.length).toBe(1);
    expect(existsSync(join(work, "state", state[0] as string, "evals", "home-target", "run-001", "REPORT.md"))).toBe(true);
  });
});

describe("usage", () => {
  it("prints usage and exits 64 without a verb or target", async () => {
    expect((await cli()).code).toBe(64);
    expect((await cli("run")).code).toBe(64);
  });
});
