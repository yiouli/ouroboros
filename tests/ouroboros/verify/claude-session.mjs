// The `claude-session` runner of this repository's extension: it drives a headless Claude Code with a
// plugin loaded through a case's turns, as a user would, and checks the session's last answer, the
// skills it called and the commands it ran.
//
// The session runs in a folder of the run's own, built by
// tests/ouroboros/verify/make-env.sh: Claude Code with no user customization, the plugin under test loaded with
// --plugin-dir, and a configuration folder of its own, signed in with the machine's test token from
// `claude setup-token`. It never uses the machine's own login, since the engine gives an extension a
// HOME of its own. The turns go through the engine's plugin-session driver (drive and summarize), the
// one the graded evaluations use. The transcript and a log are the run's evidence.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative, resolve } from "node:path";

const REPO = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
const MAKE_ENV = join(REPO, "tests/ouroboros/verify/make-env.sh");
const DEFAULT_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep"];
/** The time make-env.sh may take, kept back from the run's timeout for the session. */
const SETUP_MS = 30_000;

/** The machine's test token file: the default of the profile's machine.test_token_file, under the user's real home. */
const tokenFile = () => process.env.PIXIE_VERIFY_CLAUDE_TOKEN_FILE ?? join(userInfo().homedir, ".config/ouroboros/claude-test-token");

const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);

/** A substring, or `/a regular expression/` with its flags. */
function holds(text, want) {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(want);
  return m ? new RegExp(m[1], m[2]).test(text) : text.includes(want);
}

export async function runSession(req) {
  const run = req.case?.run ?? {};
  const turns = list(run.turns);
  if (!Array.isArray(run.turns) || !turns.length || turns.some((t) => !t.trim())) throw new Error("the case's run.turns must be a list of what the user says, at least one");
  const root = req.target?.root ?? REPO;
  const plugin = resolve(root, run.plugin ?? "plugins/ouroboros");
  if (!existsSync(join(plugin, ".claude-plugin"))) throw new Error(`run.plugin names ${relative(root, plugin) || "."}, which holds no .claude-plugin folder`);
  const token = tokenFile();
  let st;
  try { st = statSync(token); } catch { throw new Error(`no Claude Code test token at ${token}: save one from claude setup-token there, in your own terminal, mode 0600`); }
  if (!st.size) throw new Error(`${token} is empty: save a token from claude setup-token there`);
  const secret = readFileSync(token, "utf8").split("\n")[0].trim();
  const scrub = (text) => (secret ? String(text).split(secret).join("[token]") : String(text));

  const outDir = req.outDir;
  const folder = join(outDir, "session");
  mkdirSync(folder, { recursive: true });
  if (run.fixture !== undefined) cpSync(resolve(root, String(run.fixture)), folder, { recursive: true });
  execFileSync("bash", [MAKE_ENV, folder, "--plugin-dir", plugin, "--token-file", token], { stdio: ["ignore", "ignore", "pipe"], timeout: SETUP_MS });

  const { drive, summarize } = await import("../lib/drive.mjs");
  const timeoutMs = Math.max(10_000, (req.timeoutMs ?? 600_000) - SETUP_MS);
  const args = ["--model", String(run.model ?? "sonnet"), "--allowedTools", (run.allowed_tools ? list(run.allowed_tools) : DEFAULT_TOOLS).join(",")];
  const started = Date.now();
  const r = await drive({ bin: join(folder, "bin/claude"), cwd: folder, turns, args, env: process.env, timeoutMs });
  const tookMs = Date.now() - started;
  const s = summarize(r.events);

  writeFileSync(join(outDir, "transcript.jsonl"), scrub(r.events.map((e) => JSON.stringify(e)).join("\n")));
  writeFileSync(join(outDir, "session.log"), scrub([
    `turns: ${turns.length}, exit: ${r.code}, took: ${Math.round(tookMs / 1000)} s${r.error ? `, ${r.error}` : ""}`,
    `skills: ${s.skills.join(", ") || "none"}`,
    ...s.bash.map((b) => `bash: ${b}`),
    `final: ${s.final}`,
    ...(r.stderr.trim() ? ["--- stderr ---", r.stderr.trim()] : []),
  ].join("\n") + "\n"));
  const evidence = [{ kind: "file", path: "transcript.jsonl" }, { kind: "log", path: "session.log" }];

  const at = new Date(started).toISOString();
  const steps = [{ id: "session", role: "action", status: r.error ? "failed" : "ok", expected: `the session answers ${turns.length} turn${turns.length === 1 ? "" : "s"}`, seen: scrub(r.error ?? `answered ${turns.length} turn${turns.length === 1 ? "" : "s"}`), at, tookMs }];
  // A session that did not run to its end is no evidence about the plugin either way.
  if (r.error) return { verdict: "error", failedStep: "session", steps, summary: scrub(r.error), evidence };

  const expect = run.expect ?? {};
  const finals = list(expect.final);
  if (finals.length) {
    const missed = finals.filter((w) => !holds(s.final, w));
    steps.push({ id: "final", role: "expectation", status: missed.length ? "failed" : "ok", expected: `the last answer holds ${finals.join(" and ")}`, seen: scrub(s.final.slice(0, 500)), at });
  }
  for (const skill of list(expect.skills)) {
    const bare = (name) => name.replace(/^[^:]+:/, "");
    const called = s.skills.some((x) => bare(x) === bare(skill));
    steps.push({ id: `skill ${skill}`, role: "expectation", status: called ? "ok" : "failed", expected: `the session calls ${skill}`, seen: `it called ${s.skills.join(", ") || "no skill"}`, at });
  }
  for (const [i, want] of list(expect.bash).entries()) {
    const ran = s.bash.find((b) => b.includes(want));
    steps.push({ id: `bash ${i + 1}`, role: "expectation", status: ran ? "ok" : "failed", expected: `a Bash command holds ${want}`, seen: scrub(ran ?? `${s.bash.length} Bash command${s.bash.length === 1 ? "" : "s"}, none holding it`), at });
  }
  const failed = steps.find((x) => x.status === "failed");
  return failed
    ? { verdict: "fail", failedStep: failed.id, steps, summary: `Fails at ${failed.id}: ${failed.seen}`, evidence }
    : { verdict: "pass", steps, summary: `Passes: ${steps.length - 1} expectation${steps.length === 2 ? "" : "s"} held over ${turns.length} turn${turns.length === 1 ? "" : "s"}`, evidence };
}
