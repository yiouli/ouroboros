#!/usr/bin/env bash
# Drives the command center test copy on Discord, in this worktree's environment on Pixie's hosted service, after
# `pixie-env up` made it ready. The copy runs on the test bot (the project's secret DISCORD_BOT_TOKEN) in the test
# server (DISCORD_TEST_GUILD_ID), owned by the test Discord user (DISCORD_TEST_USER_ID), whom discord.mjs plays from the
# test browser's saved sign-in. Exit 0 only when every step passed.
# Usage: bash .claude/skills/run-command-center/drive-discord.sh [<screenshot dir>]
set -euo pipefail
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel); cd "$ROOT"
# Discord sends each event to every connection of the bot, so two copies on the test bot would both answer: whole
# runs take turns on it with `pixie-env lock`, across every machine of the account.
if [ -z "${DISCORD_TEST_BOT_TURN:-}" ]; then
  DISCORD_TEST_BOT_TURN=1 exec pixie-env lock discord-test-bot --wait 1800 -- bash "$0" "$@"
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
cc() { pixie-env exec "$ENV" command-center -- "$@"; }

stored=$(pixie-env secret list 2>/dev/null || true)
for name in DISCORD_BOT_TOKEN DISCORD_TEST_GUILD_ID DISCORD_TEST_USER_ID; do
  printf '%s\n' "$stored" | grep -qx "$name" || fail "$name is not stored: /ob:hello gap command-center: store the Discord test secrets"
done
STATE=$(ob browser-state --profile test) || fail "this ob has no test browser (ob browser-state); update the ob plugin"
CHANNEL_KIND=$(ob browser-state --profile test --channel)
OB_PLAYWRIGHT=$(ob browser-state --profile test --module) || fail "ob could not fetch its Playwright (ob browser-state --profile test --module)"
export OB_PLAYWRIGHT
[ -s "$STATE" ] || fail "the test Discord user is not signed in on this machine ($STATE is missing): ob browser-login --profile test https://discord.com/login"

cc_discord() { pixie-env exec "$1" command-center -- bash env/cc-discord "$2" 2>&1 | grep -oE '\b(on|off)\b' | tail -1 || true; }
BOT=$(cc sh -c 'curl -s -H "Authorization: Bot $DISCORD_BOT_TOKEN" https://discord.com/api/v10/users/@me' 2>/dev/null | grep -oE '"id": ?"[0-9]+"' | head -1 | grep -oE '[0-9]+' || true)
[ -n "$BOT" ] || fail "Discord refused the test bot's token in $ENV"
# Any other copy still connected as the test bot is a crashed run's leftover, and comes off.
envs_file=$(mktemp)
pixie-env ls --json > "$envs_file" 2>/dev/null || fail "pixie-env ls --json failed, so other copies on the test bot can't be checked"
while read -r other other_url; do
  [ -n "$other" ] || continue
  curl -sf -H "Authorization: Bearer $PASSWORD" "$other_url/api/chat/status" | grep -q "\"bot_user_id\":\"$BOT\"" || continue
  cc_discord "$other" off > /dev/null
  echo "other copy $other: Discord off"
done < <(node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8")); for (const x of e) if (x.slug!==process.argv[1] && x.services?.some(s=>s.name==="command-center"&&s.state==="running")) console.log(x.slug+" "+(x.urls?.["command-center"]??""))' "$ENV" "$envs_file")
rm -f "$envs_file"
[ "$(cc_discord "$ENV" on)" = on ] || fail "could not switch this copy to Discord (bash env/cc-discord on)"
trap 'cc_discord "$ENV" off > /dev/null || true' EXIT
chat=""
for _ in $(seq 1 45); do
  chat=$(curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/chat/status" | json 'j.connected===true && ("connected as " + j.bot_user_id + (j.bot_handle ? " (" + j.bot_handle + ")" : ""))' 2>/dev/null) && break
  chat=""; sleep 2
done
if [ -z "$chat" ]; then
  pixie-env logs "$ENV" --service command-center --tail 400 | node -e 'for (const x of JSON.parse(require("fs").readFileSync(0,"utf8")).lines ?? []) if (/chat|discord/i.test(x.line)) console.log("  " + x.line)' || true
  fail "/api/chat/status says the copy is not connected to Discord after 90 s"
fi
echo "GET /api/chat/status: $chat"
# The copy's owner is the test Discord user, never an owner of this machine's own command center.
real=$(node -e 'try { const t=require("fs").readFileSync(process.argv[1],"utf8"); console.log((t.match(/\b[0-9]{15,20}\b/g) ?? []).join(" ")); } catch { console.log(""); }' "$HOME/.pixie-relay/config.yaml")
owner=$(cc sh -c 'o=$(sed -n "s/^owners: \[\"\{0,1\}\([0-9]*\)\"\{0,1\}\]/\1/p" /tmp/ccv/home/.pixie-relay/config-discord.yaml); case "$o" in "") echo unset ;; "$DISCORD_TEST_USER_ID") case " $1 " in *" $o "*) echo mine ;; *) echo test ;; esac ;; *) echo other ;; esac' _ "$real" 2>/dev/null | tail -1)
[ "$owner" = test ] || fail "the copy's owner is not the test Discord user ($owner)"
# pixie-env exec hides a secret's value in what it prints, so the server's id comes out reversed.
GUILD=$(cc sh -c 'echo "$DISCORD_TEST_GUILD_ID" | rev' | tail -1 | rev)
CHANNEL=$(cc sh -c 'curl -s -H "Authorization: Bot $DISCORD_BOT_TOKEN" "https://discord.com/api/v10/guilds/$DISCORD_TEST_GUILD_ID/channels" | jq -r "[.[] | select(.name==\"cc-e2e\")][0].id // empty"' | tail -1)
[ -n "$CHANNEL" ] || fail "the copy made no channel cc-e2e in the test server"
echo "test copy owner: the test Discord user (not this machine's owner); server $GUILD, channel cc-e2e $CHANNEL"

# A real session from the web app, which the blocked build works in, so the owner's pick and live messages reach it.
projects=$(curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/projects") || fail "/api/projects refused the password"
demo=$(printf '%s' "$projects" | json 'j.projects.find(p=>JSON.stringify(p).includes("/demo\""))?.id') || fail "the fixture's demo project is not listed"
node .claude/skills/run-command-center/shot.mjs "$URL" "$PASSWORD" "$demo" "$SHOTS"
started=$(cc sh -c 'for f in $(ls -t /tmp/ccv/home/.claude/projects/*/*.jsonl); do c=$(head -c 4000 "$f" | grep -o "\"cwd\":\"/tmp/ccv/[a-z]*\"" | head -1 | cut -d\" -f4); case "$c" in /tmp/ccv/demo|/tmp/ccv/plain) echo "$(basename "$f" .jsonl) $c"; exit 0 ;; esac; done; exit 1') \
  || fail "no transcript of the session the web step started"
read -r SESSION PROJECT <<< "$started"
RECORDS=$(cc sh -c 'cd "$1" && d=$(HOME=/tmp/ccv/home /repo/plugins/ouroboros/bin/ob work dir) && mkdir -p "$d/work" && echo "$d/work"' _ "$PROJECT") \
  || fail "the copy's ob printed no state folder for $PROJECT"
NONCE=$(date +%s)
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
Q="Which database does e2e build $NONCE read?"
B="e2e-discord-$NONCE"
cc sh -c 'printf %s "$2" > "$1/$3.json"' _ "$RECORDS" \
  "$(printf '{"id":"%s","sessions":["%s"],"stage":"building","requirements":"An e2e build blocked on the owner.","designs":[],"criteria":[],"tasks":[],"prs":[],"blockers":[{"id":"b1","needs":"%s","question":{"text":"%s","options":["Staging","A copy of production"]},"opened_at":"%s","cleared_at":null}],"issued":{"criteria":0,"tasks":0},"updated_at":"%s"}' "$B" "$SESSION" "$Q" "$Q" "$now" "$now")" "$B"
trap 'cc rm -f "$RECORDS/$B.json" > /dev/null 2>&1 || true; cc_discord "$ENV" off > /dev/null || true' EXIT
echo "blocked build: $B in session $SESSION"
posted() { cc sh -c 'curl -s -H "Authorization: Bot $DISCORD_BOT_TOKEN" "https://discord.com/api/v10/channels/$1/messages?limit=50" | jq -r --arg q "$2" "[.[] | select(.content | contains(\$q))] | length"' _ "$CHANNEL" "$Q" 2>/dev/null | tail -1; }
for _ in $(seq 1 90); do [ "$(posted)" = 1 ] && break; sleep 2; done
[ "$(posted)" = 1 ] || fail "the supervisor posted no status message for the blocked build within 3 minutes"
echo "the build's status message is in cc-e2e"

node .claude/skills/run-command-center/discord.mjs "$GUILD" "$CHANNEL" "$STATE" "$CHANNEL_KIND" "$SHOTS" "$Q" || fail "the Discord step failed (above)"
answered() { cc sh -c 'curl -s -H "Authorization: Bot $DISCORD_BOT_TOKEN" "https://discord.com/api/v10/channels/$1/messages?limit=50" | jq -r --arg q "$2" "[.[] | select(.content | contains(\$q)) | select(.content | contains(\"Resolving: you answered “Staging”\"))] | length"' _ "$CHANNEL" "$Q" 2>/dev/null | tail -1; }
[ "$(answered)" = 1 ] || fail "the build's status message in cc-e2e doesn't say \"Resolving: you answered “Staging”\""
echo "the build's status message in cc-e2e says: Resolving: you answered “Staging”"
# The pick reached the build's session as the owner's own words.
said=$(cc sh -c 'cat /tmp/ccv/home/.claude/projects/*/"$1".jsonl | jq -r "select(.type==\"user\" and .isMeta != true) | .message.content | if type==\"string\" then . else ([.[] | select(.type==\"text\") | .text] | join(\" \")) end | select(. != \"\")"' _ "$SESSION" 2>/dev/null | grep -x -m1 "Staging" || true)
[ "$said" = Staging ] || fail "the build's session never got exactly \"Staging\""
echo "the build's session got exactly: Staging"
echo "run-command-center: driven on Discord; screenshots in $SHOTS"
