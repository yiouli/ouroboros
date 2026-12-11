#!/bin/sh
# Hook command: records the Bash command it saw, and whether CLAUDE_PLUGIN_ROOT reached its environment.
input=$(cat 2>/dev/null)
cmd=$(printf '%s' "$input" | sed -n 's/.*"command":"\([^"]*\)".*/\1/p' | head -1)
echo "$1 env_root=${CLAUDE_PLUGIN_ROOT:-unset} cmd=$cmd" >> "${SPIKE_OUT:-/tmp}/hooks.log"
exit 0
