#!/usr/bin/env bash
# Runs ob's graded evals (tests/ouroboros/evals.sh) in the `ob` service of this worktree's environment on
# Pixie's hosted service, never on this machine.
#   evals.sh start <target> [--scenario <id>]... [--samples N] [--no-teeth] [--broken]
#       starts the run in the background there and returns; its output goes to the reports folder, as <target>.log
#   evals.sh tail <target> [lines]
#       prints the end of that log; a finished run ends with a PASS or FAIL line
set -euo pipefail
cmd="${1:-}"; target="${2:-}"
[ -n "$cmd" ] && [ -n "$target" ] || { sed -n '2,7p' "$0" >&2; exit 64; }
cd "$(git rev-parse --show-toplevel)"
env="$(pixie-env status | awk 'NR==1{print $1}')"
log="/repo/tests/ouroboros/.reports/$target.log"
case "$cmd" in
  start)
    shift
    # The node user, since Claude Code refuses the evals' permission flag for root.
    pixie-env exec "$env" ob -- runuser -u node -- env HOME=/home/node \
      sh -c 'log="$1"; shift; cd /repo && nohup bash tests/ouroboros/evals.sh "$@" > "$log" 2>&1 &' sh "$log" "$@"
    echo "run-ob: started $target in $env; read it with: bash .claude/skills/run-ob/evals.sh tail $target"
    ;;
  tail) pixie-env exec "$env" ob -- tail -n "${3:-20}" "$log" ;;
  *) sed -n '2,7p' "$0" >&2; exit 64 ;;
esac
