#!/usr/bin/env bash
# run.sh: hermetic tests for the repo-neutral customization-audit engine.
#
# Builds a fake home (AUDIT_HOME) holding a tracked toolkit, a git repo with an
# origin/main ref, a ~/.claude with skills, agents, hooks and settings, and
# three fixture transcripts. Runs against the _dummy profile only, with the LLM
# replaced by a stub (AUDIT_LLM_CMD), so no network and no claude -p.
#
# Coverage:
#   Happy: scan counts every load marker kind exactly once per transcript.
#   Happy: classify homes each item (tracked, repo:origin/main, local-untracked,
#          configured-but-unused agent from inventory).
#   Happy: --since drops the old transcript; --cwd-match narrows by cwd.
#   Happy: --untracked-only excludes tracked items from judge and report.
#   Happy: report writes both files; overrides land in the readable report.
#   Happy: usage mode passes invocation args to the judge prompt.
#   TEETH 1: an unknown profile exits non-zero.
#   TEETH 2: a profile with an unknown key or missing required key exits non-zero.
#   TEETH 3: a judge stub returning invalid JSON is recorded as a failure and
#            judge exits non-zero unless --allow-failures.
#   TEETH 5: MCP env values and secret-looking args are redacted from prompts.
#   TEETH 4: without --untracked-only the tracked skill IS judged, so the
#            untracked-only assertion is not passing vacuously.
#   Happy: plugins. A `<plugin>:<name>` skill or agent resolves to the
#          installed plugin's directory (installed_plugins.json), a local
#          plugin inside a tracked root stays tracked and merges with its base
#          dir row, synced org skills and ${CLAUDE_PLUGIN_ROOT} hooks resolve,
#          plugin_<name>_<server> MCP servers are plugin, unused plugin agents
#          come from inventory, and --untracked-only drops plugin items.
#   TEETH 7: an unresolvable `ghost:local-skill` is NOT folded into the local
#            skill of the same bare name.
#   TEETH 8: a hook run through an absolute interpreter path is keyed by its
#            script, not by the interpreter.
#   TEETH 9: skill base dirs and "Contents of" text echoed inside a tool
#            result are not loads; a <system-reminder> inside one is.
#   Happy: project profile auto-discovery from .pixie-swe/customization-audit/
#          and --profile DIR; TEETH 10: with no project profile the default
#          profile does NOT treat the toolkit as tracked.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AUDIT="$DIR/bin/audit.py"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL: $1" >&2; }
expect_contains()     { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1 (missing: $3)"; fi; }
expect_not_contains() { if printf '%s' "$2" | grep -qF -- "$3"; then bad "$1 (unexpected: $3)"; else ok "$1"; fi; }

T="$(mktemp -d)"
trap 'if [ -n "${KEEP:-}" ]; then echo "kept $T"; else rm -rf "$T"; fi' EXIT
H="$T/home"
export AUDIT_HOME="$H"
W="$T/work"; mkdir -p "$W"

# ---------- fake home
mkdir -p "$H/example-toolkit/skills/tk-skill" "$H/example-toolkit/global" \
         "$H/.claude/skills" "$H/.claude/agents" "$H/.claude/hooks" "$H/.claude/projects/p/subagents" \
         "$H/.claude/skills/local-skill"
echo "# tk skill" > "$H/example-toolkit/skills/tk-skill/SKILL.md"
echo "# global" > "$H/example-toolkit/global/CLAUDE.md"
ln -s "$H/example-toolkit/skills/tk-skill" "$H/.claude/skills/tk-skill"
ln -s "$H/example-toolkit/global/CLAUDE.md" "$H/.claude/CLAUDE.md"
printf -- '---\nname: local-skill\ndescription: a local one\n---\n# local\n' > "$H/.claude/skills/local-skill/SKILL.md"
echo "# helper agent" > "$H/.claude/agents/helper.md"
echo "# never used" > "$H/.claude/agents/unused.md"
echo "echo hi" > "$H/.claude/hooks/h.sh"
cat > "$H/.claude/settings.json" <<'EOF'
{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"bash $HOME/.claude/hooks/h.sh"}]}]}}
EOF

R="$H/example-repo"
mkdir -p "$R/.claude/skills/repo-skill" "$R/steering"
echo "# agents" > "$R/AGENTS.md"
echo "# repo skill" > "$R/.claude/skills/repo-skill/SKILL.md"
echo "# steer" > "$R/steering/x.md"
git -C "$R" init -q && git -C "$R" add -A && \
  git -C "$R" -c user.email=t@t -c user.name=t commit -qm init && \
  git -C "$R" update-ref refs/remotes/origin/main HEAD || { echo "git setup failed" >&2; exit 1; }
echo "echo repo" > "$H/.claude/hooks/r.sh"
cat > "$R/.claude/settings.local.json" <<'EOF'
{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"bash \"$HOME/.claude/hooks/r.sh\"","statusMessage":"Loading ctx..."}]}]}}
EOF
cat > "$H/.claude.json" <<'EOF'
{"mcpServers":{"linear":{"command":"npx","args":["linear-mcp","--api-key=SEKRET123"],"env":{"TOKEN":"SEKRET456"}},"backed":{"type":"http","url":"https://x.test/mcp"}}}
EOF
echo '{"mcpServers":{"backed":{"type":"http","url":"https://x.test/mcp"}}}' > "$H/example-toolkit/global/mcpServers.json"

# ---------- transcripts
P="$H/.claude/projects/p"
python3 - "$P" "$H" <<'EOF'
import json, sys
p, h = sys.argv[1], sys.argv[2]
def w(name, lines):
    with open(f"{p}/{name}", "w") as f:
        for l in lines:
            f.write(json.dumps(l) + "\n")
repo = f"{h}/example-repo"
w("s1.jsonl", [
  {"type": "attachment", "cwd": repo, "timestamp": "2026-09-10T10:00:00Z",
   "attachment": {"type": "instructions", "files": [{"path": f"{repo}/AGENTS.md"}, {"path": f"{h}/.claude/CLAUDE.md"}]}},
  {"type": "user", "timestamp": "2026-09-10T10:00:01Z", "message": {"role": "user", "content": "please review PR 123"}},
  {"type": "assistant", "timestamp": "2026-09-10T10:00:02Z", "message": {"content": [
     {"type": "tool_use", "name": "Skill", "input": {"skill": "tk-skill", "args": "PR-123"}},
     {"type": "tool_use", "name": "Agent", "input": {"subagent_type": "helper", "description": "find the bug"}},
     {"type": "tool_use", "name": "mcp__linear__get_issue", "input": {}},
     {"type": "tool_use", "name": "mcp__backed__ping", "input": {}},
     {"type": "tool_use", "name": "Read", "input": {"file_path": f"{repo}/steering/x.md"}}]}},
  {"type": "attachment", "timestamp": "2026-09-10T10:00:03Z", "attachment": {"type": "invoked_skills", "skills": [
     {"name": "repo-skill", "path": "projectSettings:repo-skill",
      "content": f"Base directory for this skill: {repo}/.claude/skills/repo-skill\n# repo skill"}]}},
  {"type": "attachment", "timestamp": "2026-09-10T10:00:04Z", "attachment": {
     "type": "hook_success", "command": "bash $HOME/.claude/hooks/h.sh", "hookEvent": "UserPromptSubmit", "hookName": "UserPromptSubmit"}},
])
w("s2.jsonl", [
  {"type": "user", "cwd": "/elsewhere", "timestamp": "2026-09-12T10:00:00Z",
   "message": {"role": "user", "content": "<command-name>/local-skill</command-name>"}},
  {"type": "assistant", "timestamp": "2026-09-12T10:00:01Z", "message": {"content": [
     {"type": "tool_use", "name": "Skill", "input": {"skill": "local-skill", "args": "weekly"}}]}},
  {"type": "attachment", "timestamp": "2026-09-12T10:00:01Z", "attachment": {
     "type": "hook_success", "command": "Loading ctx...", "hookEvent": "SessionStart", "hookName": "SessionStart"}},
  {"type": "user", "timestamp": "2026-09-12T10:00:01Z", "message": {"role": "user", "content": [
     {"type": "tool_result", "content": "echoed file: <command-name>/fake-cmd</command-name>"}]}},
  {"type": "system", "subtype": "stop_hook_summary", "timestamp": "2026-09-12T10:00:02Z",
   "hookInfos": [{"command": "bash $HOME/.claude/hooks/h.sh"}]},
])
w("old.jsonl", [
  {"type": "assistant", "cwd": "/elsewhere", "timestamp": "2026-01-01T10:00:00Z", "message": {"content": [
     {"type": "tool_use", "name": "Skill", "input": {"skill": "local-skill", "args": "january"}}]}},
])
EOF

# ---------- stub LLMs
cat > "$T/good-llm.sh" <<'EOF'
#!/usr/bin/env bash
prompt="$(cat)"
printf '%s' "$prompt" >> "$STUB_LOG"
printf '\n=====\n' >> "$STUB_LOG"
if printf '%s' "$prompt" | grep -q 'actually used FOR'; then
  echo '{"structured_output":{"summary":"stub skill","usage":"Used for stub work."},"total_cost_usd":0.01}'
else
  echo '{"structured_output":{"summary":"stub","specificity":"generic","repo_coupled":false,"recommendation":"adopt-into-tracked-generic","rationale":"Stub says adopt.","drift_summary":"","confidence":"high"},"total_cost_usd":0.01}'
fi
EOF
printf '#!/usr/bin/env bash\ncat >/dev/null\necho not-json\n' > "$T/bad-llm.sh"
chmod +x "$T/good-llm.sh" "$T/bad-llm.sh"
export STUB_LOG="$T/stub.log"
FAST=(--retries 1 --backoff 0 --workdir "$W")

# ---------- scan (all time)
python3 "$AUDIT" scan --projects-dir "$H/.claude/projects" --out "$W/ev-all.jsonl" --workers 1 2>/dev/null \
  || bad "scan exited non-zero"
n=$(wc -l < "$W/ev-all.jsonl" | tr -d ' ')
[ "$n" = 3 ] && ok "scan wrote 3 transcripts" || bad "scan wrote $n transcripts, want 3"

# ---------- scan (--since) and exact row counts
python3 "$AUDIT" scan --projects-dir "$H/.claude/projects" --since 2026-09-01 --out "$W/ev.jsonl" --workers 1 2>/dev/null
ROWS=$(python3 - "$W/ev.jsonl" <<'EOF'
import json, sys
from collections import Counter
c = Counter()
for l in open(sys.argv[1]):
    for r in json.loads(l)["rows"]:
        c[r[0]] += r[-1]
print(" ".join(f"{k}={v}" for k, v in sorted(c.items())))
EOF
)
[ "$ROWS" = "agent=1 context=2 hook=3 mcp=2 read_doc=1 skill=4" ] && ok "scan row counts exact" || bad "scan rows: $ROWS"
n=$(wc -l < "$W/ev.jsonl" | tr -d ' ')
[ "$n" = 2 ] && ok "--since drops the old transcript" || bad "--since kept $n transcripts"

python3 "$AUDIT" scan --projects-dir "$H/.claude/projects" --cwd-match 'example-repo' --out "$W/ev-cwd.jsonl" --workers 1 2>/dev/null
n=$(wc -l < "$W/ev-cwd.jsonl" | tr -d ' ')
[ "$n" = 1 ] && ok "--cwd-match narrows to one transcript" || bad "--cwd-match kept $n"

# ---------- classify
python3 "$AUDIT" classify "$W/ev.jsonl" --profile _dummy --out "$W/items.json" 2>/dev/null || bad "classify exited non-zero"
ST=$(python3 - "$W/items.json" <<'EOF'
import json, sys
for i in sorted(json.load(open(sys.argv[1])), key=lambda i: (i["kind"], i["rel"])):
    print(f'{i["kind"]} {i["rel"]} {i["status"]} {i["session_count"]}')
EOF
)
expect_contains "tracked skill via symlinked dir" "$ST" "skill skills/tk-skill tracked 1"
expect_contains "repo skill on origin/main" "$ST" "skill .claude/skills/repo-skill repo:origin/main 1"
expect_contains "local skill untracked" "$ST" "skill skills/local-skill local-untracked 1"
expect_contains "repo AGENTS.md" "$ST" "context AGENTS.md repo:origin/main 1"
expect_contains "symlinked CLAUDE.md is tracked" "$ST" "context global/CLAUDE.md tracked 1"
expect_contains "hook counted across sessions" "$ST" "hook hooks/h.sh local-untracked 2"
expect_contains "spawned agent" "$ST" "agent agents/helper.md local-untracked 1"
expect_contains "unused agent from inventory" "$ST" "agent agents/unused.md local-untracked 0"
expect_contains "mcp server" "$ST" "mcp mcp:linear configured 1"
expect_contains "mcp server listed in a tracked mcpServers backup" "$ST" "mcp mcp:backed tracked-mirror 1"
expect_contains "hook resolved from its statusMessage in repo settings" "$ST" "hook hooks/r.sh local-untracked 1"
expect_not_contains "slash command inside a tool result is ignored" "$ST" "fake-cmd"
expect_contains "steering read" "$ST" "read_doc steering/x.md repo:origin/main 1"

# ---------- judge placement, untracked-only
AUDIT_LLM_CMD="$T/good-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/judged.json" \
  --untracked-only "${FAST[@]}" 2>/dev/null || bad "judge exited non-zero with a good stub"
J=$(python3 -c "import json,sys;print('\n'.join(i['rel'] for i in json.load(open(sys.argv[1])) if i.get('judgement')))" "$W/judged.json")
expect_contains "untracked-only judges the local skill" "$J" "skills/local-skill"
expect_not_contains "untracked-only skips the tracked skill" "$J" "skills/tk-skill"
expect_not_contains "untracked-only skips tracked CLAUDE.md" "$J" "CLAUDE.md"
expect_contains "judge prompt carries the doctrine" "$(cat "$STUB_LOG")" "single source of truth"
expect_contains "mcp prompt shows env key names" "$(cat "$STUB_LOG")" '"TOKEN"'
expect_not_contains "TEETH 5: mcp secrets never reach the judge" "$(cat "$STUB_LOG")" "SEKRET"

# TEETH 4: the same run without the scope flag must judge the tracked skill.
AUDIT_LLM_CMD="$T/good-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/judged-all.json" \
  "${FAST[@]}" 2>/dev/null
J=$(python3 -c "import json,sys;print('\n'.join(i['rel'] for i in json.load(open(sys.argv[1])) if i.get('judgement')))" "$W/judged-all.json")
expect_contains "TEETH 4: unscoped judge includes the tracked skill" "$J" "skills/tk-skill"

# ---------- report with an override
cat > "$W/ov.json" <<'EOF'
[{"rel": "skills/local-skill", "kind": "skill", "set": {"recommendation": "retire"}, "note": "Verified by hand that it is obsolete."}]
EOF
python3 "$AUDIT" report "$W/judged.json" --profile _dummy --out-prefix "$W/rep" --untracked-only \
  --title "Test audit" --overrides "$W/ov.json" --note "Extra run note." 2>/dev/null || bad "report exited non-zero"
[ -s "$W/rep.md" ] && [ -s "$W/rep-full.md" ] && ok "report wrote both files" || bad "report files missing"
S=$(cat "$W/rep.md"); F=$(cat "$W/rep-full.md")
expect_contains "readable title" "$S" "# Test audit"
expect_contains "readable has accuracy notes" "$S" "## Accuracy notes"
expect_contains "override note in readable" "$S" "Verified by hand that it is obsolete."
expect_contains "override moves item to retire" "$S" "## Retire (1)"
expect_contains "full lists the tracked item in the inventory" "$F" "| \`skills/tk-skill\` | skill | tracked |"
expect_not_contains "readable omits tracked items" "$S" "skills/tk-skill"
expect_contains "free-text note in readable" "$S" "- Extra run note."
echo '[{"rel": "skills/no-such-thing", "set": {"recommendation": "retire"}, "note": "x"}]' > "$W/ov-bad.json"
if python3 "$AUDIT" report "$W/judged.json" --profile _dummy --out-prefix "$W/rep-bad" --overrides "$W/ov-bad.json" 2>/dev/null; then
  bad "TEETH 6: override matching nothing was accepted"; else ok "TEETH 6: override matching nothing is rejected"; fi

# ---------- usage mode
: > "$STUB_LOG"
AUDIT_LLM_CMD="$T/good-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/usage.json" \
  --mode usage --kinds skill "${FAST[@]}" 2>/dev/null || bad "usage judge exited non-zero"
expect_contains "usage prompt carries invocation args" "$(cat "$STUB_LOG")" "args: weekly"
python3 "$AUDIT" report "$W/usage.json" --profile _dummy --out-prefix "$W/use" --kinds skill 2>/dev/null
expect_contains "usage report column" "$(cat "$W/use-full.md")" "What it was used for"
expect_contains "usage report text" "$(cat "$W/use.md")" "Used for stub work."

# ---------- TEETH 1: unknown profile
if python3 "$AUDIT" classify "$W/ev.jsonl" --profile nope --out "$W/x.json" 2>/dev/null; then
  bad "TEETH 1: unknown profile accepted"; else ok "TEETH 1: unknown profile rejected"; fi

# ---------- TEETH 2: malformed profiles
PD="$T/profiles"; mkdir -p "$PD/extra" "$PD/missing"
echo '{"name":"extra","tracked_roots":[],"config_home":"~/.claude","typo_key":1}' > "$PD/extra/profile.json"
echo '{"name":"missing","config_home":"~/.claude"}' > "$PD/missing/profile.json"
for p in extra missing; do
  if AUDIT_PROFILES_DIR="$PD" python3 "$AUDIT" classify "$W/ev.jsonl" --profile $p --out "$W/x.json" 2>/dev/null; then
    bad "TEETH 2: malformed profile '$p' accepted"; else ok "TEETH 2: malformed profile '$p' rejected"; fi
done

# ---------- TEETH 3: invalid judge output
if AUDIT_LLM_CMD="$T/bad-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/bad.json" \
     --untracked-only "${FAST[@]}" 2>/dev/null; then
  bad "TEETH 3: invalid judge output exited zero"; else ok "TEETH 3: invalid judge output exits non-zero"; fi
nerr=$(python3 -c "import json,sys;print(sum(1 for i in json.load(open(sys.argv[1])) if i.get('error')))" "$W/bad.json")
[ "$nerr" -gt 0 ] && ok "TEETH 3: failures recorded ($nerr)" || bad "TEETH 3: no failures recorded"
AUDIT_LLM_CMD="$T/bad-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/bad2.json" \
  --untracked-only --allow-failures "${FAST[@]}" 2>/dev/null && ok "TEETH 3: --allow-failures exits zero" \
  || bad "TEETH 3: --allow-failures still exited non-zero"

# resume keeps good verdicts and only re-asks the failures
: > "$STUB_LOG"
python3 - "$W/bad.json" "$W/resume.json" <<'EOF'
import json, sys
d = json.load(open(sys.argv[1]))
for i in d:
    if i["rel"] == "hooks/h.sh":
        i.update(status="STALE", judgement={"recommendation": "retire"}, judge_mode="placement")
json.dump(d, open(sys.argv[2], "w"))
EOF
AUDIT_LLM_CMD="$T/good-llm.sh" python3 "$AUDIT" judge "$W/items.json" --profile _dummy --out "$W/resume.json" \
  --untracked-only --resume "${FAST[@]}" 2>/dev/null || bad "resume exited non-zero"
nerr=$(python3 -c "import json,sys;print(sum(1 for i in json.load(open(sys.argv[1])) if i.get('error')))" "$W/resume.json")
[ "$nerr" = 0 ] && ok "resume fills in failed verdicts" || bad "resume left $nerr failures"
st=$(python3 -c "import json,sys;print([i['status'] for i in json.load(open(sys.argv[1])) if i['rel']=='hooks/h.sh'][0])" "$W/resume.json")
[ "$st" = local-untracked ] && ok "resume refreshes classification, keeps verdict" || bad "resume kept stale status $st"

# ---------- plugins (separate transcripts so the exact counts above stay put)
PR="$H/.claude/plugins/cache/demo-market/demo-plugin/1.0.0"
mkdir -p "$PR/.claude-plugin" "$PR/skills/plug-skill" "$PR/agents" "$PR/hooks"
echo '{"name":"demo-plugin","version":"1.0.0"}' > "$PR/.claude-plugin/plugin.json"
echo "# plug skill" > "$PR/skills/plug-skill/SKILL.md"
echo "# plug agent" > "$PR/agents/plug-agent.md"
echo "# plug unused" > "$PR/agents/plug-unused.md"
echo "echo guard" > "$PR/hooks/guard.sh"
echo '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"bash ${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"}]}]}}' > "$PR/hooks/hooks.json"
printf '{"version":2,"plugins":{"demo-plugin@demo-market":[{"scope":"user","installPath":"%s","version":"1.0.0"}]}}\n' "$PR" \
  > "$H/.claude/plugins/installed_plugins.json"
LP="$H/example-toolkit/plugins/my-plugin"
mkdir -p "$LP/.claude-plugin" "$LP/skills/mine"
echo '{"name":"my-plugin"}' > "$LP/.claude-plugin/plugin.json"
echo "# mine" > "$LP/skills/mine/SKILL.md"
mkdir -p "$H/.claude/skills/synced/org_1/docsy"
echo "# docsy" > "$H/.claude/skills/synced/org_1/docsy/SKILL.md"
echo "echo n" > "$H/.claude/hooks/n.js"
P2="$T/projects2/p"; mkdir -p "$P2"
python3 - "$P2" "$H" <<'PY'
import json, sys
p, h = sys.argv[1], sys.argv[2]
lp = f"{h}/example-toolkit/plugins/my-plugin/skills/mine"
lines = [
  {"type": "user", "cwd": "/work", "timestamp": "2026-09-15T10:00:00Z", "message": {"role": "user", "content": "use the plugins"}},
  {"type": "assistant", "timestamp": "2026-09-15T10:00:01Z", "message": {"content": [
     {"type": "tool_use", "id": "t1", "name": "Skill", "input": {"skill": "demo-plugin:plug-skill", "args": "go"}},
     {"type": "tool_use", "id": "t2", "name": "Skill", "input": {"skill": "my-plugin:mine"}},
     {"type": "tool_use", "id": "t3", "name": "Skill", "input": {"skill": "org-skills:docsy"}},
     {"type": "tool_use", "id": "t4", "name": "Skill", "input": {"skill": "ghost:local-skill"}},
     {"type": "tool_use", "id": "t5", "name": "Agent", "input": {"subagent_type": "demo-plugin:plug-agent", "description": "audit"}},
     {"type": "tool_use", "id": "t6", "name": "mcp__plugin_demo-plugin_srv__ping", "input": {}}]}},
  {"type": "user", "isMeta": True, "timestamp": "2026-09-15T10:00:02Z", "message": {"role": "user", "content": [
     {"type": "text", "text": f"Base directory for this skill: {lp}\n\n# mine"}]}},
  {"type": "user", "isMeta": True, "timestamp": "2026-09-15T10:00:02Z", "message": {"role": "user", "content": [
     {"type": "text", "text": f"Base directory for this skill: {h}/.claude/skills/synced/org_1/docsy\n\n# docsy"}]}},
  {"type": "attachment", "timestamp": "2026-09-15T10:00:03Z", "attachment": {
     "type": "hook_success", "command": "bash ${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh", "hookEvent": "PreToolUse", "hookName": "PreToolUse:Bash"}},
  {"type": "attachment", "timestamp": "2026-09-15T10:00:03Z", "attachment": {
     "type": "hook_success", "command": f"/usr/local/bin/node {h}/.claude/hooks/n.js ask", "hookEvent": "PreToolUse", "hookName": "PreToolUse:Bash"}},
  {"type": "user", "timestamp": "2026-09-15T10:00:04Z", "message": {"role": "user", "content": [
     {"type": "tool_result", "tool_use_id": "t9", "content": "Base directory for this skill: /echoed/fake-skill\nContents of /echoed/FAKE.md (project instructions)"},
     {"type": "tool_result", "tool_use_id": "t10", "content": [{"type": "text", "text": f"ok<system-reminder>Contents of {h}/sub/CLAUDE.md (project instructions)</system-reminder>"}]}]}},
]
with open(f"{p}/s3.jsonl", "w") as f:
    for l in lines:
        f.write(json.dumps(l) + "\n")
PY
python3 "$AUDIT" scan --projects-dir "$T/projects2" --out "$W/ev-plug.jsonl" --workers 1 2>/dev/null || bad "plugin scan exited non-zero"
python3 "$AUDIT" classify "$W/ev-plug.jsonl" --profile _dummy --out "$W/items-plug.json" 2>/dev/null || bad "plugin classify exited non-zero"
PS=$(python3 - "$W/items-plug.json" <<'PY'
import json, sys
for i in sorted(json.load(open(sys.argv[1])), key=lambda i: (i["kind"], i["rel"])):
    print(f'{i["kind"]} {i["rel"]} {i["status"]} {i["session_count"]} plugin={i.get("plugin") or "-"}')
PY
)
expect_contains "installed plugin skill resolves to the plugin" "$PS" "skill demo-plugin:plug-skill plugin 1"
expect_contains "local plugin in a tracked root stays tracked, merged with its base dir" "$PS" "skill plugins/my-plugin/skills/mine tracked 1 plugin=my-plugin"
expect_not_contains "local plugin skill is not a separate plugin: item" "$PS" "my-plugin:mine"
expect_contains "synced org skill resolves and merges" "$PS" "skill synced:docsy plugin 1"
expect_contains "TEETH 7: unresolved namespaced skill stays its own plugin item" "$PS" "skill ghost:local-skill plugin 1"
expect_not_contains "TEETH 7: unresolved namespaced skill is not folded into the local skill" "$PS" "skills/local-skill"
expect_contains "plugin agent resolves" "$PS" "agent demo-plugin:plug-agent plugin 1"
expect_contains "unused plugin agent from inventory" "$PS" "agent demo-plugin:plug-unused plugin 0"
expect_contains "CLAUDE_PLUGIN_ROOT hook resolves and merges with the plugin's hooks.json" "$PS" "hook demo-plugin:guard.sh plugin 1"
expect_contains "plugin MCP server" "$PS" "mcp mcp:plugin_demo-plugin_srv plugin 1"
expect_contains "TEETH 8: interpreter-run hook keyed by its script" "$PS" "hook hooks/n.js local-untracked 1"
expect_not_contains "TEETH 8: interpreter is not the hook" "$PS" "bin/node"
expect_not_contains "TEETH 9: echoed base dir is not a skill load" "$PS" "fake-skill"
expect_not_contains "TEETH 9: echoed Contents-of is not a context load" "$PS" "FAKE.md"
expect_contains "TEETH 9: system reminder inside a tool result is a context load" "$PS" "context $H/sub/CLAUDE.md gone 1"
AUDIT_LLM_CMD="$T/good-llm.sh" python3 "$AUDIT" judge "$W/items-plug.json" --profile _dummy --out "$W/judged-plug.json" \
  --untracked-only "${FAST[@]}" 2>/dev/null || bad "plugin judge exited non-zero"
J=$(python3 -c "import json,sys;print('\n'.join(i['rel'] for i in json.load(open(sys.argv[1])) if i.get('judgement')))" "$W/judged-plug.json")
expect_not_contains "untracked-only skips plugin items" "$J" "demo-plugin:"
expect_contains "untracked-only still judges the untracked hook" "$J" "hooks/n.js"

# ---------- project profile resolution
PRJ="$T/proj"; mkdir -p "$PRJ/.pixie-swe/customization-audit" "$PRJ/deep"
git -C "$PRJ" init -q
cp "$DIR/profiles/_dummy/profile.json" "$DIR/profiles/_dummy/doctrine.md" "$PRJ/.pixie-swe/customization-audit/"
python3 - "$PRJ/.pixie-swe/customization-audit/profile.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d["name"] = "project-copy"; json.dump(d, open(sys.argv[1], "w"))
PY
(cd "$PRJ/deep" && python3 "$AUDIT" classify "$W/ev.jsonl" --out "$W/items-auto.json" 2>/dev/null) || bad "classify with an auto-discovered profile failed"
ST=$(python3 -c "import json,sys;print('\n'.join(f\"{i['kind']} {i['rel']} {i['status']}\" for i in json.load(open(sys.argv[1]))))" "$W/items-auto.json")
expect_contains "auto-discovered project profile tracks the toolkit" "$ST" "skill skills/tk-skill tracked"
(cd "$T" && python3 "$AUDIT" report "$W/items-auto.json" --profile "$PRJ/.pixie-swe/customization-audit" --out-prefix "$W/rp" 2>/dev/null) \
  || bad "report with --profile DIR failed"
expect_contains "--profile DIR names that profile in the report" "$(cat "$W/rp.md")" "profile \`project-copy\`"
(cd "$T" && python3 "$AUDIT" classify "$W/ev.jsonl" --out "$W/items-default.json" 2>"$T/err") || bad "classify with the default profile failed"
expect_contains "default profile is announced" "$(cat "$T/err")" "using the default profile"
ST=$(python3 -c "import json,sys;print('\n'.join(f\"{i['kind']} {i['rel']} {i['status']}\" for i in json.load(open(sys.argv[1]))))" "$W/items-default.json")
expect_not_contains "TEETH 10: default profile does not track the toolkit" "$ST" "skill skills/tk-skill tracked"

# ---------- run end to end, no LLM
python3 "$AUDIT" run --profile _dummy --projects-dir "$H/.claude/projects" --workdir-out "$W/run" \
  --out-prefix "$W/run/r" --no-llm --workers 1 2>/dev/null && [ -s "$W/run/r-full.md" ] \
  && ok "run --no-llm end to end" || bad "run --no-llm failed"

echo
echo "customization-audit tests: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
