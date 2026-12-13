#!/usr/bin/env bash
# Drives the command center running in this worktree's environment on Pixie's hosted service (compose service and
# route `command-center`), after `pixie-env up` made it ready. The service serves the repo's e2e fixture (projects
# demo and plain) behind the test password the spec sets, connected to the test Slack app whose tokens are the
# project's secrets SLACK_APP_TOKEN and SLACK_BOT_TOKEN. Exit 0 only when every step passed.
# Usage: bash .claude/skills/run-command-center/drive.sh [<screenshot dir>]
set -euo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel); cd "$ROOT"
# Slack hands each click and message to one of the test Slack app's connected copies, so that connection can't be
# isolated: whole runs take turns on it with `pixie-env lock`, across every machine of the account. A busy app is
# waited for up to 30 minutes, and a crashed run's turn ends within 30 s. Holding the turn, any other copy still
# connected is a crashed run's leftover and comes off.
if [ -z "${SLACK_TEST_APP_TURN:-}" ]; then
  pixie-env --help 2>&1 | grep -q '^  lock ' || { echo "FAIL: this machine's pixie-env has no lock command; update envd"; exit 1; }
  SLACK_TEST_APP_TURN=1 exec pixie-env lock slack-test-app --wait 1800 -- bash "$0" "$@"
fi
SHOTS=${1:-${TMPDIR:-/tmp}/run-command-center-shots}
PASSWORD=run-command-center   # CCV_PASSWORD in compose.env.yaml
st=$(pixie-env status)
ENV=$(printf '%s\n' "$st" | awk 'NR==1{print $1}')
URL=$(printf '%s\n' "$st" | awk '$1=="command-center"{print $2}')
[ -n "$URL" ] || { echo "no command-center route: is the environment up? pixie-env status says:"; echo "$st"; exit 1; }
echo "env $ENV, command center at $URL"
fail() { echo "FAIL: $*"; exit 1; }
json() { node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8')); const v=($1); if (v===undefined||v===false) process.exit(1); console.log(typeof v==='string'?v:JSON.stringify(v))"; }

version=$(curl -sf "$URL/api/version" | json 'j.version') || fail "/api/version is not the command center's version JSON"
echo "GET /api/version: $version"
auth=$(curl -sf "$URL/api/auth/check" | json 'j.authEnabled===true && j.authenticated===false && "sign-in on, signed out"') \
  || fail "/api/auth/check does not say the sign-in is on"
echo "GET /api/auth/check: $auth"

# Slack: the copy connects to the test Slack app only while this driver switches it on (env/cc-slack), and the
# Slack step acts as the test Slack user. Without the secrets or the test user's sign-in the run fails: nobody chose
# a copy without Slack. Fill a missing one with `/ob:hello gap command-center: <what is missing>`.
SLACK_SECRETS="SLACK_APP_TOKEN SLACK_BOT_TOKEN SLACK_TEST_USER_ID"
stored=$(pixie-env secret list 2>/dev/null || true)
for name in $SLACK_SECRETS; do
  printf '%s\n' "$stored" | grep -qx "$name" || fail "$name is not stored: run \`pixie-env secret set $name\` in your own terminal (it asks for the value without showing it), store each of $SLACK_SECRETS, then \`pixie-env up --wait 1800\` again"
done
STATE=$(ob browser-state --profile test) || fail "this ob has no test browser (ob browser-state); update the ob plugin"
CHANNEL_KIND=$(ob browser-state --profile test --channel)
OB_PLAYWRIGHT=$(ob browser-state --profile test --module) || fail "ob could not fetch its Playwright (ob browser-state --profile test --module)"
export OB_PLAYWRIGHT
[ -s "$STATE" ] || fail "the test Slack user is not signed in on this machine ($STATE is missing): /ob:hello gap command-center: sign the Slack test user in"
cc_slack() { pixie-env exec "$1" command-center -- bash env/cc-slack "$2" 2>&1 | grep -oE '\b(on|off)\b' | tail -1 || true; }
BOT=$(pixie-env exec "$ENV" command-center -- sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" https://slack.com/api/auth.test' 2>/dev/null | grep -oE '"user_id":"[A-Z0-9]+"' | cut -d'"' -f4)
[ -n "$BOT" ] || fail "Slack refused the test app's bot token in $ENV"
# The two tokens must be one app's: an app-level token names its app in its second field, the bot's app comes from Slack.
apps=$(pixie-env exec "$ENV" command-center -- sh -c 'b=$(curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" https://slack.com/api/auth.test | grep -oE "\"bot_id\":\"[A-Z0-9]+\"" | cut -d\" -f4); curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/bots.info?bot=$b" | grep -oE "\"app_id\":\"[A-Z0-9]+\"" | cut -d\" -f4; echo "$SLACK_APP_TOKEN" | cut -d- -f3' 2>/dev/null | tail -2 | tr '\n' ' ')
read -r bot_app socket_app <<< "$apps"
[ -n "$bot_app" ] && [ "$bot_app" = "$socket_app" ] || fail "the stored Slack tokens belong to different apps (bot token: ${bot_app:-unknown}, SLACK_APP_TOKEN: ${socket_app:-unknown}): store the app-level token of the bot token's app with \`pixie-env secret set SLACK_APP_TOKEN\`"
echo "test Slack app: $bot_app, both tokens"
# Through a file: pixie-env writes only its first 64 KB of the list into a pipe.
envs_file=$(mktemp)
pixie-env ls --json > "$envs_file" 2>/dev/null || fail "pixie-env ls --json failed, so other copies on the test Slack app can't be checked; run it to see why"
envs=$(cat "$envs_file"); rm -f "$envs_file"
others=$(printf '%s' "$envs" | node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8")); for (const x of e) if (x.slug!==process.argv[1] && x.services?.some(s=>s.name==="command-center"&&s.state==="running")) console.log(x.slug+" "+(x.urls?.["command-center"]??""))' "$ENV") ||
  fail "pixie-env ls --json printed no environment list, so other copies on the test Slack app can't be checked: ${envs:0:200}"
while read -r other other_url; do
  [ -n "$other" ] || continue
  # Only a copy connected as this run's bot shares its app; one on another app's tokens is left alone.
  curl -sf -H "Authorization: Bearer $PASSWORD" "$other_url/api/chat/status" | grep -q "\"bot_user_id\":\"$BOT\"" || continue
  state=$(cc_slack "$other" off)
  if [ "$state" != off ] && curl -sf -H "Authorization: Bearer $PASSWORD" "$other_url/api/chat/status" | grep -q '"connected":true'; then
    fail "the copy in $other stays connected to the test Slack app outside any run's turn (built before env/cc-slack): rebuild it with \`pixie-env up\` from its worktree, or put it to sleep with \`pixie-env sleep $other\` if nobody uses it"
  fi
  echo "other copy $other: Slack off"
done <<< "$others"
[ "$(cc_slack "$ENV" on)" = on ] || fail "could not switch this copy's Slack on (bash env/cc-slack on)"
trap 'cc_slack "$ENV" off > /dev/null || true' EXIT
slack=""
for _ in $(seq 1 45); do   # the server restarts, then the Socket Mode connection comes a few seconds after the web app answers
  slack=$(curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/chat/status" | json 'j.connected===true && ("connected as " + j.bot_user_id + (j.bot_handle ? " (" + j.bot_handle + ")" : ""))' 2>/dev/null) && break
  slack=""; sleep 2
done
if [ -z "$slack" ]; then
  echo "server log lines about Slack:"
  pixie-env logs "$ENV" --service command-center --tail 400 | node -e 'for (const x of JSON.parse(require("fs").readFileSync(0,"utf8")).lines ?? []) if (/slack/i.test(x.line)) console.log("  " + x.line)' || true
  fail "/api/chat/status says the copy is not connected to Slack after 90 s (are the secrets the test app's, and is the environment up to date? pixie-env up --wait 1800)"
fi
echo "GET /api/chat/status: $slack"
config=$(pixie-env exec "$ENV" command-center -- cat /tmp/ccv/home/.pixie-relay/config.yaml)
TEAM=$(printf '%s\n' "$config" | awk '$1=="team_id:"{print $2; exit}')
# The copy's owner is the SLACK_TEST_USER_ID secret, and pixie-env exec hides secret values in what it prints, so
# the owner is read and used inside the copy. In the copy's settings: owners: [<id>].
OWNER_IN_COPY='o=$(sed -n "s/^owners: \[\(.*\)\]/\1/p" /tmp/ccv/home/.pixie-relay/config.yaml)'
# This machine's own owners, from its settings' `owners:` line or list, in either YAML form.
real=$(node -e 'try { const t=require("fs").readFileSync(process.argv[1],"utf8"); console.log((t.match(/U[A-Z0-9]{6,}/g) ?? []).join(" ")); } catch { console.log(""); }' "$HOME/.pixie-relay/config.yaml")
owner=$(pixie-env exec "$ENV" command-center -- sh -c "$OWNER_IN_COPY"'; case "$o" in U0E2E|"") echo unset ;; *) case " $1 " in *" $o "*) echo mine ;; *) echo test ;; esac ;; esac' _ "$real" 2>/dev/null | tail -1)
case "$owner" in
  test) ;;
  unset) fail "the copy's owner is not the test Slack user: is SLACK_TEST_USER_ID stored, and was the environment brought up after? pixie-env up --wait 1800" ;;
  mine) fail "the copy's owner is an owner of this machine's own command center: SLACK_TEST_USER_ID must be the test Slack user, never the owner" ;;
  *) fail "could not read the copy's owner from its settings" ;;
esac
# The bot's direct messages with the test user, where the copy's messages are.
DM=$(pixie-env exec "$ENV" command-center -- sh -c "$OWNER_IN_COPY"'; curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" -d "users=$o" https://slack.com/api/conversations.open' 2>/dev/null | grep -oE '"id":"D[A-Z0-9]+"' | head -1 | cut -d'"' -f4 || true)
[ -n "$DM" ] || fail "Slack gave no direct-message channel between the test app's bot and the copy's owner"
echo "test copy owner: the test Slack user (not this machine's owner), team $TEAM, direct messages $DM"
image_cc=$(pixie-env exec "$ENV" command-center -- claude --version 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
here_cc=$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
echo "Claude Code in the image: $image_cc; on this machine: ${here_cc:-not installed}"
[ -z "$here_cc" ] || [ "$image_cc" = "$here_cc" ] || echo "WARN: the image runs Claude Code $image_cc and this machine $here_cc: move command-center/env/Dockerfile's pin to $here_cc"
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/projects")
echo "GET /api/projects signed out: $code"; [ "$code" = 401 ] || fail "expected 401 signed out"
projects=$(curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/projects") || fail "/api/projects refused the password"
names=$(printf '%s' "$projects" | json 'j.projects.map(p=>p.meta?.projectName ?? p.name ?? p.id).join(", ")') \
  || fail "/api/projects is not the project list: $(printf '%s' "$projects" | cut -c1-200)"
echo "GET /api/projects signed in: $names"
demo=$(printf '%s' "$projects" | json 'j.projects.find(p=>JSON.stringify(p).includes("/demo\""))?.id') \
  || fail "the fixture's demo project is not listed"

node .claude/skills/run-command-center/shot.mjs "$URL" "$PASSWORD" "$demo" "$SHOTS"
node .claude/skills/run-command-center/slack.mjs "$TEAM" "$DM" "$STATE" "$CHANNEL_KIND" "$SHOTS" || fail "the Slack step failed (above)"

# Two builds blocked on a question, as ob's work records in the copy: the first works in the session the Slack step
# started, so the owner's pick reaches it; the second names a session nobody has, so the pick can't reach it. The
# copy's supervisor reads them with the repo's own ob and posts each build's status message in the direct messages.
cc() { pixie-env exec "$ENV" command-center -- "$@"; }
started=$(cc sh -c 'for f in $(ls -t /tmp/ccv/home/.claude/projects/*/*.jsonl); do c=$(head -c 4000 "$f" | grep -o "\"cwd\":\"/tmp/ccv/[a-z]*\"" | head -1 | cut -d\" -f4); case "$c" in /tmp/ccv/demo|/tmp/ccv/plain) echo "$(basename "$f" .jsonl) $c"; exit 0 ;; esac; done; exit 1') \
  || fail "no transcript of the session the Slack step started"
read -r SESSION PROJECT <<< "$started"
# ob keeps a project's work records in the work folder of its state folder, which `ob work dir` prints.
RECORDS=$(cc sh -c 'cd "$1" && d=$(HOME=/tmp/ccv/home /repo/plugins/ouroboros/bin/ob work dir) && mkdir -p "$d/work" && echo "$d/work"' _ "$PROJECT") \
  || fail "the copy's ob printed no state folder for $PROJECT"
NONCE=$(date +%s)
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
record() {  # <id> <session> <question>
  printf '{"id":"%s","sessions":["%s"],"stage":"building","requirements":"An e2e build blocked on the owner.","designs":[],"criteria":[],"tasks":[],"prs":[],"blockers":[{"id":"b1","needs":"%s","question":{"text":"%s","options":["Staging","A copy of production"]},"opened_at":"%s","cleared_at":null}],"issued":{"criteria":0,"tasks":0},"updated_at":"%s"}' "$1" "$2" "$3" "$3" "$now" "$now"
}
Q1="Which database does e2e build $NONCE-1 read?"
Q2="Which database does e2e build $NONCE-2 read?"
cc sh -c 'printf %s "$2" > "$1/e2e-blocker-$4-1.json" && printf %s "$3" > "$1/e2e-blocker-$4-2.json"' _ "$RECORDS" \
  "$(record "e2e-blocker-$NONCE-1" "$SESSION" "$Q1")" "$(record "e2e-blocker-$NONCE-2" "00000000-0000-4000-8000-0000000dead1" "$Q2")" "$NONCE"
trap 'cc rm -f "$RECORDS/e2e-blocker-$NONCE-1.json" "$RECORDS/e2e-blocker-$NONCE-2.json" > /dev/null 2>&1 || true; cc_slack "$ENV" off > /dev/null || true' EXIT
echo "blocked builds: e2e-blocker-$NONCE-1 in session $SESSION, e2e-blocker-$NONCE-2 in no session ($RECORDS)"
node .claude/skills/run-command-center/blocker.mjs "$TEAM" "$DM" "$STATE" "$CHANNEL_KIND" "$SHOTS" "$Q1" "$Q2" || fail "the blocker step failed (above)"
# What the supervisor replied in each status message's thread, read with the bot's token. A status message is found
# by its build's id, which its Details button holds: an answered blocker may leave the message.
reply() {  # <build id> <pattern of the expected reply>
  for _ in $(seq 1 30); do
    got=$(cc sh -c 'h=$(curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.history?channel=$1&limit=50"); ts=$(printf %s "$h" | jq -r --arg q "$2" "[.messages[] | select((.blocks // []) | tostring | contains(\$q))][0].ts // empty"); [ -n "$ts" ] && curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.replies?channel=$1&ts=$ts" | jq -r ".messages[1:][].text"' _ "$DM" "$1" 2>/dev/null | grep -m1 "$2" || true)
    [ -n "$got" ] && { echo "$got"; return 0; }
    sleep 2
  done
  return 1
}
r1=$(reply "e2e-blocker-$NONCE-1" "Delivered to the session") || fail "no \"Delivered to the session\" reply under build $NONCE-1's status message"
echo "build $NONCE-1's thread: $r1"
r2=$(reply "e2e-blocker-$NONCE-2" "couldn't pass it on\|No session") || fail "no reply saying the pick didn't reach build $NONCE-2's session"
echo "build $NONCE-2's thread: $r2"

echo "server log, last lines:"
pixie-env logs "$ENV" --service command-center --tail 5 | node -e 'for (const x of JSON.parse(require("fs").readFileSync(0,"utf8")).lines ?? []) console.log("  " + x.line)' \
  || echo "  (no log lines)"
echo "run-command-center: driven; screenshots in $SHOTS"
