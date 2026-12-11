#!/usr/bin/env bash
# Drives envd in the worktree's environment on Pixie's hosted service: the envd service of compose.env.yaml runs the
# daemon built from this checkout, and every step below runs inside that container through `pixie-env exec`, since
# the daemon listens only on the container's loopback. Exits 0 only when every step passed.
#
#   bash .claude/skills/run-envd/drive.sh [ENV]
#
# ENV defaults to the worktree's environment, read from `pixie-env status`.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
cd "$root"
env=${1:-$(pixie-env status 2>/dev/null | awk 'NR==1{print $1}')}
[ -n "$env" ] && [ "$env" != "not_found:" ] || { echo "run-envd: no environment for this worktree; run pixie-env up --services envd --wait 1800" >&2; exit 1; }
here=$(dirname "${BASH_SOURCE[0]}")
out="${TMPDIR:-/tmp}/run-envd"
mkdir -p "$out"

# The steps run in the container; the script goes in as an argument, so the image needs no rebuild when it changes.
pixie-env exec "$env" envd -- bash -c "$(cat "$here/inside.sh")" inside "$(cat "$here/mcp-check.mjs")" | tee "$out/drive.log"
grep -q '^run-envd: driven' "$out/drive.log" || { echo "run-envd: a step failed; see $out/drive.log" >&2; exit 1; }
