#!/usr/bin/env bash
# Drives the command center running in this worktree's environment on Pixie's hosted service (compose service and
# route `command-center`), after `pixie-env up` made it ready. The service serves the repo's e2e fixture (projects
# demo and plain) behind the test password the spec sets, connected to the test Slack app whose tokens are the
# project's secrets SLACK_APP_TOKEN and SLACK_BOT_TOKEN. Exit 0 only when every step passed.
# Usage: bash .claude/skills/run-command-center/drive.sh [--app-settings|--moved-thread] [<screenshot dir>]
# With --app-settings it drives the command center's own Slack CLI steps (app-settings.sh) in place of the web and
# blocker steps, and with --moved-thread a reply in a ticket's thread after its build moved to a new work record
# (moved-thread.sh).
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
APP_SETTINGS=0; MOVED_THREAD=0
[ "${1:-}" = --app-settings ] && { APP_SETTINGS=1; shift; }
[ "${1:-}" = --moved-thread ] && { MOVED_THREAD=1; shift; }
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
if [ "$APP_SETTINGS" = 1 ]; then . .claude/skills/run-command-center/app-settings.sh; exit 0; fi
if [ "$MOVED_THREAD" = 1 ]; then . .claude/skills/run-command-center/moved-thread.sh; exit 0; fi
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
blocker() {  # <id> <question> <option 1> <option 2> <opened at> <cleared at or null>
  printf '{"id":"%s","needs":"%s","question":{"text":"%s","options":["%s","%s"]},"opened_at":"%s","cleared_at":%s}' "$1" "$2" "$2" "$3" "$4" "$5" "$6"
}
record() {  # <id> <session> <question>, or <id> <session> - <blockers JSON>
  local blockers=${4:-[$(blocker b1 "$3" Staging "A copy of production" "$now" null)]}
  printf '{"id":"%s","sessions":["%s"],"stage":"building","requirements":"An e2e build blocked on the owner.","designs":[],"criteria":[],"tasks":[],"prs":[],"blockers":%s,"issued":{"criteria":0,"tasks":0},"updated_at":"%s"}' "$1" "$2" "$blockers" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
Q1="Which database does e2e build $NONCE-1 read?"
Q2="Which database does e2e build $NONCE-2 read?"
cc sh -c 'printf %s "$2" > "$1/e2e-blocker-$4-1.json" && printf %s "$3" > "$1/e2e-blocker-$4-2.json"' _ "$RECORDS" \
  "$(record "e2e-blocker-$NONCE-1" "$SESSION" "$Q1")" "$(record "e2e-blocker-$NONCE-2" "00000000-0000-4000-8000-0000000dead1" "$Q2")" "$NONCE"
trap 'cc rm -f "$RECORDS/e2e-blocker-$NONCE-1.json" "$RECORDS/e2e-blocker-$NONCE-2.json" > /dev/null 2>&1 || true; cc_slack "$ENV" off > /dev/null || true' EXIT
echo "blocked builds: e2e-blocker-$NONCE-1 in session $SESSION, e2e-blocker-$NONCE-2 in no session ($RECORDS)"
# Once both status messages are up, the bot posts the Open status dashboard button under them, the message the
# command center posts with its morning summary, so the blocker step finds it at the bottom of the conversation.
posted() { cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.history?channel=$1&limit=20" | jq -r "[.messages[] | select((.blocks // []) | tostring | contains(\"e2e-blocker-$2-\"))] | length"' _ "$DM" "$NONCE" 2>/dev/null; }
for _ in $(seq 1 90); do [ "$(posted)" = 2 ] && break; sleep 2; done
[ "$(posted)" = 2 ] || fail "the supervisor posted no status message for both blocked builds within 3 minutes"
cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" -H "Content-Type: application/json; charset=utf-8" https://slack.com/api/chat.postMessage -d "{\"channel\":\"$1\",\"text\":\"Open status dashboard\",\"blocks\":[{\"type\":\"actions\",\"elements\":[{\"type\":\"button\",\"action_id\":\"cc_dashboard\",\"text\":{\"type\":\"plain_text\",\"text\":\"Open status dashboard\"}}]}]}" | jq -e .ok' _ "$DM" > /dev/null \
  || fail "the bot couldn't post the Open status dashboard button"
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

# Every way the owner answers a blocker reaches the session as their own words (owner-replies design): the latest
# input the build's session got, read from its transcript, must be exactly what the owner picked or typed.
said() {
  cc sh -c 'cat /tmp/ccv/home/.claude/projects/*/"$1".jsonl | jq -r "select(.type==\"user\" and .isMeta != true) | .message.content | if type==\"string\" then . else ([.[] | select(.type==\"text\") | .text] | join(\" \")) end | select(. != \"\")" | tail -n 1' _ "$SESSION" 2>/dev/null
}
said_is() {  # <text>, within 90 s
  for _ in $(seq 1 45); do [ "$(said)" = "$1" ] && return 0; sleep 2; done
  echo "the session's latest input: $(said)"; return 1
}
# A build's status message as "card <blocks>", then each reply under it as "reply <text and blocks>", one a line.
slack_of() {  # <build id>
  cc sh -c 'h=$(curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.history?channel=$1&limit=50"); m=$(printf %s "$h" | jq -c --arg q "$2" "[.messages[] | select((.blocks // []) | tostring | contains(\$q))][0] // empty"); [ -n "$m" ] || exit 0; echo "card $(printf %s "$m" | jq -c .blocks)"; ts=$(printf %s "$m" | jq -r .ts); curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.replies?channel=$1&ts=$ts" | jq -c ".messages[1:][] | {text, blocks}" | sed "s/^/reply /"' _ "$DM" "$1" 2>/dev/null
}
shows() {  # <build id> <card|reply> <text>, within 90 s
  for _ in $(seq 1 45); do slack_of "$1" | grep "^$2 " | grep -qF "$3" && return 0; sleep 2; done; return 1
}
B1="e2e-blocker-$NONCE-1"; B2="e2e-blocker-$NONCE-2"
said_is "Staging" || fail "the pick reached build $NONCE-1's session as something other than \"Staging\""
echo "build $NONCE-1's session got exactly: Staging"
shows "$B1" card "Resolving: you answered “Staging”" || fail "build $NONCE-1's status message doesn't show the blocker answered with Staging"
if slack_of "$B1" | grep "^reply " | grep -qF "needs you"; then
  shows "$B1" reply "Resolving: you answered “Staging”" || fail "build $NONCE-1's blockers reply doesn't show the blocker answered with Staging"
  echo "build $NONCE-1's blockers reply: answered with Staging"
fi
echo "build $NONCE-1's status message: answered with Staging"
# The headline follows the session and the open blocker, not the answer (SV-R75): once the session's turn on the
# pick ends, with its blocker still open, the build reads waiting_on_you. The supervisor's snapshot must first show
# the session idle with an entry after the pick, within 3 minutes.
idle=""
for _ in $(seq 1 90); do
  idle=$(cc node -e 'const {DatabaseSync}=require("node:sqlite"); const {execSync}=require("node:child_process"); const id=process.argv[1];
    const t=execSync(`cat /tmp/ccv/home/.claude/projects/*/${id}.jsonl`, {encoding: "utf8"}).split("\n").filter(Boolean).map(l=>JSON.parse(l));
    const picked=t.findLast(e=>e.type==="user" && JSON.stringify(e.message?.content ?? "").includes("Staging"));
    const r=new DatabaseSync("/tmp/ccv/home/.pixie-relay/supervisor.db").prepare("SELECT json FROM snapshot WHERE key = ?").get("session:"+id);
    const s=r && JSON.parse(r.json);
    console.log(picked && s && s.status!=="working" && (s.lastEntryAt ?? 0) > Date.parse(picked.timestamp) ? s.status : "");' "$SESSION" 2>/dev/null | tail -1)
  [ -n "$idle" ] && break
  sleep 2
done
[ -n "$idle" ] || fail "build $NONCE-1's session didn't end its turn on the pick within 3 minutes, in the supervisor's snapshot"
state=$(curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/overview/$(printf '%s' "$projects" | json "j.projects.find(p=>JSON.stringify(p).includes('\"$PROJECT\"'))?.id")" \
  | json "j.builds.find(b=>b.sessionId===\"$SESSION\")?.state") || fail "/api/overview lists no build for build $NONCE-1's session"
[ "$state" = waiting_on_you ] || fail "build $NONCE-1 reads $state with its session $idle and its answered blocker open, not waiting_on_you"
echo "build $NONCE-1's session is $idle with its answered blocker open: the overview reads it waiting_on_you"
slack_of "$B2" | grep -F "Resolving:" && fail "build $NONCE-2's blocker shows answered though the pick didn't reach a session"
echo "build $NONCE-2: the blocker shows open again"
# The session clears the blocker it was answered; the build then asks another, answered in its dialog's words.
write1() { cc sh -c 'printf %s "$2" > "$1/e2e-blocker-$3-1.json"' _ "$RECORDS" "$(record "$B1" "$SESSION" - "$1")" "$NONCE"; }
Q3="Which region does e2e build $NONCE-1 deploy to?"
at3=$(date -u +%Y-%m-%dT%H:%M:%SZ)
write1 "[$(blocker b1 "$Q1" Staging "A copy of production" "$now" "\"$at3\""),$(blocker b2 "$Q3" us-west-2 eu-west-1 "$at3" null)]"
replies() { node .claude/skills/run-command-center/replies.mjs "$TEAM" "$DM" "$STATE" "$CHANNEL_KIND" "$SHOTS" "$@"; }
replies dialog blocker-1-dialog "$Q3" "Deploy it to us-west-2 only" || fail "the dialog step failed (above)"
said_is "Deploy it to us-west-2 only" || fail "the dialog's words reached build $NONCE-1's session changed"
echo "build $NONCE-1's session got exactly: Deploy it to us-west-2 only"
shows "$B1" card "Resolving: you answered “Deploy it to us-west-2 only”" || fail "build $NONCE-1's status message doesn't show the dialog's answer"
by=$(cc node -e 'const {DatabaseSync}=require("node:sqlite"); const r=new DatabaseSync("/tmp/ccv/home/.pixie-relay/chat.db").prepare("SELECT origin FROM deliveries WHERE session_id = ? ORDER BY delivered_at DESC LIMIT 1").get(process.argv[1]); console.log(r?.origin ?? "none")' "$SESSION" 2>/dev/null)
[ "$by" = owner ] || fail "the dive records the dialog's words as $by's, not the owner's"
echo "the dive shows the dialog's words as the owner's"
# The next blocker is answered by a reply in the build's thread, which the router gives the session.
Q4="Should e2e build $NONCE-1 keep the old table?"
at4=$(date -u +%Y-%m-%dT%H:%M:%SZ)
write1 "[$(blocker b2 "$Q3" us-west-2 eu-west-1 "$at3" "\"$at4\""),$(blocker b3 "$Q4" "Keep it" "Drop it" "$at4" null)]"
replies thread blocker-1-thread "$Q4" "drop the old table" || fail "the thread step failed (above)"
said_is "drop the old table" || fail "the thread reply reached build $NONCE-1's session changed, or not at all"
echo "build $NONCE-1's session got exactly: drop the old table"
shows "$B1" card "Resolving: you answered “drop the old table”" || fail "build $NONCE-1's status message doesn't show the thread reply's answer"
# A reply asking about the whole machine goes to the supervisor, which says it answered itself.
replies thread blocker-1-ask "$Q4" "what else is running on this machine?" || fail "the second thread step failed (above)"
# The command center says in the thread that the supervisor answers, and the supervisor's answer follows that line.
ANSWERING="I'm answering this myself, not the build's session"
answer=""
for _ in $(seq 1 60); do
  thread=$(slack_of "$B1" | grep "^reply " | sed 's/^reply //' | jq -r '.text // "" | gsub("\n"; " ")') || thread=""
  # The build's session may still be answering an earlier reply, so its answers are skipped.
  answer=$(printf '%s\n' "$thread" | sed -n "/^$ANSWERING/,\$p" | sed 1d | grep -v '^The session working on' | head -1) || answer=""
  [ -n "$answer" ] && break
  sleep 3
done
[ -n "$answer" ] || fail "build $NONCE-1's thread has no \"$ANSWERING\" line followed by the supervisor's answer within 3 minutes; the thread: $thread"
echo "build $NONCE-1's thread says: $ANSWERING, because it asks about more than that session knows."
echo "the supervisor answered in build $NONCE-1's thread: $answer"
[ "$(said)" = "drop the old table" ] || fail "the question about the machine reached build $NONCE-1's session"
# A restart keeps the answer: the next snapshot redraws the status message from what the supervisor stored.
cc_slack "$ENV" on > /dev/null
for _ in $(seq 1 45); do curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/chat/status" | grep -q '"connected":true' && break; sleep 2; done
sleep 90
shows "$B1" card "Resolving: you answered “drop the old table”" || fail "after a restart, build $NONCE-1's status message lost the answer"
echo "after a restart, build $NONCE-1's status message still shows: Resolving: you answered “drop the old table”"

echo "server log, last lines:"
pixie-env logs "$ENV" --service command-center --tail 5 | node -e 'for (const x of JSON.parse(require("fs").readFileSync(0,"utf8")).lines ?? []) console.log("  " + x.line)' \
  || echo "  (no log lines)"
echo "run-command-center: driven; screenshots in $SHOTS"
