/**
 * `ob-engine eval <verb> ...`: the evals module's CLI. The verbs are eval-kit's, over a target
 * directory (manifest.json, scenarios.json, grade.mjs), plus `plugin`, which runs plugin-session
 * targets.
 *
 *   build  <target>          in-process: scaffold each case and print a TASK READY block
 *   run    <target>          run end to end (headless or deterministic) and write a report
 *   grade  <target> [run]    grade a worked in-process run; for other drivers, the same as run
 *   teeth  <target>          run the manifest's teeth source and print TEETH or NO TEETH
 *   blind  <target>          write scenarios-blind.json with the answer key stripped
 *   report <target> [run]    print where a run's report is and its verdict
 *   plugin --root D --plugin P <targets...>|--all   plugin-session targets (plugin-session.ts)
 *
 * Flags: --samples N  --model NAME  --run-id ID  --out DIR  --broken  --treatment-only
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildFixture, installArtifact, runInProcess } from "./drivers.js";
import { type EvalContext, loadGrader, loadScenarios, type Row, runEvaluation, runTeeth, writeReport } from "./grade.js";
import { effectiveConfig, loadManifest } from "./manifest.js";
import { pluginCli } from "./plugin-session.js";
import { allocateRun, fileExists, latestRun, loadCoreEnv, readJson, reportsDirFor, resolveArtifactPath, resolveTargetDir, stripBlind, writeJson } from "./util.js";

export const EVAL_VERBS = ["build", "run", "grade", "teeth", "blind", "report", "plugin"] as const;
export const EVAL_USAGE = "usage: ob-engine eval <build|run|grade|teeth|blind|report> <target> [--samples N] [--model NAME] [--run-id ID] [--out DIR] [--broken] [--treatment-only]\n       ob-engine eval plugin --root <tests dir> --plugin <plugin dir> <target or skill>... | --all";

type Io = { out: (s: string) => void; err: (s: string) => void };
interface Args { _: string[]; samples?: number; model?: string; runId?: string; out?: string; broken?: boolean; treatmentOnly?: boolean }

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] as string;
    if (x === "--samples") a.samples = Number.parseInt(argv[++i] ?? "", 10);
    else if (x === "--model") a.model = argv[++i] as string;
    else if (x === "--run-id") a.runId = argv[++i] as string;
    else if (x === "--out") a.out = argv[++i] as string;
    else if (x === "--broken") a.broken = true;
    else if (x === "--treatment-only") a.treatmentOnly = true;
    else a._.push(x);
  }
  return a;
}

async function loadTarget(name: string, args: Args) {
  const targetDir = resolveTargetDir(name);
  const manifest = loadManifest(targetDir);
  const cfg = effectiveConfig(manifest, loadCoreEnv(), { samples: args.samples, model: args.model });
  const grader = await loadGrader(targetDir, cfg.graderFile);
  const scenarios = loadScenarios(targetDir, cfg.scenariosFile);
  const artifactPath = resolveArtifactPath(manifest.artifact, targetDir);
  // A declared artifact that does not resolve would turn every treatment cell into a baseline
  // cell, and the eval would measure nothing. That is a fatal configuration error.
  if (artifactPath && !fileExists(artifactPath)) throw new Error(`manifest.artifact does not resolve: ${artifactPath} (declare a skill's file as "@skills/<name>/FILE.md")`);
  return { targetDir, manifest, cfg, grader, scenarios, artifactPath, reportsDir: args.out ?? reportsDirFor(targetDir) };
}
type Target = Awaited<ReturnType<typeof loadTarget>>;
const ctxOf = (t: Target, runDir: string, extra: Partial<EvalContext> = {}): EvalContext => ({ targetDir: t.targetDir, manifest: t.manifest, cfg: t.cfg, grader: t.grader, scenarios: t.scenarios, artifactPath: t.artifactPath, samples: t.cfg.samples, runDir, ...extra });

function finish(io: Io, runDir: string, t: Target, rows: Row[] | { id: string; pass: boolean }[], method: string, detail: unknown[] = [], what = "scenarios"): number {
  const passCount = rows.filter((r) => r.pass).length;
  const ok = passCount === rows.length && rows.length > 0;
  const r = writeReport(runDir, { target: t.manifest.name, kind: t.manifest.kind, method, rows, detail, verdict: { ok, lines: [`${passCount}/${rows.length} ${what} pass`] } });
  io.out(`report: ${r.reportPath}`);
  io.out(`${passCount}/${rows.length} pass -> ${ok ? "ALL GREEN" : "SUITE RED"}`);
  return ok ? 0 : 1;
}

async function cmdBuild(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  if (t.manifest.driver !== "in-process") { io.out(`driver is "${t.manifest.driver}"; use \`ob-engine eval run ${name}\` (build is for in-process targets).`); return 0; }
  const { runDir } = allocateRun(t.reportsDir, "run");
  const cases = t.scenarios.map((s) => {
    let fixtureDir: string | null = null;
    if (t.manifest.fixture) {
      fixtureDir = buildFixture(join(t.targetDir, t.manifest.fixture), join(runDir, `case-${s.id}`, "fixture"), [s.scenario ?? s.id]);
      if (t.artifactPath && t.manifest.artifactInstall) installArtifact(fixtureDir, t.artifactPath, t.manifest.artifactInstall);
    }
    return { id: s.id, name: s.name, fixtureDir, prompt: s.prompt ?? s.message ?? "" };
  });
  io.out(runInProcess(cases, runDir));
  return 0;
}

async function cmdRun(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  const { runId, runDir } = allocateRun(t.reportsDir, "run");
  io.out(`run: ${runId}`);
  if (t.manifest.driver === "headless") {
    // The verdict reads only the treatment, so --treatment-only skips a baseline that cannot change it.
    const baseline = args.treatmentOnly ? { rows: [] as Row[] } : await runEvaluation(ctxOf(t, runDir, { condition: "baseline" }));
    const treatment = await runEvaluation(ctxOf(t, runDir, { condition: "treatment" }));
    const rows = t.scenarios.map((s) => {
      const b = baseline.rows.find((r) => r.id === s.id);
      const tr = treatment.rows.find((r) => r.id === s.id);
      const pass = (tr?.rate ?? 0) >= t.cfg.treatmentMin;
      return { id: s.id, axis: s.axis, baseline: { rate: b?.rate ?? null, samples: b?.samples }, treatment: { rate: tr?.rate ?? null, samples: tr?.samples }, verdict: pass ? "PASS ✓" : "FAIL", pass };
    });
    return finish(io, runDir, t, rows, "Each cell is an independent blind agent run; baseline = scenario only, treatment = artifact prepended. Grading is deterministic over the declared PRIMARY_ACTION / ALL_COMMANDS.", treatment.detail);
  }
  if (t.manifest.driver === "deterministic") {
    const res = await runEvaluation(ctxOf(t, runDir, { condition: "treatment", broken: Boolean(args.broken) }));
    return finish(io, runDir, t, res.rows.map((r) => ({ id: r.id, pass: r.pass })), "Deterministic grader over the target fixtures. No agent, no model.");
  }
  io.err(`driver "${t.manifest.driver}" uses \`ob-engine eval build\` then \`ob-engine eval grade\`.`);
  return 2;
}

async function cmdGrade(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  if (t.manifest.driver !== "in-process") return cmdRun(io, name, args);
  const runId = args.runId ?? latestRun(t.reportsDir);
  if (!runId) { io.err("no run to grade; run `ob-engine eval build` first"); return 2; }
  const runDir = join(t.reportsDir, runId);
  const res = await runEvaluation(ctxOf(t, runDir, { condition: "treatment" }));
  return finish(io, runDir, t, res.rows.map((r) => ({ id: r.id, pass: r.pass })), "In-process driver: the driving agent worked each case; graded off the state left in each fixture.", [], "cases");
}

async function cmdTeeth(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  const { runDir } = allocateRun(t.reportsDir, "teeth");
  const v = await runTeeth(ctxOf(t, runDir));
  io.out(`teeth source: ${v.source}`);
  for (const l of v.lines) io.out(`  ${l}`);
  io.out(v.ok ? "TEETH ✓" : "NO TEETH ✗");
  writeJson(join(runDir, "teeth.json"), v);
  return v.ok ? 0 : 1;
}

async function cmdBlind(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  const blind = stripBlind(readJson(join(t.targetDir, t.cfg.scenariosFile)), t.cfg.blindDropFields);
  const outPath = args.out ?? join(t.targetDir, "scenarios-blind.json");
  writeFileSync(outPath, `${JSON.stringify(blind, null, 2)}\n`);
  io.out(`blind file: ${outPath} (${Object.keys(blind).length} scenarios, dropped: ${t.cfg.blindDropFields.join(", ")})`);
  return 0;
}

async function cmdReport(io: Io, name: string, args: Args): Promise<number> {
  const t = await loadTarget(name, args);
  const runId = args.runId ?? latestRun(t.reportsDir);
  if (!runId) { io.err("no runs found"); return 2; }
  const runDir = join(t.reportsDir, runId);
  io.out(`run: ${runId}`);
  io.out(`report: ${join(runDir, "REPORT.md")}`);
  try { const r = readJson(join(runDir, "results.json")); if (r.verdict) io.out(r.verdict.ok ? "ALL GREEN" : "SUITE RED"); } catch { io.err("no results.json in that run"); return 2; }
  return 0;
}

const COMMANDS = { build: cmdBuild, run: cmdRun, grade: cmdGrade, teeth: cmdTeeth, blind: cmdBlind, report: cmdReport } as const;

export async function evalCli(argv: string[], io: Io): Promise<number> {
  if (argv[0] === "plugin") return pluginCli(argv.slice(1), io.out, io.err);
  const args = parseArgs(argv);
  const [cmd, target] = args._;
  const fn = cmd ? COMMANDS[cmd as keyof typeof COMMANDS] : undefined;
  if (!fn || !target) { io.err(EVAL_USAGE); return 64; }
  try { return await fn(io, target, args); } catch (e) { io.err(`ob-engine eval ${cmd}: ${(e as Error).message}`); return 2; }
}
