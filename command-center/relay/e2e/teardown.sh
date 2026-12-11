#!/usr/bin/env bash
# Undoes one run of the live setup E2E: stops and removes its service, deletes the Slack app it
# created, and forgets its Slack CLI login. The run folder stays, as the record.
#
#   teardown.sh <run folder> [--keep-app]
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
T="$(cd "${1:?usage: teardown.sh <run folder> [--keep-app]}" && pwd)"
KEEP_APP=0; [ "${2:-}" = "--keep-app" ] && KEEP_APP=1
UNIT="$HOME/.config/systemd/user/pixie-relay.service"
LOG="$T/e2e/teardown.txt"
mkdir -p "$T/e2e"
export PIXIE_RELAY_STATE_DIR="$T/relay-state" SLACK_CONFIG_DIR="$T/slack-config"
RELAY=(node "$REPO/command-center/relay/dist/bin/command-center.js")
SLACK="$HOME/.slack/bin/slack"
say() { echo "$*" | tee -a "$LOG" >&2; }
say "teardown $T at $(date -u +%FT%TZ)"

# Only this run's service: the unit names its state dir.
if [ -f "$UNIT" ] && grep -q "PIXIE_RELAY_STATE_DIR=$T/relay-state" "$UNIT"; then
  "${RELAY[@]}" setup service remove --json >>"$LOG" 2>&1 && say "service removed" || say "service remove failed"
else
  say "no service of this run installed"
fi

APP="$(jq -r '[.. | objects | select(has("app_id") and has("team_id")) | .app_id][0] // empty' "$T/relay-state/slack-app/.slack/apps.dev.json" 2>/dev/null)"
if [ -n "$APP" ] && [ $KEEP_APP = 0 ]; then
  if (cd "$T/relay-state/slack-app" && "$SLACK" app delete --app "$APP" --force --skip-update --no-color </dev/null >>"$LOG" 2>&1); then
    say "app $APP deleted"
  else
    say "app $APP: delete failed (see $LOG); delete it in Slack's app settings"
  fi
elif [ -n "$APP" ]; then
  say "app $APP kept"
else
  say "no app recorded"
fi

# Forget the run's login locally, never `slack logout`: its server-side revoke also revokes the
# same user's CLI login in ~/.slack, which signs this machine's own relay out.
if [ -f "$SLACK_CONFIG_DIR/credentials.json" ]; then
  rm -f "$SLACK_CONFIG_DIR/credentials.json" && say "Slack CLI login removed from the run folder"
fi
