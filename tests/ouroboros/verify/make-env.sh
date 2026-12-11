#!/usr/bin/env bash
# Builds a clean, folder-scoped Claude Code environment for end-to-end tests.
#
#   make-env.sh <dir> [--plugin-dir <path>]... [--token-file <path>] [--env KEY=VALUE]...
#
# Sessions use this machine's own Claude Code login, read in place and never copied, with the user
# settings source off: no user plugins, hooks, MCP servers or claude.ai connectors. The plugins
# under test come in with --plugin-dir. When a token file from `claude setup-token` exists, the
# folder gets a config dir of its own instead, which also keeps history and memory out of the
# real one, and plugins can be installed into it.
#
# <dir>/.claude-config/  with a token: CLAUDE_CONFIG_DIR, no user customization, memory or history
# <dir>/.claude/         project settings (a plugin installed with --scope project lands here)
# <dir>/bin/claude       wrapper: clean environment, the plugins under test, the login or the token
# <dir>/ENV.md           what is and isn't isolated
#
# Exit codes: 0 built, 2 bad arguments or an unsafe <dir>.
set -euo pipefail

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

DIR=""
# The token file: --token-file, else the profile's machine.test_token_file
# (exported by `ob profile env` as OB_MACHINE_TEST_TOKEN_FILE), else ouroboros's default, else pixie-swe's old one.
TOKEN_FILE="${OB_MACHINE_TEST_TOKEN_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/ouroboros/claude-test-token}"
TOKEN_FILE="${TOKEN_FILE/#\~/$HOME}"
[ -s "$TOKEN_FILE" ] || [ ! -s "${XDG_CONFIG_HOME:-$HOME/.config}/pixie-swe/claude-test-token" ] || TOKEN_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/pixie-swe/claude-test-token"
EXTRA_ENV=() PLUGIN_DIRS=() TOKEN_NAMED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --token-file) TOKEN_FILE="${2:?--token-file needs a path}"; TOKEN_NAMED=1; shift 2 ;;
    --plugin-dir)
      [ -d "${2:-}" ] || { echo "make-env: --plugin-dir expects a directory" >&2; exit 2; }
      PLUGIN_DIRS+=("$(cd "$2" && pwd)"); shift 2 ;;
    --env)
      [[ "${2:-}" =~ ^[A-Za-z_][A-Za-z0-9_]*=.*$ ]] || { echo "make-env: --env expects KEY=VALUE" >&2; exit 2; }
      EXTRA_ENV+=("$2"); shift 2 ;;
    -h|--help) usage ;;
    -*) echo "make-env: unknown flag $1" >&2; exit 2 ;;
    *) [ -z "$DIR" ] || usage; DIR="$1"; shift ;;
  esac
done
[ -n "$DIR" ] || usage

if [ -s "$TOKEN_FILE" ]; then
  case "$(stat -c %a "$TOKEN_FILE" 2>/dev/null || stat -f %Lp "$TOKEN_FILE")" in
    600|400) ;;
    *) echo "make-env: $TOKEN_FILE must be mode 0600 (it is a credential)" >&2; exit 2 ;;
  esac
  TOKEN_FILE="$(cd "$(dirname "$TOKEN_FILE")" && pwd)/$(basename "$TOKEN_FILE")"
elif [ $TOKEN_NAMED = 1 ]; then
  echo "make-env: no token at $TOKEN_FILE" >&2; exit 2
else
  # The machine's own login. Its user CLAUDE.md is memory, not a settings source, so it would load.
  LOGIN_CONFIG="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  if [ -f "$LOGIN_CONFIG/CLAUDE.md" ]; then
    echo "make-env: $LOGIN_CONFIG/CLAUDE.md would be loaded into every session; isolate it with a token from \`claude setup-token\` saved to $TOKEN_FILE (mode 0600)" >&2
    exit 2
  fi
  TOKEN_FILE=""
fi

mkdir -p "$DIR"
DIR="$(cd "$DIR" && pwd)"

# Claude Code reads CLAUDE.md from every parent directory and treats a git repo as the project,
# so a clean environment can't live under either.
if git -C "$DIR" rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "make-env: $DIR is inside a git repo ($(git -C "$DIR" rev-parse --show-toplevel)); pick a directory outside any repo" >&2
  exit 2
fi
p="$DIR"
while [ "$p" != "/" ]; do
  for f in "$p/CLAUDE.md" "$p/.claude/CLAUDE.md"; do
    if [ -f "$f" ]; then echo "make-env: $f would be loaded into every session; pick another directory" >&2; exit 2; fi
  done
  p="$(dirname "$p")"
done

REAL_CLAUDE="$(command -v claude || true)"
# Inside a Claude session, `claude` can resolve to a wrapper we wrote earlier; never wrap ourselves.
case "$REAL_CLAUDE" in "$DIR"/bin/*|"") REAL_CLAUDE="" ;; esac
[ -n "$REAL_CLAUDE" ] || { echo "make-env: claude is not on PATH" >&2; exit 2; }

CONFIG="$DIR/.claude-config"
mkdir -p "$DIR/.claude" "$DIR/bin"
if [ -n "$TOKEN_FILE" ]; then
  mkdir -p "$CONFIG"
  chmod 700 "$CONFIG"
  # The account's claude.ai connectors would otherwise appear in every session.
  [ -f "$CONFIG/settings.json" ] || printf '{\n  "disableClaudeAiConnectors": true\n}\n' > "$CONFIG/settings.json"
  [ -f "$CONFIG/.claude.json" ] || printf '{\n  "hasCompletedOnboarding": true\n}\n' > "$CONFIG/.claude.json"
  SESSION_ARGS=(--strict-mcp-config)
else
  # No user settings source keeps the user's plugins, hooks and permissions out; connectors are an
  # account setting, so they are turned off explicitly.
  SESSION_ARGS=(--setting-sources project,local --settings '{"disableClaudeAiConnectors":true}' --strict-mcp-config)
fi
for d in "${PLUGIN_DIRS[@]+"${PLUGIN_DIRS[@]}"}"; do SESSION_ARGS+=(--plugin-dir "$d"); done
[ -f "$DIR/.claude/settings.json" ] || printf '{}\n' > "$DIR/.claude/settings.json"
# A *_DIR variable pointing inside the folder is state the tested program owns: create it, private,
# so the test doesn't fail on a directory a real machine would already have.
for kv in "${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}"; do
  k="${kv%%=*}" v="${kv#*=}"
  case "$k" in *_DIR) case "$v" in "$DIR"/*) mkdir -p -m 700 "$v" ;; esac ;; esac
done

q() { printf '%q' "$1"; }
{
  echo '#!/usr/bin/env bash'
  echo "# Written by z-verification-clean-claude-env/scripts/make-env.sh: Claude Code with only this folder's configuration."
  echo 'set -euo pipefail'
  echo '# A parent Claude Code session marks its children; a test session must not be one.'
  echo 'for v in $(compgen -e); do case "$v" in CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_AGENT_SDK_VERSION|MCP_CONNECTION_NONBLOCKING|CLAUDE_CODE_*) unset "$v" ;; esac; done'
  if [ -n "$TOKEN_FILE" ]; then
    echo "export CLAUDE_CONFIG_DIR=$(q "$CONFIG")"
    echo "# The token is read at run time, so it is never copied into this folder."
    echo "CLAUDE_CODE_OAUTH_TOKEN=\"\$(head -n1 $(q "$TOKEN_FILE"))\""
    echo 'export CLAUDE_CODE_OAUTH_TOKEN'
  else
    echo "# This machine's own login, read in place."
    echo "export CLAUDE_CONFIG_DIR=$(q "$LOGIN_CONFIG")"
    echo '# Plugin and MCP commands would change the real configuration.'
    echo 'case "${1:-}" in plugin|plugins|mcp) echo "bin/claude: this folder shares the machine'"'"'s Claude Code configuration; pass --plugin-dir to make-env.sh instead" >&2; exit 2 ;; esac'
  fi
  echo 'unset ANTHROPIC_API_KEY'
  for kv in "${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}"; do echo "export $(q "${kv%%=*}")=$(q "${kv#*=}")"; done
  echo '# Management commands take no session flags.'
  echo 'case "${1:-}" in plugin|plugins|mcp|auth|setup-token|doctor|update|install) exec '"$(q "$REAL_CLAUDE")"' "$@" ;; esac'
  args=""; for a in "${SESSION_ARGS[@]}"; do args+=" $(q "$a")"; done
  echo "exec $(q "$REAL_CLAUDE")$args \"\$@\""
} > "$DIR/bin/claude"
chmod 755 "$DIR/bin/claude"

{
  echo "# Clean Claude Code environment"
  echo
  echo "Built by \`tests/ouroboros/verify/make-env.sh\` on $(date -u +%Y-%m-%dT%H:%M:%SZ). Run Claude Code here as \`$DIR/bin/claude\`, from \`$DIR\`."
  echo
  echo "## Isolated"
  echo
  if [ -n "$TOKEN_FILE" ]; then
    echo "- \`CLAUDE_CONFIG_DIR=$CONFIG\`: no user settings, plugins, skills, agents, hooks, MCP servers, CLAUDE.md, auto memory or history; claude.ai connectors disabled."
  else
    echo "- \`--setting-sources project,local\`: no user settings, plugins, hooks or permissions; claude.ai connectors disabled."
  fi
  echo "- \`--strict-mcp-config\`: no MCP servers unless passed with \`--mcp-config\`."
  for d in "${PLUGIN_DIRS[@]+"${PLUGIN_DIRS[@]}"}"; do echo "- Plugin under test: \`$d\` (\`--plugin-dir\`)."; done
  echo "- Parent Claude Code session variables are removed; \`ANTHROPIC_API_KEY\` is unset."
  if [ -n "$TOKEN_FILE" ]; then
    echo "- Auth: \`CLAUDE_CODE_OAUTH_TOKEN\`, read at run time from \`$TOKEN_FILE\` (not copied here)."
  else
    echo "- Auth: this machine's own login in \`$LOGIN_CONFIG\`, read in place (not copied here)."
  fi
  echo
  echo "## Not isolated"
  echo
  if [ -z "$TOKEN_FILE" ]; then
    echo "- Session transcripts, history and auto memory are written to \`$LOGIN_CONFIG\`, under this folder's path. User skills in \`$LOGIN_CONFIG/skills\` would load; \`check-env.sh\` reports any that do."
  fi
  echo "- Managed settings (\`/etc/claude-code/\`), if the machine has any."
  echo "- Programs started by a system service (systemd, launchd) use the real user's environment and \`~/.claude\`, not this folder."
  echo "- Anything else a tested program reads from \$HOME (for example \`~/.ssh\`, \`~/.gitconfig\`) unless redirected with \`--env\`."
  if [ ${#EXTRA_ENV[@]} -gt 0 ]; then
    echo
    echo "## Extra environment"
    echo
    for kv in "${EXTRA_ENV[@]}"; do echo "- \`${kv%%=*}=${kv#*=}\`"; done
  fi
} > "$DIR/ENV.md"

echo "$DIR"
