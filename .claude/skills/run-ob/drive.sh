#!/usr/bin/env bash
# Drives ob in this worktree's environment on Pixie's hosted service, after `pixie-env up` made it ready. In the
# compose service `ob` (Claude Code, the repo at /repo as a one-commit git repo), it:
#   1. runs the ob command itself: `ob profile init` writes a profile for the repo, `ob part list` reads it back;
#   2. starts a real headless Claude Code session (`claude -p`, signed in with the CLAUDE_CODE_OAUTH_TOKEN secret)
#      with the plugin loaded from plugins/ouroboros, and checks from its stream-json output that the session loaded
#      the plugin, listed its skills, got ob's practices from its SessionStart hook, and ran an ob command.
# Exit 0 only when every step passed. The session's output is copied to $TMPDIR/run-ob-session.jsonl.
set -euo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel); cd "$ROOT"
OUT=${TMPDIR:-/tmp}/run-ob-session.jsonl
ENV=$(pixie-env status | awk 'NR==1{print $1}')
[ -n "$ENV" ] || { echo "FAIL: no environment for this worktree: run pixie-env up"; exit 1; }
echo "environment $ENV, service ob"
x() { pixie-env exec "$ENV" ob -- "$@"; }

# 1. The ob command, as a person runs it in a fresh repo.
x sh -c 'claude --version && node --version && git log --oneline -1' | sed 's/^/  /'
x sh -c 'rm -rf .ouroboros && node plugins/ouroboros/bin/ob profile init >/tmp/ob-init.log 2>&1 || { tail -20 /tmp/ob-init.log; exit 1; }'
x tail -1 /tmp/ob-init.log | sed 's/^/  /'
# profile init detects the project's settings but no units, so the driver records ob's own, as /ob:hello would.
x node plugins/ouroboros/bin/ob profile set units.ob '{"paths":["plugins/ouroboros/**","packages/ob-cli/**","packages/ouroboros-engine/**"]}' | sed 's/^/  /'
units=$(x node plugins/ouroboros/bin/ob part list)
echo "ob part list:"; echo "$units" | sed 's/^/  /'
grep -q '^ob ' <<<"$units" || { echo "FAIL: ob part list does not list the unit ob just set"; exit 1; }
echo "ok: ob profile init wrote a profile, ob profile set added the unit ob, ob part list read it back"

# 2. A real session. The prompt goes right after -p, since --allowedTools takes every word after it.
PROMPT='Run this exact shell command and reply with its output only: node plugins/ouroboros/bin/ob part of plugins/ouroboros/README.md'
x sh -c "timeout 300 claude -p '$PROMPT' --plugin-dir /repo/plugins/ouroboros --output-format stream-json --verbose \
  --include-hook-events --allowedTools 'Bash(node plugins/ouroboros/bin/ob:*)' > /tmp/run-ob-session.jsonl 2>/tmp/run-ob-session.err" \
  || echo "the session exited non-zero; the checks below say what it did"
x cat /tmp/run-ob-session.jsonl > "$OUT" || true
echo "session output: $(wc -l < "$OUT") lines in $OUT (redacted copy)"

# pixie-env exec redacts anything that looks like a token in what it prints, which can break the session's JSON, so
# the checks read the container's own copy and print only verdicts.
x node -e "$(cat <<'JS'
const fs = require("fs");
const lines = fs.readFileSync("/tmp/run-ob-session.jsonl", "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
let bad = 0;
const check = (ok, what) => { console.log(`${ok ? "ok" : "FAIL"}: ${what}`); if (!ok) bad++; };
const init = lines.find((x) => x.type === "system" && x.subtype === "init") ?? {};
check((init.plugins ?? []).some((p) => p.name === "ob" && /plugins\/ouroboros$/.test(p.path ?? "")), "the session loaded the plugin ob from plugins/ouroboros");
const skills = [...new Set([...(init.skills ?? []), ...(init.slash_commands ?? [])])].filter((s) => /^ob:/.test(s));
console.log(`  ob skills and commands listed: ${skills.length} (${skills.slice(0, 6).join(", ")}, ...)`);
check(skills.includes("ob:hello") && skills.includes("ob:build"), "the session lists ob's commands, ob:hello and ob:build among them");
const hooks = lines.filter((x) => x.type === "system" && x.subtype === "hook_response");
console.log(`  hooks answered: ${[...new Set(hooks.map((h) => `${h.hook_name} ${h.outcome}`))].join(", ") || "none"}`);
check(hooks.some((h) => h.hook_event === "SessionStart" && /# ob practices/.test(h.output ?? "")), "ob's SessionStart hook gave the session ob's practices");
const uses = lines.flatMap((x) => x.type === "assistant" ? (x.message?.content ?? []).filter((c) => c.type === "tool_use") : []);
const ran = uses.find((u) => u.name === "Bash" && /plugins\/ouroboros\/bin\/ob part of/.test(u.input?.command ?? ""));
const res = ran && lines.flatMap((x) => x.type === "user" ? (x.message?.content ?? []).filter((c) => c.type === "tool_result" && c.tool_use_id === ran.id) : [])[0];
const text = res ? (typeof res.content === "string" ? res.content : JSON.stringify(res.content)) : "";
console.log(`  ob command: ${ran ? ran.input.command : "(not run)"}: ${text.trim().slice(0, 120)}`);
check(!!res && !res.is_error && /\bob\b/.test(text), "the session ran ob part of, which named the unit ob");
const end = lines.find((x) => x.type === "result") ?? {};
console.log(`  result: ${end.subtype ?? "(none)"} ${String(end.result ?? "").trim().slice(0, 120)}`);
check(end.subtype === "success" && !end.is_error, "the session ended without an error");
if (!lines.length) console.log(fs.existsSync("/tmp/run-ob-session.err") ? fs.readFileSync("/tmp/run-ob-session.err", "utf8").slice(-800) : "");
process.exit(bad ? 1 : 0);
JS
)"
echo "run-ob: driven; ob works in the environment's session"
