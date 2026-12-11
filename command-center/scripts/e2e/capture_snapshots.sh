#!/usr/bin/env bash

set -euo pipefail

export GLOBAL_CLAUDE_DIR="${CCV_E2E_FIXTURE_ROOT:-/tmp/ccv-e2e}/home/.claude"

pnpx tsx ./e2e/captureSnapshot/index.ts
