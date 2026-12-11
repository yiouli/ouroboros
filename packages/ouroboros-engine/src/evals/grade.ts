/**
 * The grader loader, the one evaluation pipeline every subcommand and every teeth source runs
 * through, the report writer, and the four teeth sources. Ported from eval-kit's grade.mjs,
 * report.mjs and teeth.mjs. One pipeline means a mutant, a pre-change artifact and a
 * baseline/treatment swap all exercise the same grading code as a real run.
 *
 * A target's grader module exports the hook its driver needs:
 *   gradeDeterministic(ctx) -> [{ id, pass, detail? }]    deterministic
 *   gradeSample(scenario, parsed, ctx) -> boolean          headless
 *   gradeCase(caseCtx) -> { pass, detail? }                in-process
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildHeadlessPrompt, type CellResult, pooledMap, runHeadless } from "./drivers.js";
import type { Config, Manifest } from "./manifest.js";
import { fileExists, type Json, OUTPUT_CONTRACT, parseContract, passFraction, passRate, pct, readJson, resolveArtifactPath, type Scenario, toScenarioList } from "./util.js";

export type Grader = {
  gradeDeterministic?: (ctx: Json) => { id: string; pass: boolean; detail?: string }[];
  gradeSample?: (scenario: Scenario, parsed: Json, ctx: Json) => boolean;
  gradeCase?: (ctx: Json) => { pass: boolean; detail?: string };
};
export type Mutant = "always-pass" | "always-fail" | null;
export interface EvalContext {
  targetDir: string;
  manifest: Manifest;
  cfg: Config;
  grader: Grader;
  scenarios: Scenario[];
  artifactPath: string | null;
  samples: number;
  runDir: string;
  condition?: "baseline" | "treatment";
  mutant?: Mutant;
  broken?: boolean;
  frame?: string;
}
export interface Row { id: string; pass: boolean; axis?: Json; rate?: number | null; samples?: { pass: boolean }[]; detail?: string | undefined }
export interface Evaluation { rows: Row[]; rate: number | null; detail: { id: string; samples: Json[] }[] }

export async function loadGrader(targetDir: string, graderFile: string): Promise<Grader> {
  const path = join(targetDir, graderFile);
  if (!fileExists(path)) throw new Error(`no grader at ${path}`);
  return (await import(pathToFileURL(path).href)) as Grader;
}

export function loadScenarios(targetDir: string, scenariosFile: string): Scenario[] {
  const path = join(targetDir, scenariosFile);
  return fileExists(path) ? toScenarioList(readJson(path)) : [];
}

/** A mutant forces every verdict, so a suite that grades for real must flip under each one. */
export function applyMutant(pass: boolean, mutant: Mutant | undefined): boolean {
  if (mutant === "always-pass") return true;
  if (mutant === "always-fail") return false;
  return pass;
}

export async function runEvaluation(opts: EvalContext): Promise<Evaluation> {
  if (opts.manifest.driver === "deterministic") return evaluateDeterministic(opts);
  if (opts.manifest.driver === "headless") return evaluateHeadless(opts);
  if (opts.manifest.driver === "in-process") return evaluateInProcess(opts);
  throw new Error(`unknown driver ${opts.manifest.driver as string}`);
}

function evaluateDeterministic(o: EvalContext): Evaluation {
  if (typeof o.grader.gradeDeterministic !== "function") throw new Error("deterministic driver needs the grader to export gradeDeterministic");
  const raw = o.grader.gradeDeterministic({ targetDir: o.targetDir, scenarios: o.scenarios, runDir: o.runDir, broken: o.broken });
  const rows = raw.map((r) => ({ ...r, pass: applyMutant(r.pass, o.mutant) }));
  return { rows, rate: passRate(rows), detail: [] };
}

async function evaluateHeadless(o: EvalContext): Promise<Evaluation> {
  const gradeSample = o.grader.gradeSample;
  if (typeof gradeSample !== "function") throw new Error("headless driver needs the grader to export gradeSample");
  const condition = o.condition ?? "treatment";
  const artifactText = o.artifactPath && fileExists(o.artifactPath) ? readFileSync(o.artifactPath, "utf8") : "";
  const generic = o.cfg.outputContract !== "none";
  const cells = o.scenarios.flatMap((scenario) => Array.from({ length: o.samples }, (_, i) => ({ scenario, n: i + 1 })));
  const results = await pooledMap(cells, o.cfg.maxParallel, async ({ scenario, n }) => {
    const prompt = buildHeadlessPrompt({ artifactText, frame: o.frame ?? scenario.frame ?? "", scenarioText: scenario.message ?? scenario.prompt ?? "", outputContract: generic ? OUTPUT_CONTRACT : "", condition });
    const cellName = `${scenario.id}__${condition}__${n}`;
    const cell = await runCellWithHangRetry(prompt, o.cfg, o.runDir, cellName);
    writeRaw(join(o.runDir, "raw"), `${cellName}.txt`, cell.stdout);
    if (!cell.ok || !cell.stdout.trim()) writeCellFailure(o.runDir, cellName, cell);
    const parsed = generic ? parseContract(cell.stdout) : null;
    const gradable = generic ? Boolean(parsed?.parsedOk) : Boolean(cell.stdout.trim());
    const real = gradable ? Boolean(gradeSample(scenario, parsed, { targetDir: o.targetDir, full: cell.stdout })) : false;
    return { id: scenario.id, n, pass: applyMutant(real, o.mutant), primary: parsed?.primary ?? null };
  });
  const rows: Row[] = [];
  const detail: Evaluation["detail"] = [];
  for (const s of o.scenarios) {
    const mine = results.filter((c) => c.id === s.id);
    const samples = mine.map((c) => ({ pass: c.pass }));
    rows.push({ id: s.id, axis: s.axis, pass: (passRate(samples) ?? 0) >= 0.5, rate: passRate(samples), samples });
    detail.push({ id: s.id, samples: mine.map((c) => ({ cond: condition, n: c.n, pass: c.pass, primary: c.primary })) });
  }
  return { rows, rate: passRate(rows.flatMap((r) => r.samples ?? [])), detail };
}

function evaluateInProcess(o: EvalContext): Evaluation {
  const gradeCase = o.grader.gradeCase;
  if (typeof gradeCase !== "function") throw new Error("in-process driver needs the grader to export gradeCase");
  let caseDirs: string[] = [];
  try { caseDirs = readdirSync(o.runDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("case-")).map((d) => join(o.runDir, d.name)); } catch { /* no run */ }
  const rows: Row[] = [];
  for (const caseDir of caseDirs) {
    const taskPath = join(caseDir, "task.json");
    if (!fileExists(taskPath)) continue;
    const task = readJson(taskPath);
    const res = gradeCase({ ...task, caseDir, targetDir: o.targetDir });
    rows.push({ id: task.id, pass: applyMutant(Boolean(res.pass), o.mutant), detail: res.detail });
  }
  return { rows, rate: passRate(rows), detail: [] };
}

/** A cell that hung with no output is a stuck session, not an answer, so it is rerun. */
async function runCellWithHangRetry(prompt: string, cfg: Config, runDir: string, cellName: string): Promise<CellResult> {
  for (let attempt = 1; ; attempt++) {
    const cell = await runHeadless({ prompt, model: cfg.model, timeoutSeconds: cfg.timeoutSeconds });
    if (!(cell.timedOut && !cell.stdout.trim()) || attempt > cfg.hangRetries) return cell;
    writeCellFailure(runDir, `${cellName}__hang${attempt}`, cell);
  }
}

function writeCellFailure(runDir: string, cellName: string, cell: CellResult): void {
  const dir = join(runDir, "cell-failures");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${cellName}.json`), `${JSON.stringify({ code: cell.code, timedOut: cell.timedOut, elapsedMs: cell.elapsedMs, error: cell.error?.message ?? null, stdoutChars: cell.stdout.length, stderrTail: cell.stderrTail }, null, 2)}\n`);
}
function writeRaw(rawDir: string, name: string, text: string): void {
  mkdirSync(rawDir, { recursive: true });
  writeFileSync(join(rawDir, name), text ?? "");
}

// Reports: a REPORT.md for people and a results.json for machines, in the run directory.
export interface Report { target: string; kind?: string; method?: string; rows: Json[]; verdict?: { ok: boolean; lines: string[] }; detail?: Json[] }
export function writeReport(runDir: string, report: Report): { reportPath: string; resultsPath: string; passCount: number; total: number; markdown: string } {
  const rows = report.rows ?? [];
  const md: string[] = [`# ${report.target}: eval report`, ""];
  if (report.kind) md.push(`kind: \`${report.kind}\``);
  md.push(`run dir: \`${runDir}\``, "");
  if (report.method) md.push(report.method, "");
  const fmtRate = (r: Json) => (r === undefined ? "" : r && typeof r === "object" && "rate" in r ? `${pct(r.rate)} (${r.fraction ?? passFraction(r.samples)})` : pct(r));
  if (rows.some((r) => r.baseline !== undefined || r.treatment !== undefined)) {
    md.push("| id | axis | baseline | treatment | verdict |", "|----|------|----------|-----------|---------|");
    for (const r of rows) md.push(`| ${r.id} | ${r.axis ?? ""} | ${fmtRate(r.baseline)} | ${fmtRate(r.treatment)} | ${r.verdict ?? ""} |`);
  } else {
    md.push("| id | verdict |", "|----|---------|");
    for (const r of rows) md.push(`| ${r.id} | ${r.pass ? "PASS" : "FAIL"} |`);
  }
  md.push("");
  if (report.verdict) {
    md.push("## Verdict", "", ...report.verdict.lines.map((l) => `- ${l}`), "", `**${report.verdict.ok ? "ALL GREEN" : "SUITE RED"}**`, "");
  }
  if (report.detail) {
    md.push("## Per-sample detail", "");
    for (const d of report.detail) {
      md.push(`### ${d.id}`, "");
      for (const s of d.samples ?? []) md.push(`- ${s.cond ?? ""} #${s.n} ${s.pass ? "PASS" : "FAIL"}, primary \`${s.primary ?? ""}\``);
      md.push("");
    }
  }
  const markdown = `${md.join("\n")}\n`;
  const reportPath = join(runDir, "REPORT.md");
  const resultsPath = join(runDir, "results.json");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(reportPath, markdown);
  writeFileSync(resultsPath, `${JSON.stringify(report, null, 2)}\n`);
  const isPass = (v: string) => /✓|PASS/i.test(v) && !/RED|FAIL/i.test(v);
  return { markdown, reportPath, resultsPath, passCount: rows.filter((r) => (r.verdict ? isPass(r.verdict) : r.pass)).length, total: rows.length };
}

// Teeth: does the eval discriminate, or would it pass no matter what? Each source runs the same
// pipeline under two conditions and asserts the verdict flips.
export interface TeethVerdict { source: string; ok: boolean; lines: string[]; detail: Json }

/** Scenarios marked teethRelevant (cases a human correction made load-bearing), else all. */
export function teethScenarios(scenarios: Scenario[]): Scenario[] {
  const marked = scenarios.filter((s) => s.teethRelevant === true);
  return marked.length ? marked : scenarios;
}

export async function runTeeth(raw: EvalContext): Promise<TeethVerdict> {
  const subset = teethScenarios(raw.scenarios);
  const ctx = subset === raw.scenarios ? raw : { ...raw, scenarios: subset };
  const first = subset === raw.scenarios ? [] : [`teeth subset: ${subset.length}/${raw.scenarios.length} scenarios marked teethRelevant`];
  const r = await dispatchTeeth(ctx);
  return { ...r, lines: [...first, ...r.lines] };
}

const fmt = (rate: number | null | undefined) => (rate === null || rate === undefined ? "n/a" : rate.toFixed(2));

async function dispatchTeeth(ctx: EvalContext): Promise<TeethVerdict> {
  const { cfg, manifest } = ctx;
  const run = (extra: Partial<EvalContext>) => runEvaluation({ ...ctx, mutant: null, ...extra });
  switch (manifest.teeth.source) {
    case "baseline-vs-treatment": {
      const b = await run({ condition: "baseline" });
      const t = await run({ condition: "treatment" });
      const ok = b.rate !== null && t.rate !== null && b.rate <= cfg.baselineMax && t.rate >= cfg.treatmentMin;
      return { source: "baseline-vs-treatment", ok, lines: [`baseline rate ${fmt(b.rate)} (need <= ${cfg.baselineMax})`, `treatment rate ${fmt(t.rate)} (need >= ${cfg.treatmentMin})`], detail: { baseline: b.rate, treatment: t.rate } };
    }
    case "pre-change-file": {
      // An unresolved pre-change file would run unguided, score low and pass teeth for the wrong
      // reason, so it fails loudly.
      const pre = resolveArtifactPath(manifest.teeth.preChangeArtifact, ctx.targetDir);
      if (!pre || !fileExists(pre)) throw new Error(`teeth.preChangeArtifact does not resolve: ${pre}`);
      const cur = await run({ condition: "treatment" });
      const old = await run({ condition: "treatment", artifactPath: pre });
      const ok = cur.rate !== null && old.rate !== null && cur.rate >= cfg.treatmentMin && old.rate <= cfg.baselineMax;
      return { source: "pre-change-file", ok, lines: [`current artifact rate ${fmt(cur.rate)} (need >= ${cfg.treatmentMin})`, `pre-change artifact rate ${fmt(old.rate)} (need <= ${cfg.baselineMax})`], detail: { current: cur.rate, preChange: old.rate } };
    }
    case "mutant-cmd": {
      const mutants = (manifest.teeth.mutants ?? ["always-pass", "always-fail"]) as Exclude<Mutant, null>[];
      const real = await run({ condition: "treatment" });
      const rates: Record<string, number | null> = {};
      for (const m of mutants) rates[m] = (await runEvaluation({ ...ctx, condition: "treatment", mutant: m })).rate;
      const ok = (!("always-pass" in rates) || rates["always-pass"] === 1) && (!("always-fail" in rates) || rates["always-fail"] === 0);
      return { source: "mutant-cmd", ok, lines: [`real rate ${fmt(real.rate)}`, ...mutants.map((m) => `mutant ${m} rate ${fmt(rates[m])} (${m === "always-pass" ? "need 1" : "need 0"})`)], detail: { real: real.rate, mutants: rates } };
    }
    case "broken-flag": {
      const normal = await run({ broken: false });
      const broken = await run({ broken: true });
      const ok = normal.rate !== null && broken.rate !== null && normal.rate >= cfg.treatmentMin && broken.rate <= cfg.baselineMax;
      return { source: "broken-flag", ok, lines: [`normal rate ${fmt(normal.rate)} (need >= ${cfg.treatmentMin})`, `--broken rate ${fmt(broken.rate)} (need <= ${cfg.baselineMax})`], detail: { normal: normal.rate, broken: broken.rate } };
    }
  }
  throw new Error(`unknown teeth source ${manifest.teeth.source as string}`);
}
