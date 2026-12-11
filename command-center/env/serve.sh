#!/usr/bin/env bash
# The command-center service of the repo's test environment (compose.env.yaml): makes the e2e fixture once, then
# serves it, restarting the server whenever it exits. The copy connects to the test Slack app only while
# $SLACK_ON exists, which `bash env/cc-slack on|off` sets, so a copy nobody is driving never holds the app's
# connection: Slack gives each event to one connected copy, and a leftover copy would take another copy's clicks.
set -uo pipefail
SLACK_ON=/tmp/ccv-slack-on
PID_FILE=/tmp/ccv-server.pid
dir="$(CCV_E2E_FIXTURE_ROOT=/tmp/ccv bash scripts/e2e/prepare_fixture.sh | tail -1)" || exit 1
while true; do
  if [ -e "$SLACK_ON" ]; then unset_slack=(); else unset_slack=(-u SLACK_APP_TOKEN -u SLACK_BOT_TOKEN); fi
  env "${unset_slack[@]}" GH_TOKEN="${GH_SCRATCH_TOKEN:-}" HOME=/tmp/ccv/home PIXIE_RELAY_CONFIG=/tmp/ccv/home/.pixie-relay/config.yaml \
    node dist/main.js --port 3400 --hostname 0.0.0.0 --claude-dir "$dir" &
  echo $! > "$PID_FILE"
  wait $!
  sleep 1
done
