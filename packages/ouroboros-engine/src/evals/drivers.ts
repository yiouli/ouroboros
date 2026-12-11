/**
 * The drivers that put an agent under test, plus fixture install. Ported from eval-kit's
 * drivers.mjs and install.mjs.
 *
 *   in-process  no nested agent: the engine writes each case's task.json and prints a TASK READY
 *               block; the driving agent works each case with its own tools, then grading reads
 *               the state it left.
 *   headless    one blind `claude -p` per (scenario, condition, sample). `claude` is invoked by
 *               bare name so a fake on PATH stands in for the hermetic tests.
 *
 * The plugin-session driver, which runs a real Claude Code with a plugin loaded, is in
 * plugin-session.ts.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sh } from "./util.js";

export interface Case { id: string; name?: string; fixtureDir: string | null; prompt: string }

export function runInProcess(cases: Case[], runDir: string): string {
  mkdirSync(runDir, { recursive: true });
  const lines = ["=== EVAL TASK READY ===", `run dir: ${runDir}`, ""];
  for (const c of cases) {
    const caseDir = join(runDir, `case-${c.id}`);
    mkdirSync(caseDir, { recursive: true });
    writeFileSync(join(caseDir, "task.json"), `${JSON.stringify(c, null, 2)}\n`);
    lines.push(`case ${c.id} (${c.name ?? ""}):`);
    if (c.fixtureDir) lines.push(`  fixture: ${c.fixtureDir}`);
    lines.push(`  task:    ${join(caseDir, "task.json")}`, "");
  }
  lines.push("Follow each task above with your own tools, then run: ob-engine eval grade <target>");
  return lines.join("\n");
}

/** Runs a target's fixture builder script, which scaffolds a throwaway working directory. */
export function buildFixture(script: string, destDir: string, args: string[] = []): string {
  mkdirSync(dirname(destDir), { recursive: true });
  sh("bash", [script, destDir, ...args]);
  return destDir;
}

/** Copies the artifact under test into a fixture, so the agent loads the real thing. */
export function installArtifact(fixtureDir: string, artifactPath: string, destRel: string): string {
  const dest = join(fixtureDir, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(artifactPath, dest);
  return dest;
}

/**
 * Flags that make a headless cell blind. Without them the cell inherits the user's skills (the one
 * under test included), MCP servers, file access and hooks, so both arms get the real instructions
 * and a degraded artifact scores the same as the real one. Blinding cannot be turned off, because
 * an unblinded cell produces a number that looks like a measurement and is not one.
 */
export const BLINDING_ARGS = [
  "--disable-slash-commands",
  "--strict-mcp-config",
  "--tools", "",
  "--append-system-prompt",
  "You have no tools in this session. You cannot read files, search, or run commands. Answer using only the text of the prompt and your own knowledge, and never attempt a tool call.",
  "--settings", '{"disableAllHooks":true}',
];

export interface CellResult { stdout: string; ok: boolean; code: number; timedOut: boolean; elapsedMs: number; stderrTail: string; error?: Error | undefined }

/** One blind agent turn, run outside the checkout so its instruction files do not leak in. */
export function runHeadless({ prompt, model, timeoutSeconds = 180 }: { prompt: string; model?: string | undefined; timeoutSeconds?: number }): Promise<CellResult> {
  const args = ["-p", prompt, ...BLINDING_ARGS];
  if (model) args.push("--model", model);
  return new Promise((resolve) => {
    const child = spawn("claude", args, { stdio: ["ignore", "pipe", "pipe"], cwd: mkdtempSync(join(tmpdir(), "ob-eval-cell-")) });
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutSeconds * 1000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    const finish = (f: { ok: boolean; code: number; error?: Error | undefined }) => resolve({ stdout, timedOut, elapsedMs: Date.now() - startedAt, stderrTail: stderr, ...f });
    child.on("error", (error) => { clearTimeout(timer); finish({ ok: false, code: -1, error }); });
    child.on("close", (code) => { clearTimeout(timer); finish({ ok: code === 0 && !timedOut, code: code ?? -1, error: timedOut ? new Error("timeout") : undefined }); });
  });
}

/** Order-preserving map with at most `limit` workers in flight. */
export async function pooledMap<T, R>(items: T[], limit: number, worker: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await worker(items[i] as T, i); }
  }));
  return results;
}

/** One headless prompt: the artifact as guidance in the treatment arm only, then the scenario. */
export function buildHeadlessPrompt({ artifactText, frame, scenarioText, outputContract, condition }: { artifactText: string; frame: string; scenarioText: string; outputContract: string; condition: string }): string {
  const parts: string[] = [];
  if (condition === "treatment" && artifactText) parts.push("Your project provides the following guidance. Follow it.", "", "=== GUIDANCE START ===", artifactText, "=== GUIDANCE END ===", "");
  if (frame) parts.push(frame, "");
  parts.push("A teammate asks:", `"${scenarioText}"`, "", outputContract);
  return parts.join("\n");
}
