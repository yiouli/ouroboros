# Drives a ticket's thread after its build moved to a new work record. Sourced by drive.sh for --moved-thread, once the
# copy is connected to the test Slack app. One session delivers a first record and starts a second of the same ticket;
# the test user's reply in the ticket's one thread must reach that session. Then the thread is left the way an earlier
# release left it, with its stored root on the first record, which the project no longer holds: after a restart, a
# reply must still reach the session.
cc() { pixie-env exec "$ENV" command-center -- "$@"; }
NONCE=$(date +%s); PROJECT=/tmp/ccv/demo; TICKET="GH-$NONCE"
A="e2e-moved-$NONCE-1"; B="e2e-moved-$NONCE-2"
SESSION=$(cc sh -c 'cd "$1" && HOME=/tmp/ccv/home claude -p "Reply with the one word ready." --output-format json < /dev/null | jq -r .session_id' _ "$PROJECT" 2>/dev/null | tail -1)
[[ "$SESSION" =~ ^[0-9a-f-]{36}$ ]] || fail "no session started in the copy: $SESSION"
RECORDS=$(cc sh -c 'cd "$1" && d=$(HOME=/tmp/ccv/home /repo/plugins/ouroboros/bin/ob work dir) && mkdir -p "$d/work" && echo "$d/work"' _ "$PROJECT") \
  || fail "the copy's ob printed no state folder for $PROJECT"
trap 'cc rm -f "$RECORDS/$A.json" "$RECORDS/$B.json" > /dev/null 2>&1 || true; cc_slack "$ENV" off > /dev/null || true' EXIT
record() {  # <id> <stage> <blockers JSON>
  cc sh -c 'printf %s "$2" > "$1"' _ "$RECORDS/$1.json" \
    "$(printf '{"id":"%s","ticket":"%s","sessions":["%s"],"stage":"%s","requirements":"An e2e build whose thread moves.","designs":[],"criteria":[],"tasks":[],"prs":[],"blockers":%s,"issued":{"criteria":0,"tasks":0},"updated_at":"%s"}' "$1" "$TICKET" "$SESSION" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
}
# The stored root of the ticket's thread, as "<ts> <record its row names> <record its card shows>".
root() {
  cc node -e 'const {DatabaseSync}=require("node:sqlite"); const r=new DatabaseSync("/tmp/ccv/home/.pixie-relay/supervisor.db").prepare("SELECT ts, work_key, json_extract(text, ?) AS shown FROM sent WHERE kind = ? AND text LIKE ?").all("$.workKey", "root", `%${process.argv[1]}%`); for (const x of r) console.log(x.ts, x.work_key, x.shown)' "$TICKET" 2>/dev/null
}
root_shows() {  # <record>, within 3 minutes
  for _ in $(seq 1 60); do [ "$(root | awk '{print $3}')" = "work:$1" ] && return 0; sleep 3; done
  echo "stored root: $(root)"; return 1
}
reached() {  # <words>: the session's transcript holds exactly them as its input, within 90 s
  for _ in $(seq 1 45); do
    cc sh -c 'cat /tmp/ccv/home/.claude/projects/*/"$1".jsonl | jq -r "select(.type==\"user\" and .isMeta != true) | .message.content | if type==\"string\" then . else ([.[] | select(.type==\"text\") | .text] | join(\" \")) end"' _ "$SESSION" 2>/dev/null | grep -qxF "$1" && return 0
    sleep 2
  done
  return 1
}
replies() {  # <screenshot name> <words>
  node .claude/skills/run-command-center/replies.mjs "$TEAM" "$DM" "$STATE" "$CHANNEL_KIND" "$SHOTS" thread "$1" "$Q" "$2" || fail "the $1 step failed (above)"
  local thread; thread=$(cc sh -c 'curl -s -H "Authorization: Bearer $SLACK_BOT_TOKEN" "https://slack.com/api/conversations.replies?channel=$1&ts=$2" | jq -r ".messages[1:][].text"' _ "$DM" "$(root | awk '{print $1}')" 2>/dev/null)
  echo "the thread, after \"$2\":"; printf '%s\n' "$thread" | sed 's/^/  /'
  printf '%s\n' "$thread" | grep -q "No session works on" && fail "the reply was refused: no session works on it"
  reached "$2" || fail "the session didn't get \"$2\""
  echo "the session got exactly: $2"
}

# The supervisor posts no status message for work its first snapshot finds, so the first record waits for that snapshot.
for _ in $(seq 1 45); do
  [ "$(cc node -e 'const {DatabaseSync}=require("node:sqlite"); console.log(new DatabaseSync("/tmp/ccv/home/.pixie-relay/supervisor.db").prepare("SELECT count(*) AS n FROM snapshot").get().n > 0 ? "yes" : "no")' 2>/dev/null | tail -1)" = yes ] && break
  sleep 2
done
record "$A" building "[]"
root_shows "$A" || fail "the supervisor posted no status message for the first record"
echo "stored root: $(root)"
Q="Which region does $TICKET deploy to?"
at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
record "$A" delivered "[]"
sleep 1   # the records' times are whole seconds, and the second one must have changed last
record "$B" building "[{\"id\":\"b1\",\"needs\":\"$Q\",\"question\":{\"text\":\"$Q\",\"options\":[\"us-west-2\",\"eu-west-1\"]},\"opened_at\":\"$at\",\"cleared_at\":null}]"
root_shows "$B" || fail "the status message didn't move to the second record"
echo "stored root after the build moved: $(root)"
replies moved-thread "Deploy it to us-west-2"

cc rm -f "$RECORDS/$A.json"
cc node -e 'const {DatabaseSync}=require("node:sqlite"); new DatabaseSync("/tmp/ccv/home/.pixie-relay/supervisor.db").prepare("UPDATE sent SET work_key = ? WHERE kind = ? AND text LIKE ?").run("work:"+process.argv[1], "root", `%${process.argv[2]}%`)' "$A" "$TICKET" 2>/dev/null
echo "stored root set back, as an earlier release left it: $(root)"
cc_slack "$ENV" on > /dev/null
sleep 5
for _ in $(seq 1 45); do curl -sf -H "Authorization: Bearer $PASSWORD" "$URL/api/chat/status" | grep -q '"connected":true' && break; sleep 2; done
echo "stored root after the restart: $(root)"
replies moved-thread-restarted "And keep eu-west-1 as the fallback"
echo "run-command-center: moved thread driven; screenshots in $SHOTS"
