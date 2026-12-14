#!/usr/bin/env bash
# z-communication-confirm-request records a feature's requirements from the owner's quoted words in the
# context graph: it picks the area, records the words (typed, or passed on from Slack) with the requirements and the
# decision of what moved in one ob context record, records each default as the agent's decision with a
# question, and supersedes the default with the owner's reply. A change records no requirements. /ob:build makes the design
# branch and its worktree before the step writes, and hands the area and row ids to the design step.
# Its open items are requirement readings in one numbered list, a gap about how the work is built
# goes to the design step, each confirmation opens one owner task, and its records say what they are about.
# TEETH: a lost rule in either skill is caught.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS="$HERE/../../../../plugins/ouroboros/skills"
S="$SKILLS/z-communication-confirm-request/SKILL.md"
B="$SKILLS/build/SKILL.md"
. "$HERE/../../lib/rules.sh"
fails=0
rules_suite confirm-request "$S" "ob context record confirm.json" \
  "\`said\` holds their words exactly as typed" "a Slack message the command center passed into" \
  "\`record\` refuses them unless a session of the project holds them word for word" \
  "ob context context \"<what the message is about>\"" "a folder under the docs directory named from the request" \
  "ob context export --area <area>" "Decided by the agent on <date>; nobody reviewed it." "then the question the message asks the owner" \
  "Link each one \`RESTS_ON\` the owner's words it comes from" \
  "owner's decision that \`SUPERSEDES\` it" "\"Decided by the owner on <date>.\"" \
  "When \`record\` refuses them" "Tell \`/ob:build\` the message, the comment's link, the rows and \`designGaps\`" \
  "A requirement keeps its id beside what it says" "run \`ob context get <row>\`" \
  "A later message is one line per requirement that moved, with none of a new request's parts" || fails=$((fails + 1))
J="$SKILLS/z-communication-confirm-request/references/job.md"
if grep -q "A later message is one line per requirement that moved" "$J"; then echo "ok    the confirmation's job file holds the later-message rule"; else echo "FAIL  the confirmation's job file lacks the later-message rule"; fails=$((fails + 1)); fi
rules_suite build "$B" "for every request, however small: create the build's" \
  "the area and the row ids the confirmation wrote" || fails=$((fails + 1))
# The confirmation holds only requirement readings, as numbered items (docs/request-confirmation,
# "Open items, the hand-over and the owner's task"; ob's build plan, increment 13).
rules_suite confirm-design-gaps "$S" "it is about how the work is built: where something is stored, which part or mechanism does it, how it is tested" \
  "A design gap, listed for the design step: neither a question nor an assumption" \
  "also when the request itself says it is undecided" "which neither asks nor assumes it" \
  "one line each (an empty list when it found none)" || fails=$((fails + 1))
rules_suite confirm-numbered-items "$S" "**The open items**, in one numbered list under one line" \
  "one fact in one sentence that starts \"I'm assuming\", with a number of its own" \
  "never a sentence of assumptions after the list" "numbered as in a new request" || fails=$((fails + 1))
if grep -q "I'm also assuming" "$S" "$SKILLS/z-communication-confirm-request/references/examples.md" "$J"; then echo "FAIL  the confirmation still packs assumptions into an \"I'm also assuming\" sentence"; fails=$((fails + 1)); else echo "ok    no \"I'm also assuming\" sentence is left in the step or its examples"; fi
E="$SKILLS/z-communication-confirm-request/references/examples.md"
if grep -q "^Eight things your request doesn't say:" "$E" && [ "$(grep -cE "^[4-8]\. I'm assuming " "$E")" -eq 5 ]; then echo "ok    the accepted feature example numbers its five assumptions after its three questions"; else echo "FAIL  the accepted feature example does not number its assumptions"; fails=$((fails + 1)); fi
# What each record is about.
rules_suite confirm-about "$S" "Every decision this step records is about a requirement and says so" \
  "is a decision node of its own" || fails=$((fails + 1))
# A requirement gap the design step returns goes through the confirmation, and the design step gets the design gaps.
rules_suite confirm-returned-gaps "$S" "\`requirementGaps\` in its \`result.json\`" "each gap a numbered item" || fails=$((fails + 1))
rules_suite build-gaps "$B" "Run \`ob:z-communication-confirm-request\` once on the requirement gaps the design step found (\`requirementGaps\`)" \
  "the gaps about how the work is built that the confirmation handed over (\`designGaps\`)" || fails=$((fails + 1))
# The eval's scenario and its teeth name the rule they grade.
T="$HERE/evals/confirm/target.mjs"
if grep -q 'id: "design-gap"' "$T" && grep -q 'mustFail: \[.*"design-gap"' "$T" && [ -s "$HERE/evals/confirm/requests/design-gap.md" ]; then echo "ok    the confirm eval holds the design-gap scenario, with teeth"; else echo "FAIL  the confirm eval lacks the design-gap scenario or its teeth"; fails=$((fails + 1)); fi
[ $fails -eq 0 ] && echo "all confirm-request checks passed" || exit 1
