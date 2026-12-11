#!/usr/bin/env bash
set -euo pipefail

CLAUDE_HOME="${HOME}/.claude"

# Make sure `~/.claude/projects` folder exists.
mkdir -p "$CLAUDE_HOME/projects"

# Only bootstrap when Claude home is backed by an external volume.
if ! mountpoint -q "$CLAUDE_HOME" && [ ! -f "$CLAUDE_HOME/settings.json" ]; then
  # Only the settings that are set: an empty key here would stand in front of a CLAUDE_CODE_OAUTH_TOKEN.
  node -e 'const env = {}; for (const k of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) if (process.env[k]) env[k] = process.env[k];
    require("fs").writeFileSync(process.argv[1], JSON.stringify({ env }, null, 2) + "\n");' "$CLAUDE_HOME/settings.json"
fi

exec "$@"
