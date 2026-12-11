#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/../.."
claude_dir="$(./scripts/e2e/prepare_fixture.sh | tail -1)"

echo "Check directory structure in $claude_dir:"
ls -l "$claude_dir"

home="$(dirname "$claude_dir")"
exec env HOME="$home" PIXIE_RELAY_CONFIG="$home/.pixie-relay/config.yaml" node ./dist/main.js --port 4000 --claude-dir "$claude_dir"
