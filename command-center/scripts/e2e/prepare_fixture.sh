#!/usr/bin/env bash
# Builds the e2e fixture: a git repository `demo` with a linked worktree `demo-wt`, a folder
# outside git `plain`, an unconfigured repository `other`, and a copy of mock-global-claude-dir
# whose transcripts ran in those folders. A settings file configures `demo` and `plain`, so the
# command center lists two projects, files the worktree's sessions with `demo`, and never reads
# `other`'s (docs/command-center design §6.7). The copy is the .claude folder of a fixture HOME,
# so the cache, folder memory and settings land in the fixture, never in the real home folder.

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
fixture_root="${CCV_E2E_FIXTURE_ROOT:-/tmp/ccv-e2e}"

rm -rf "$fixture_root"
mkdir -p "$fixture_root/demo"
git -C "$fixture_root/demo" init -q -b main
echo "demo" > "$fixture_root/demo/README.md"
git -C "$fixture_root/demo" -c user.email=e2e@example.com -c user.name=e2e add README.md
git -C "$fixture_root/demo" -c user.email=e2e@example.com -c user.name=e2e commit -q -m init
git -C "$fixture_root/demo" worktree add -q -b todo-app "$fixture_root/demo-wt"
mkdir -p "$fixture_root/demo-wt/types"
mkdir -p "$fixture_root/plain" "$fixture_root/other"
git -C "$fixture_root/other" init -q -b main

mkdir -p "$fixture_root/home"
cp -R "$repo_root/mock-global-claude-dir" "$fixture_root/home/.claude"
find "$fixture_root/home/.claude/projects" -name '*.jsonl' -print0 | xargs -0 sed -i.bak \
  -e "s#\"/path/to/Demo/todo-app/types\"#\"$fixture_root/demo-wt/types\"#g" \
  -e "s#\"/path/to/Demo/todo-app\"#\"$fixture_root/demo-wt\"#g" \
  -e "s#\"/path/to/Demo\"#\"$fixture_root/demo\"#g"
find "$fixture_root/home/.claude/projects" -name '*.bak' -delete

# Claude Code names a transcript folder after the folder a session was launched in, with every
# character other than a letter or digit turned into a dash (design §6.4, A.1).
encode_folder() { printf '%s' "$1" | sed 's/[^A-Za-z0-9]/-/g'; }
first_cwd() { grep -o '"cwd":"[^"]*"' "$1" | head -1 | sed 's/^"cwd":"//; s/"$//'; }

# One session each in the folder outside git and in the unconfigured repository, and one in
# `demo-x`, a sibling whose folder name starts with the project's.
projects_dir="$fixture_root/home/.claude/projects"
sample="$projects_dir/sample-project/5c0375b4-57a5-4f26-b12d-d022ee4e51b7.jsonl"
write_session() { # <launch folder> <session id>
  local folder="$projects_dir/$(encode_folder "$1")"
  mkdir -p "$folder"
  sed -E -e "s#\"cwd\":\"$fixture_root/demo[^\"]*\"#\"cwd\":\"$1\"#g" \
    -e "s#\"sessionId\":\"[^\"]*\"#\"sessionId\":\"$2\"#g" "$sample" > "$folder/$2.jsonl"
}
for name in plain other; do
  write_session "$fixture_root/$name" "$(uuidgen | tr 'A-Z' 'a-z')"
done
write_session "$fixture_root/demo-x" 00000000-0000-4000-8000-00000000d0e5

# A session a program started in `demo`, from inside a VS Code session: in the project, in no list
# (design §6.5, §6.8). Its one entry is the sample's first user entry, given the headless fields.
headless_folder="$projects_dir/$(encode_folder "$fixture_root/demo")"
headless_id=00000000-0000-4000-8000-00000000d0e6
mkdir -p "$headless_folder"
grep -m1 '"type":"user"' "$sample" | jq -c --arg cwd "$fixture_root/demo" --arg id "$headless_id" \
  '.cwd = $cwd | .sessionId = $id | .entrypoint = "claude-vscode" | .turnOrigin = "sdk"
   | .message.content = "fixture headless session marigold"' > "$headless_folder/$headless_id.jsonl"

# Each sample transcript moves to the folder named after its first `cwd`, and each subagent
# transcript follows the session it belongs to, so the name-based finder sees them.
for file in "$projects_dir"/sample-project/*.jsonl; do
  case "$(basename "$file")" in agent-*) continue ;; esac
  folder="$projects_dir/$(encode_folder "$(first_cwd "$file")")"
  mkdir -p "$folder"
  mv "$file" "$folder/"
done
for file in "$projects_dir"/sample-project/agent-*.jsonl; do
  session="$(grep -o '"sessionId":"[^"]*"' "$file" | head -1 | sed 's/^"sessionId":"//; s/"$//')"
  mv "$file" "$(dirname "$(find "$projects_dir" -name "$session.jsonl" | head -1)")/"
done
rmdir "$projects_dir/sample-project"

# A crowded transcript root, like a machine with years of sessions outside every project.
crowd="${CCV_E2E_CROWD:-0}"
for ((n = 1; n <= crowd; n++)); do
  folder="$projects_dir/$(encode_folder "$fixture_root/noise/$n")"
  mkdir -p "$folder"
  id="$(printf '00000000-0000-4000-9000-%012d' "$n")"
  printf '{"type":"user","cwd":"%s","sessionId":"%s","uuid":"%s","timestamp":"2026-10-01T00:00:00.000Z","message":{"role":"user","content":"noise %s"}}\n' \
    "$fixture_root/noise/$n" "$id" "$id" "$n" > "$folder/$id.jsonl"
done

# The settings read the Slack tokens from the environment: in the repo's test environment (compose.env.yaml) they
# are the test Slack app's. With SLACK_TEST_USER_ID set too, the test Slack user owns the copy, so a driver signed in
# as the test user gets its direct messages. Without it the owner is made up unless
# CCV_E2E_OWNER names a person of the test workspace, who then gets the supervisor's messages. The owner's own Slack
# account is never the copy's owner. Slack has no project channels, so the projects' channels are made-up ids.
owner=${CCV_E2E_OWNER:-U0E2E} team=T0E2E
if [ -n "${SLACK_TEST_USER_ID:-}" ] && [ -n "${SLACK_BOT_TOKEN:-}" ]; then
  team=$(curl -sf -H "Authorization: Bearer $SLACK_BOT_TOKEN" https://slack.com/api/auth.test | jq -r '.team_id // empty')
  [ -n "$team" ] || { echo "prepare_fixture: Slack refused the test app's bot token" >&2; exit 1; }
  owner=$SLACK_TEST_USER_ID
fi
mkdir -p "$fixture_root/home/.pixie-relay"
cat > "$fixture_root/home/.pixie-relay/config.yaml" <<YAML
slack:
  app_token: env:SLACK_APP_TOKEN
  bot_token: env:SLACK_BOT_TOKEN
  team_id: $team
owners: [$owner]
machine: e2e
projects:
  - dir: $fixture_root/demo
    channel: C0DEMO
  - dir: $fixture_root/plain
    channel: C0PLAIN
YAML
# The same copy on Discord, which `bash env/cc-discord on` serves: the test Discord user owns it, and it talks in the
# channel cc-e2e of the test server.
if [ -n "${DISCORD_TEST_GUILD_ID:-}" ] && [ -n "${DISCORD_TEST_USER_ID:-}" ]; then
  sed -n '/^owners:/,$p' "$fixture_root/home/.pixie-relay/config.yaml" |
    sed "s/^owners: .*/owners: [\"$DISCORD_TEST_USER_ID\"]/" |
    cat <(printf 'discord:\n  bot_token: env:DISCORD_BOT_TOKEN\n  guild_id: "%s"\n  channel_name: cc-e2e\n' "$DISCORD_TEST_GUILD_ID") - \
    > "$fixture_root/home/.pixie-relay/config-discord.yaml"
fi
# The supervisor's waits in minutes, not hours, so a check sees a stall and an unanswered question while it runs.
cat > "$fixture_root/home/.pixie-relay/supervisor.yaml" <<'YAML'
stall_hours: 0.05
answer_minutes: 2
YAML
# The projects' folders trusted, so a terminal session starts in them without Claude Code's trust question.
jq -n --arg demo "$fixture_root/demo" --arg wt "$fixture_root/demo-wt" --arg plain "$fixture_root/plain" \
  '{projects: {($demo): {hasTrustDialogAccepted: true}, ($wt): {hasTrustDialogAccepted: true}, ($plain): {hasTrustDialogAccepted: true}}}' \
  > "$fixture_root/home/.claude.json"
# With GH_SCRATCH_TOKEN set, `demo` pushes to the scratch repository, the only one a test copy may push to or open
# pull requests in. Its main is pushed only when the repository has none, so a starting copy never moves the main
# another copy's session is working against.
if [ -n "${GH_SCRATCH_TOKEN:-}" ]; then
  git -C "$fixture_root/demo" remote add origin https://github.com/yiouli/pixie-swe-scratch.git
  git -C "$fixture_root/demo" config credential.helper '!f() { echo username=x-access-token; echo "password=$GH_SCRATCH_TOKEN"; }; f'
  git -C "$fixture_root/demo" ls-remote --exit-code -q origin main > /dev/null 2>&1 ||
    git -C "$fixture_root/demo" push -q origin main || echo "prepare_fixture: pushing to the scratch repository failed; is GH_SCRATCH_TOKEN a token for yiouli/pixie-swe-scratch with Contents write?" >&2
fi

# Project pages (design, Project pages): two work records in ob's state folder for `demo`, one in flight and
# one delivered.
# ob names a repository by its origin remote's owner and name (<HOME>/.ouroboros/<owner>__<repo>/work/), and one
# with no remote by its folder (<HOME>/.ouroboros/demo/work/).
state=demo
if url=$(git -C "$fixture_root/demo" remote get-url origin 2>/dev/null); then
  state="$(basename "$(dirname "$url")")__$(basename "${url%.git}")"
fi
records="$fixture_root/home/.ouroboros/$state/work"
mkdir -p "$records"
cat > "$records/gh-7-due-dates.json" <<'JSON'
{ "id": "gh-7-due-dates", "sessions": ["00000000-0000-4000-8000-00000000d0e5"], "ticket": "GH-7", "stage": "building",
  "requirements": "Tasks get an optional due date, and overdue tasks show at the top of the list.",
  "designs": [{ "title": "Todo app design", "url": "https://example.com/todo-design" }],
  "criteria": [
    { "id": "c1", "text": "A task saved with a due date shows it in the list", "status": "passed" },
    { "id": "c2", "text": "An overdue task shows above every other task", "status": "pending" } ],
  "tasks": [
    { "id": "t1", "title": "Due date field", "state": "done" },
    { "id": "t2", "title": "Overdue first", "state": "verifying" } ],
  "prs": ["https://github.com/example/demo/pull/8"],
  "blockers": [{ "id": "b1", "needs": "The owner's choice of date format", "opened_at": "2026-06-02T10:00:00Z", "cleared_at": "2026-06-02T12:00:00Z" }],
  "issued": { "criteria": 2, "tasks": 2 }, "updated_at": "2026-06-03T09:00:00Z" }
JSON
cat > "$records/gh-3-first-list.json" <<'JSON'
{ "id": "gh-3-first-list", "sessions": [], "ticket": "GH-3", "stage": "delivered", "requirements": "A first task list.",
  "designs": [], "criteria": [{ "id": "c1", "text": "Tasks can be added", "status": "passed" }], "tasks": [{ "id": "t1", "title": "The list", "state": "done" }],
  "prs": [], "blockers": [], "issued": { "criteria": 1, "tasks": 1 }, "updated_at": "2026-05-20T09:00:00Z" }
JSON

echo "$fixture_root/home/.claude"
