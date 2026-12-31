#!/usr/bin/env bash
# Runs ob's graded evals (tests/ouroboros/evals.sh) in the `ob` service of this worktree's environment on
# Pixie's hosted service, never on this machine.
#   evals.sh start <target> [--scenario <id>]... [--samples N] [--no-teeth] [--broken]
#       starts the run in the background there and returns; its output goes to the reports folder, as <target>.log
#   evals.sh put <file or folder>
#       copies it from this machine into /tmp there, for the readability scores to read
#   evals.sh readability <run.mjs arguments>
#       starts tests/ouroboros/evals/readability/run.mjs there the same way, its output in readability.log
#   evals.sh tail <target> [lines]
#       prints the end of that log; a finished run ends with a PASS or FAIL line
set -euo pipefail
cmd="${1:-}"; target="${2:-}"
[ -n "$cmd" ] && [ -n "$target" ] || { sed -n '2,11p' "$0" >&2; exit 64; }
[ "$cmd" != put ] || target="$(realpath "$target")"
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
  put)
    # A call to the service takes about 40 kB, so the packed files go over in parts.
    pack="$(tar -czf - -C "$(dirname "$target")" "$(basename "$target")" | base64 -w0)"
    pixie-env exec "$env" ob -- rm -f /tmp/put.b64
    while [ -n "$pack" ]; do
      pixie-env exec "$env" ob -- sh -c 'printf %s "$1" >> /tmp/put.b64' sh "${pack:0:40000}"; pack="${pack:40000}"
    done
    pixie-env exec "$env" ob -- sh -c 'base64 -d /tmp/put.b64 | tar -xz -C /tmp --no-same-owner'
    echo "run-ob: copied to /tmp/$(basename "$target") in $env"
    ;;
  readability)
    shift
    pixie-env exec "$env" ob -- runuser -u node -- env HOME=/home/node \
      sh -c 'cd /repo && nohup node tests/ouroboros/evals/readability/run.mjs "$@" > tests/ouroboros/.reports/readability.log 2>&1 &' sh "$@"
    echo "run-ob: started the readability scores in $env; read them with: bash .claude/skills/run-ob/evals.sh tail readability 400"
    ;;
  tail) pixie-env exec "$env" ob -- tail -n "${3:-20}" "$log" ;;
  *) sed -n '2,11p' "$0" >&2; exit 64 ;;
esac
