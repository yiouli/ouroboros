#!/usr/bin/env bash
# /ob:build names the work tool for each moment of the build, so the supervisor can report it from the
# work record, and looks the project's context up before it builds. TEETH: a lost line is caught.
set -uo pipefail
fails=0
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../../lib/rules.sh"
S="$HERE/../../../../plugins/ouroboros/skills/build/SKILL.md"
rules_suite build-work-tools "$S" "Call \`work_start\` before step 1" "Call \`work_stage\` at every stage change" \
  "\`delivered\` once every criterion passed or was skipped by the owner" "Call \`work_requirements\` with it." \
  "Call \`work_criteria\` with them." "call \`work_design\` with the change doc's GitHub URL" "Call \`work_tasks\` with the tasks in that order." \
  "calling \`work_task\` as each one starts building, starts verifying and is done" "call \`work_verified\` with each whole-build criterion's result" \
  "call \`work_pr\` with it" "Call \`work_block\` with the actions the owner takes to clear it" "call \`work_unblock\` and resume where you were" \
  "Call the tool for each revised decision again" || fails=1
# The criteria step says what a completion criterion is for (GH-1080). TEETH: a lost purpose is caught.
rules_suite build-criteria-purpose "$S" "The criteria do two jobs." "would very likely call its pass or fail the same way" \
  "You can check it yourself, with what you have." "make each call a criterion needs now, on your best judgment" || fails=1
# Verifying means testing like a real user on the running unit, with a page for each kind of application
# (GH-1072). TEETH: a lost instruction or a lost page is caught.
rules_suite build-real-user "$S" "test the change like a real user, end to end" "Don't rely on local tests alone" \
  "checks that don't run the unit" "pick the ones that suit your change" "\`e2e-web-app.md\`" "\`e2e-service.md\`" "\`e2e-cli.md\`" "\`e2e-agent.md\`" "\`e2e-library.md\`" || fails=1
for f in web-app service cli agent library; do
  [ -s "$(dirname "$S")/references/e2e-$f.md" ] && echo "ok    references/e2e-$f.md is there" || { echo "FAIL  references/e2e-$f.md is missing"; fails=1; }
done
rules_suite build-agent-page "$(dirname "$S")/references/e2e-agent.md" "An eval is not a check" "it runs where the unit runs" "See the eval fail without the change." || fails=1
rules_suite build-context-lookups "$S" "Before the task's first edit, run \`ob context impact --file <path>\`" \
  "Look up what the project already knows about it with \`ob context context \"<what the request is about>\"\`" || fails=1
# The Proof section shows each criterion's evidence at a glance, with a page for how and the tools that capture and
# host pictures and clips. TEETH: a lost instruction, page or tool is caught.
D="$(dirname "$S")"
rules_suite build-proof "$S" "give each completion criterion an entry that shows its evidence" \
  "without opening the code or running anything" "/references/proof.md\`" \
  "A picture or a clip reaches the owner only once it is uploaded" "/scripts/host-proof.sh <file>...\`" || fails=1
rules_suite build-proof-page "$D/references/proof.md" "#1106" "#1103" "scripts/record.mjs" "scripts/host-proof.sh" \
  "Install nothing and sign in to nothing for them." || fails=1
for f in web-app service cli agent library; do
  rules_suite "build-proof-$f" "$D/references/e2e-$f.md" "In the Proof section" || fails=1
done
for f in record.mjs host-proof.sh; do
  [ -x "$D/scripts/$f" ] && echo "ok    scripts/$f is there" || { echo "FAIL  scripts/$f is missing or not executable"; fails=1; }
done
# The last step cleans up what a merged build left behind, with its script (cleanup/run.sh proves the script).
# TEETH: a lost step or script is caught.
rules_suite build-cleanup "$S" "8. **Clean up**" "\`bash \${CLAUDE_SKILL_DIR}/scripts/cleanup.sh <branch>...\`" "Steps 1 to 5, 7 and 8 run in order" || fails=1
[ -x "$D/scripts/cleanup.sh" ] && echo "ok    scripts/cleanup.sh is there" || { echo "FAIL  scripts/cleanup.sh is missing or not executable"; fails=1; }
exit "${fails:-0}"
