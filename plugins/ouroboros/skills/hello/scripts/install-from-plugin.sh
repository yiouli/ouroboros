#!/usr/bin/env bash
# The command center's first install from this ob plugin (docs/command-center, design §7.6): copies the
# plugin folder's command center into ~/.pixie-relay/install/<version>/, points current at it, and prints
# one JSON object, { ok, version, install } or { ok: false, error, message }.
# PIXIE_COMMAND_CENTER_SOURCE names another plugin folder, as the evals' fake one.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source="${PIXIE_COMMAND_CENTER_SOURCE:-$(cd "$here/../../.." && pwd)}"
exec node "$source/command-center/relay/dist/bin/command-center.js" setup install --from "$source" --json "$@"
