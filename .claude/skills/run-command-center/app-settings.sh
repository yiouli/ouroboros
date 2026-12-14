# The app settings step, which `drive.sh --app-settings` sources once the copy is connected to Slack, in place of the
# web and blocker steps. It drives the command center's own Slack CLI steps against the test Slack app: the copy is
# put where a launch through the Slack CLI left it when the CLI's login lapsed (the app's record in its slack-app
# folder, a kept manifest hash that isn't its build's, the CLI logged out), then restarted. Every check fails the run.
# Uses drive.sh's ENV, TEAM, DM, STATE, CHANNEL_KIND, SHOTS, fail and cc_slack.
cc() { pixie-env exec "$ENV" command-center -- "$@"; }
# What the copy's server sees: its HOME holds the state folder and the Slack CLI's login.
COPY='export HOME=/tmp/ccv/home PIXIE_RELAY_CONFIG=/tmp/ccv/home/.pixie-relay/config.yaml; S=$HOME/.pixie-relay; cd /repo/command-center/relay'
APP=$(cc sh -c 'b=$(curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" https://slack.com/api/auth.test | jq -r .bot_id); curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/bots.info?bot=$b" | jq -r .bot.app_id' 2>/dev/null | tail -1)
[ -n "$APP" ] || fail "Slack named no app for the test bot"
# stage <app id> <logged out: yes|no>: the app's record, a stale kept hash, no earlier ask, and the CLI's login.
stage() {
  cc bash -c "$COPY"'
    node -e "import(\"./dist/launch/app-project.js\").then((m) => m.renderAppProject(process.argv[1]))" "$S"
    o=$(sed -n "s/^owners: \[\(.*\)\]/\1/p" "$S/config.yaml")
    printf "{\"%s\":{\"app_id\":\"%s\",\"IsDev\":true,\"team_id\":\"%s\",\"user_id\":\"%s\"}}\n" "$1" "$2" "$1" "$o" > "$S/slack-app/.slack/apps.dev.json"
    printf "%064d\n" 0 > "$S/manifest.sha256"
    rm -f "$S/app-settings-login.json"
    [ "$3" = no ] || rm -f "$HOME/.slack/credentials.json"' _ "$TEAM" "$1" "$2" > /dev/null || fail "could not stage the copy's app settings"
}
restart() {
  [ "$(cc_slack "$ENV" on)" = on ] || fail "could not restart the copy (bash env/cc-slack on)"
  for _ in $(seq 1 45); do curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/chat/status" | grep -q '"connected":true' && return; sleep 2; done
  fail "the copy did not reconnect to Slack within 90 s of a restart"
}
SINCE=$(date +%s)
mkdir -p "$SHOTS"
# The bot's top-level messages in the direct messages since this step began whose text matches <pattern>, one
# "<ts> <ticket or ->" a line.
asks() {
  cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.history?channel=$1&oldest=$2&limit=200"' _ "$DM" "$SINCE" 2>/dev/null |
    node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); for (const m of (j.messages??[]).reverse()) if (m.bot_id && (!m.thread_ts || m.thread_ts===m.ts) && new RegExp(process.argv[1]).test(m.text)) console.log(m.ts+" "+(/slackauthticket (\S+?)`/.exec(m.text)?.[1] ?? "-"))' "$1"
}
# wait_asks <pattern> <count>: until exactly <count> such messages, within 150 s.
wait_asks() {
  for _ in $(seq 1 75); do [ "$(asks "$1" | wc -l)" -ge "$2" ] && break; sleep 2; done
  n=$(asks "$1" | wc -l); [ "$n" -eq "$2" ] || fail "expected $2 message(s) matching /$1/ in the direct messages, saw $n"
}
LOGIN_ASK="Slack CLI.s login on .* has lapsed"
trap 'cc bash -c "$COPY"'"'"'; rm -f "$S/slack-app/.slack/apps.dev.json" "$S/app-settings-login.json"'"'"' > /dev/null 2>&1; cc_slack "$ENV" off > /dev/null || true' EXIT

# 1. A lapsed login gets one message with the ticket to send.
stage "$APP" yes; restart
wait_asks "$LOGIN_ASK" 1
read -r ROOT TICKET <<< "$(asks "$LOGIN_ASK")"
[ "$TICKET" != - ] || fail "the copy's message names no /slackauthticket ticket"
[ "$(asks "within about 10 minutes" | wc -l)" -eq 1 ] || fail "the copy's message doesn't say the ticket lasts about 10 minutes"
echo "lapsed login: one message ($ROOT) with /slackauthticket ${TICKET:0:8}…"
# 2. Restarts and retries post nothing more.
restart; sleep 20; restart; sleep 20
wait_asks "$LOGIN_ASK" 1
echo "two restarts: still one message"
# 3. The test user replies a wrong code, then the right one, in its thread.
slack_user() { node .claude/skills/run-command-center/app-settings.mjs "$TEAM" "$DM" "$STATE" "$CHANNEL_KIND" "$SHOTS" "$@"; }
slack_user slack-app-settings-thread login "$ROOT" wrong-first | tee "$SHOTS/app-settings.log"
grep -q '^signed in Signed in. Pushed the app settings' "$SHOTS/app-settings.log" || fail "the app settings step in Slack failed (above)"
COMMAND=$(grep -oE '/ob-status[a-z0-9_-]*' "$SHOTS/app-settings.log" | head -1)
wait_asks "$LOGIN_ASK" 1
pushed=$(cc bash -c "$COPY"'
  want=$(node dist/bin/command-center.js hook get-manifest | sha256sum | cut -d" " -f1)
  [ "$(cat "$S/manifest.sha256")" = "$want" ] && echo "kept hash: the build'"'"'s"
  [ -e "$S/settings-wait.json" ] || echo "settings-wait.json: gone"
  cd "$S/slack-app" && slack manifest info --source remote --app "$1" --skip-update --no-color < /dev/null 2>&1 | grep -c "\"command\": \"$2\""' _ "$APP" "$COMMAND" 2>/dev/null)
echo "$pushed"
printf '%s\n' "$pushed" | grep -q "kept hash: the build's" || fail "the copy did not keep the pushed manifest's hash"
printf '%s\n' "$pushed" | grep -q "settings-wait.json: gone" || fail "settings-wait.json is still there"
[ "$(printf '%s\n' "$pushed" | tail -1)" = 1 ] || fail "the test app's settings in Slack have no $COMMAND"
echo "pushed: the test app's settings in Slack have $COMMAND"
# 4. A push that fails for another reason is said once, with the CLI's error.
FAILED="couldn.t be pushed"
stage A0NOSUCHAPP no; restart
wait_asks "$FAILED" 1
restart; sleep 20
wait_asks "$FAILED" 1
echo "failed push: one message, none after a restart"
# 5. A later lapse asks again.
stage "$APP" yes; restart
wait_asks "$LOGIN_ASK" 2
echo "a later lapse: a new message with a new ticket"
# 6. The supervisor answered none of the replies in the login's thread, even after the restarts' catch-up.
last=$(cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.replies?channel=$1&ts=$2"' _ "$DM" "$ROOT" 2>/dev/null |
  node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((j.messages??[]).filter((m)=>m.bot_id).at(-1)?.text ?? "")')
case "$last" in "Signed in. Pushed the app settings"*) ;; *) fail "the login's thread ends with another bot reply: $last" ;; esac
echo "the login's thread: the supervisor answered none of its replies"
# 7. A new message asking for a ticket gets one from the supervisor, whose thread then takes the code.
ASK_TEXT="the slack login link expired, can I get a new slackticket"
slack_user slack-app-settings-ask-supervisor say "$ASK_TEXT" > /dev/null || fail "the test user could not send a direct message"
said_ts=""
for _ in $(seq 1 15); do
  said_ts=$(cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.history?channel=$1&oldest=$2&limit=50"' _ "$DM" "$SINCE" 2>/dev/null |
    node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((j.messages??[]).find((m)=>!m.bot_id && m.text===process.argv[1])?.ts ?? "")' "$ASK_TEXT")
  [ -n "$said_ts" ] && break; sleep 2
done
[ -n "$said_ts" ] || fail "the test user's message asking for a ticket is not in the direct messages"
slack_user slack-app-settings-supervisor login "$said_ts" | tee "$SHOTS/app-settings-supervisor.log"
grep -q '^signed in Signed in. Pushed the app settings' "$SHOTS/app-settings-supervisor.log" || fail "the supervisor's ticket did not sign in and push (above)"
echo "asking in a new message: the supervisor gave a ticket, and its code signed in and pushed"
echo "run-command-center: app settings driven; screenshots in $SHOTS"
