#!/usr/bin/env bash
# Prepares one run of the live setup E2E (README.md): tears down the previous run, builds a clean
# Claude Code environment with only the ob plugin, a sample repository to run /ob:hello in, and the
# sub-agent prompts. Prints the run folder.
#
#   prepare.sh [--keep-previous]
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PKG="$REPO/command-center/relay"
CLEAN="$REPO/plugins/ouroboros/skills/z-verification-clean-claude-env/scripts"
. "$HERE/e2e.env"
UNIT="$HOME/.config/systemd/user/pixie-relay.service"

KEEP_PREVIOUS=0
[ "${1:-}" = "--keep-previous" ] && KEEP_PREVIOUS=1
for t in jq node pnpm git; do command -v "$t" >/dev/null || { echo "prepare: $t is required" >&2; exit 2; }; done

# One pixie-relay service per user: refuse to replace one that isn't a test run's.
if [ -f "$UNIT" ] && ! grep -q "PIXIE_RELAY_STATE_DIR=$E2E_RUNS_DIR/" "$UNIT"; then
  echo "prepare: $UNIT exists and isn't an E2E run's. Stop it first; this test installs its own." >&2
  exit 2
fi
if [ $KEEP_PREVIOUS = 0 ] && [ -L "$E2E_RUNS_DIR/latest" ]; then
  "$HERE/teardown.sh" "$(readlink -f "$E2E_RUNS_DIR/latest")" >&2 || true
fi

echo "prepare: building the command center and the relay" >&2
(cd "$REPO" && pnpm --filter '@pixie/command-center...' build >/dev/null)

mkdir -p "$E2E_RUNS_DIR"
T="$E2E_RUNS_DIR/run-$(date +%Y%m%d-%H%M%S)"
# Only the plugin under test, from this checkout. PIXIE_SWE_DIR points hello at this checkout, so it
# doesn't clone pixie-swe's trunk.
"$CLEAN/make-env.sh" "$T" --plugin-dir "$REPO/plugins/ouroboros" \
  --env PIXIE_RELAY_STATE_DIR="$T/relay-state" --env SLACK_CONFIG_DIR="$T/slack-config" --env PIXIE_SWE_DIR="$REPO" >/dev/null
mkdir -p "$T/e2e/prompts" "$T/e2e/verify"

# The repository the relay serves.
S="$T/work/sample-api"
mkdir -p "$S"
cp -r "$HERE/sample-api/." "$S/"
git -C "$S" init -q
git -C "$S" add -A
git -C "$S" -c user.name=e2e -c user.email=e2e@example.com commit -qm "sample api"

"$CLEAN/check-env.sh" "$T" --allow-plugin ob > "$T/e2e/check-env.txt" || { cat "$T/e2e/check-env.txt" >&2; exit 1; }
(cd "$T" && bin/claude -p "Reply OK" --output-format stream-json --verbose --max-turns 1 </dev/null 2>/dev/null) \
  | jq -e 'select(.subtype=="init") | .slash_commands | index("ob:hello")' >/dev/null \
  || { echo "prepare: the clean session doesn't list ob:hello" >&2; exit 1; }

cat > "$T/e2e/run.env" <<ENV
T=$T
RELAY="node $PKG/dist/bin/command-center.js"
PIXIE_RELAY_STATE_DIR=$T/relay-state
SLACK_CONFIG_DIR=$T/slack-config
REPO=$REPO
SAMPLE_REPO=$S
E2E_TEAM_ID=$E2E_TEAM_ID
E2E_CHANNEL_ID=$E2E_CHANNEL_ID
E2E_CHANNEL_LINK=$E2E_CHANNEL_LINK
E2E_SLACK_WEB=$E2E_SLACK_WEB
E2E_RUNS_DIR=$E2E_RUNS_DIR
ENV
for p in driver evaluator; do "$HERE/render.sh" "$HERE/prompts/$p.md" "$T" > "$T/e2e/prompts/$p.md"; done
ln -sfn "$T" "$E2E_RUNS_DIR/latest"
echo "$T"
