// Shared by the e2e suites: run one headless plugin session in a repo with the fake world wired.
// With answers ([{ match, pick }], as the eval driver takes them), the session's AskUserQuestion
// calls are answered by tests/ouroboros/lib/answer-questions.mjs. Each turn waits while one of
// /ob:hello's background lanes runs in the session's state folder.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { drive } from "../lib/drive.mjs";
import { lanesRunning, questionAnswering } from "../../../plugins/ouroboros/bin/ob-engine";
import { claudeBin, ISOLATION_ARGS, PLUGIN, REPO } from "../lib/ob-eval.mjs";

export async function session({ repo, state, env: extra = {}, slackState, turns, answers, timeoutMs = 30 * 60_000 }) {
  const mcp = JSON.parse(execFileSync(join(PLUGIN, "bin/ob"), ["mcp-config"]).toString());
  if (slackState) mcp.mcpServers.slack = { command: process.execPath, args: [join(REPO, "tests/ouroboros/lib/fake-slack-mcp.mjs")], env: { OB_FAKE_SLACK_STATE: slackState } };
  const tag = Date.now();
  writeFileSync(join(state, `mcp-${tag}.json`), JSON.stringify(mcp));
  const asking = answers ? questionAnswering(state, answers, join(REPO, "tests/ouroboros/lib/answer-questions.mjs")) : undefined;
  writeFileSync(join(state, "settings.json"), JSON.stringify({ disableClaudeAiConnectors: true, ...(asking ? { hooks: asking.hooks } : {}) }));
  const env = { ...process.env, OB_STATE_HOME: state, ...extra, ...(asking?.env ?? {}) };
  // The branch's own ob goes ahead of any ob this machine has installed.
  env.PATH = `${extra.PATH_PREPEND ? `${extra.PATH_PREPEND}:` : ""}${join(PLUGIN, "bin")}:${process.env.PATH}`;
  delete env.PATH_PREPEND;
  // The session signs in with CLAUDE_CODE_OAUTH_TOKEN where the machine gives one, as the hosted environment does.
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete env[k];
  const held = turns.map((t) => { const turn = typeof t === "string" ? { text: t } : t; return { ...turn, ready: () => (turn.ready ? turn.ready() : true) && !lanesRunning(state) }; });
  const r = await drive({ bin: claudeBin(), cwd: repo, env, turns: held, timeoutMs,
    args: ["--plugin-dir", PLUGIN, "--model", process.env.OB_E2E_MODEL ?? "sonnet", "--settings", join(state, "settings.json"), "--strict-mcp-config", "--mcp-config", join(state, `mcp-${tag}.json`), "--dangerously-skip-permissions", ...ISOLATION_ARGS, ...(asking?.args ?? [])] });
  writeFileSync(join(state, `transcript-${tag}.jsonl`), r.events.map((e) => JSON.stringify(e)).join("\n"));
  return r;
}

export function checker() {
  const checks = [];
  const check = (name, cond, detail = "") => { console.log(`  ${cond ? "ok  " : "FAIL"}  ${name}${cond || !detail ? "" : `: ${String(detail).slice(0, 400)}`}`); checks.push({ name, ok: Boolean(cond), ...(cond || !detail ? {} : { detail: String(detail).slice(0, 400) }) }); };
  return { check, ok: () => checks.every((c) => c.ok), checks };
}
