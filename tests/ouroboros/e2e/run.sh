#!/usr/bin/env bash
# Live end-to-end runs of the ob plugin against real services. Opt-in: OB_LIVE=1.
#   OB_LIVE=1 run.sh <suite>...      suites: hello-oss, hello-build
# hello-oss: /ob:hello on three pinned open-source apps, each graded against its answer key.
# hello-build: /ob:hello, then /ob:build, on a pinned full-stack app, in a private copy the run resets.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "${OB_LIVE:-}" != 1 ]; then echo "skipped: live runs need OB_LIVE=1"; exit 0; fi
[ $# -gt 0 ] || { echo "usage: OB_LIVE=1 run.sh <suite>..." >&2; exit 64; }
failed=0
for suite in "$@"; do
  [ -f "$HERE/$suite.mjs" ] || { echo "FAIL  no suite $suite"; failed=$((failed + 1)); continue; }
  if node "$HERE/$suite.mjs"; then echo "ok    e2e $suite"; else echo "FAIL  e2e $suite"; failed=$((failed + 1)); fi
done
[ $failed -eq 0 ]
