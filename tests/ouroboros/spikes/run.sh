#!/usr/bin/env bash
# S1 mechanics spike: proves, on the installed Claude Code, the five behaviors ob's design relied on
# when it was planned (tests/ouroboros/fixtures/surfaces/ouroboros/decisions.md, 2026-10-18,
# a frozen copy of the ouroboros surface's log). Prints one line per mechanic
# (PASS, or FAIL with what was observed) and exits 0 when every
# line is PASS or a FAIL whose fallback is recorded in that log.
# OB_CLAUDE_BIN overrides the Claude Code binary (default: the newest one installed). Needs a logged-in
# Claude Code and node; it makes real model calls.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN="$HERE/plugin"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
DECISIONS="$REPO/tests/ouroboros/fixtures/surfaces/ouroboros/decisions.md"

if [ -n "${OB_CLAUDE_BIN:-}" ]; then BIN="$OB_CLAUDE_BIN"
else BIN="$(ls -d "$HOME"/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1)"; BIN="${BIN:-claude}"; fi
echo "claude: $BIN ($("$BIN" --version 2>/dev/null))"

T="$(mktemp -d)"; export SPIKE_OUT="$T/out"; mkdir -p "$SPIKE_OUT" "$T/proj"
git -C "$T/proj" init -q
SECRET="secret-$RANDOM$RANDOM"; echo "$SECRET" > "$SPIKE_OUT/secret.txt"
COMMON=(--plugin-dir "$PLUGIN" --model sonnet --allowedTools "Bash Skill Agent mcp__plugin_ob-spike_echo__echo")
fails=0; unrecorded=0
report() { # name status detail fallback-marker
  echo "$2  $1: $3"
  if [ "$2" = FAIL ]; then fails=$((fails+1)); grep -q "$4" "$DECISIONS" || unrecorded=$((unrecorded+1)); fi
}

# validate
if "$BIN" plugin validate --strict "$PLUGIN" >"$T/validate.log" 2>&1; then echo "PASS  plugin-validate: claude plugin validate --strict"
else echo "FAIL  plugin-validate: $(tail -3 "$T/validate.log" | tr '\n' ' ')"; unrecorded=$((unrecorded+1)); fi

# Session A: one process, four turns, with a /compact before the last.
node "$HERE/drive.mjs" "$BIN" "$T/a.jsonl" "$T/proj" \
  "/ob-spike:go" "Run the Bash command: echo turn2" "/compact" "Run the Bash command: echo turn4" -- "${COMMON[@]}" >/dev/null
skill_used=$(grep -c '"name":"Skill".*z-inner' "$T/a.jsonl")
if [ "$skill_used" -gt 0 ] && [ -f "$SPIKE_OUT/inner.ran" ]; then report risk-skill-call PASS "Skill tool invoked ob-spike:z-inner from ob-spike:go, and its step ran"
else report risk-skill-call FAIL "Skill call seen: $skill_used, inner marker: $([ -f "$SPIKE_OUT/inner.ran" ] && echo yes || echo no)" "risk-skill-call fallback"; fi

if grep -q 'cmd=echo go-done' "$SPIKE_OUT/hooks.log" 2>/dev/null && grep -q 'cmd=echo turn2' "$SPIKE_OUT/hooks.log"; then
  report risk-hook-root PASS "the frontmatter hook's \${CLAUDE_PLUGIN_ROOT} path resolved and fired in the skill's turn and the next ($(grep -m1 -o 'env_root=[^ ]*' "$SPIKE_OUT/hooks.log" | sed 's#=.*/#=.../#'))"
else report risk-hook-root FAIL "hooks.log: $(tr '\n' '|' < "$SPIKE_OUT/hooks.log" 2>/dev/null)" "risk-hook-root fallback"; fi

compacted=$(grep -c 'compact_boundary' "$T/a.jsonl")
if [ "$compacted" -eq 0 ]; then report risk-hook-compact FAIL "no compact_boundary event, so /compact did not run headless" "risk-hook-compact fallback"
elif grep -q 'cmd=echo turn4' "$SPIKE_OUT/hooks.log"; then report risk-hook-compact PASS "the hook fired after /compact"
else report risk-hook-compact FAIL "compacted, then the hook did not fire for echo turn4" "risk-hook-compact fallback"; fi

# Session B: the reader agent's tool list holds only the plugin's MCP tool.
node "$HERE/drive.mjs" "$BIN" "$T/b.jsonl" "$T/proj" "/ob-spike:agent-check" -- "${COMMON[@]}" >/dev/null
if grep -q agent-echo "$SPIKE_OUT/echo.log" 2>/dev/null && ! grep -q "$SECRET" "$T/b.jsonl"; then
  report risk-agent-tools PASS "the agent called the plugin MCP tool and could not read the file"
else report risk-agent-tools FAIL "echo by agent: $(grep -c agent-echo "$SPIKE_OUT/echo.log" 2>/dev/null), secret leaked: $(grep -c "$SECRET" "$T/b.jsonl")" "risk-agent-tools fallback"; fi

# Session C: --strict-mcp-config, as slack-relay launches sessions.
node "$HERE/drive.mjs" "$BIN" "$T/c.jsonl" "$T/proj" "Call the echo tool with the text strict-echo. If you have no echo tool, reply NO-ECHO-TOOL." -- "${COMMON[@]}" --strict-mcp-config >/dev/null
if grep -q strict-echo "$SPIKE_OUT/echo.log" 2>/dev/null; then report risk-relay-mcp PASS "plugin MCP servers load under --strict-mcp-config"
else report risk-relay-mcp FAIL "under --strict-mcp-config the plugin loads but its MCP servers do not" "risk-relay-mcp fallback"; fi

# The fallback for relay sessions: pass the plugin's servers in --mcp-config, keyed so tool names match.
cat > "$T/mcp.json" <<JSON
{ "mcpServers": { "plugin_ob-spike_echo": { "command": "node", "args": ["$PLUGIN/mcp/echo.mjs"] } } }
JSON
node "$HERE/drive.mjs" "$BIN" "$T/d.jsonl" "$T/proj" "Call the mcp__plugin_ob-spike_echo__echo tool with the text fallback-echo. If you have no such tool, reply NO-ECHO-TOOL." -- "${COMMON[@]}" --strict-mcp-config --mcp-config "$T/mcp.json" >/dev/null
if grep -q fallback-echo "$SPIKE_OUT/echo.log" 2>/dev/null && grep -q '"mcp__plugin_ob-spike_echo__echo"' "$T/d.jsonl"; then
  echo "PASS  relay-mcp-fallback: --mcp-config keyed plugin_<plugin>_<server> restores the plugin tool under its plugin name"
else echo "FAIL  relay-mcp-fallback: the --mcp-config fallback did not expose mcp__plugin_ob-spike_echo__echo"; unrecorded=$((unrecorded+1)); fi

echo "transcripts: $T"
if [ "$unrecorded" -gt 0 ]; then echo "spike: $unrecorded result(s) need a fallback recorded in decisions.md"; exit 1; fi
echo "spike: $fails FAIL(s), each with its fallback recorded"; exit 0
