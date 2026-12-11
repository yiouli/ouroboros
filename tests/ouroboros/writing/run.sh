#!/usr/bin/env bash
# ob's writing standard (guidance/writing): the standard keeps its fourteen rules, and the rule check
# (`ob prose check`) flags the pointers, in-house words, marks and long sentences the standard names
# while every After sentence of the standard passes it. The other skill suites call
# `ob prose check --only dash,label` on their skills' own text.
# TEETH: a dropped rule, a checker that misses dashes, and a word list without its terms must be caught.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PL="$(cd "$HERE/../../../plugins/ouroboros" && pwd)"
P="$PL/guidance/writing"
OB="$PL/bin/ob"
CHECK="${CHECK:-$OB prose check - --only dash,label}"
PROSE="${PROSE:-$OB prose check -}"
. "$HERE/../lib/rules.sh"
fails=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; fails=$((fails + 1)); }
# The check the other suites call on their skills' own text.
flags() { printf '%s\n' "$1" | $CHECK >/dev/null; [ $? -eq 1 ]; }
passes() { printf '%s\n' "$1" | $CHECK >/dev/null; }
# The whole rule check.
pflags() { printf '%s\n' "$1" | { $PROSE || true; } | grep -q ": $2: "; }
pclean() { printf '%s\n' "$1" | $PROSE >/dev/null; }

forty_one="$(printf 'Word'; for _ in $(seq 40); do printf ' word'; done; printf '.')"
cases() {
  flags "The deploy finished — but the version did not move." && ok "flags an em dash" || bad "em dash"
  flags "The deploy finished – but late." && ok "flags an en dash" || bad "en dash"
  flags "We moved on -- fast." && ok "flags a double hyphen" || bad "double hyphen"
  flags "It works - mostly." && ok "flags a spaced hyphen" || bad "spaced hyphen"
  flags "Net effect: the cache was stale." && ok "flags a label colon" || bad "Net effect:"
  passes "**Must fix:** the count is per process." && ok "passes a code-review severity, a layout label" || bad "Must fix label"
  flags "**Bottom line:** the cache was stale." && ok "flags a bold label colon" || bad "bold label"
  passes "A read-only flag is fine." && ok "passes a hyphenated word" || bad "hyphenated word"
  passes 'Run `a -- b` here.' && ok "passes inline code" || bad "inline code"
  passes $'```\na -- b\n```' && ok "passes a code block" || bad "code block"
  passes $'| a | b |\n|---|---|' && ok "passes a table separator" || bad "table"
  passes $'The steps are these:\n- one\n- two' && ok "passes a colon that introduces a list" || bad "list intro"
  passes "The fix landed on main at 10:30." && ok "passes a time" || bad "time"
  passes "Row 6.2 says so." && ok "--only dash,label runs only those two rules" || bad "--only dash,label ran more than dash and label"
  pflags 'Row 6.2 says "differs from an approved design".' pointer && ok "flags \"Row 6.2 says\"" || bad "Row 6.2 says"
  pflags "Version 15 adds the rows." pointer && ok "flags \"version 15\"" || bad "version 15"
  pflags "The second check round found two problems." word && ok "flags \"check round\"" || bad "check round"
  pflags "$forty_one" long && ok "flags a 41-word sentence" || bad "41-word sentence"
}
if [ "${1:-}" = --cases ]; then cases; exit $fails; fi
cases

# Every After sentence of the standard passes the rule check.
n=0; m=0
while IFS= read -r after; do
  n=$((n + 1))
  pclean "$after" || { m=$((m + 1)); echo "  flagged: $after"; }
done < <(awk -F' \\| ' '/^\| \*\*[0-9]+\./ { a = $3; sub(/ \|$/, "", a); if (a ~ /^"/) { gsub(/^"|"$/, "", a); print a } }' "$P/standard.md")
[ "$n" -ge 10 ] && [ "$m" -eq 0 ] && ok "every After sentence of the standard passes the rule check ($n)" || bad "After sentences: $m of $n flagged"

rules_suite standard "$P/standard.md" "**1. A pointer to something they cannot see.**" "An id the reader will use again stays beside what it holds" "**2. A name they do not know.**" \
  "**3. A phrase standing in for a statement.**" "**4. Nobody doing the action.**" "**5. One word for two things.**" \
  "**6. Too much in one sentence.**" "**7. A point that comes last.**" "**8. Marks the reader has to decode.**" \
  "**9. Detail their part does not need.**" "**10. A sentence that only explains another.**" "**11. The same thing twice.**" \
  "**12. A sentence that tells them nothing.**" "**13. A part the message's job does not call for.**" "**14. More words than the point takes.**" \
  "Squeezing the wording is never an answer" "**What the reader decides on always stays**" "<!-- core -->" "<!-- /core -->" || fails=$((fails + 1))
core="$(awk '/<!-- core -->/{f=1; next} /<!-- \/core -->/{f=0} f' "$P/standard.md" | grep -cE '^[0-9]+\. ')"
[ "$core" -eq 14 ] && ok "the core block holds the fourteen rules, one line each" || bad "the core block holds $core numbered rules"

# A correction goes into the person's own settings and comes back in the reader's description.
D="$(mktemp -d)"
OB_PROFILE_DIR="$D" "$OB" prose learn --sentence "a b c" >/dev/null 2>&1 && OB_PROFILE_DIR="$D" "$OB" prose learn --skip "d e f" >/dev/null 2>&1
reader="$(OB_PROFILE_DIR="$D" "$OB" prose reader 2>/dev/null)"
grep -qF "a b c" <<<"$reader" && grep -qF "d e f" <<<"$reader" && ok "ob prose learn records a sentence and a skip, and ob prose reader prints both" || bad "learn then reader: $reader"
grep -q "reader_stumbles" "$D/profile.local.yaml" 2>/dev/null && ! grep -q "reader_stumbles" "$D/profile.yaml" 2>/dev/null && ok "the correction is kept in the personal part" || bad "the correction is not in profile.local.yaml"
rm -rf "$D"

# The outside reader's two sets of instructions keep their tests and the places ob prose read fills.
rules_suite reader "$P/reader.md" "{{reader}}" "{{knows}}" "{{stumbles}}" "{{seen}}" "1. word:" "2. pointer:" "3. shorthand:" \
  "4. who:" "5. meaning:" "6. packed:" '"retelling"' || fails=$((fails + 1))
rules_suite needs "$P/needs.md" "{{reader}}" "{{knows}}" "{{skips}}" "{{job}}" "{{seen}}" "1. twice:" "2. empty:" \
  "3. explains:" "4. deep:" "5. outside:" "6. wordy:" || fails=$((fails + 1))
T="$(mktemp -d)"; printf '%s\n' "# A title" "" "The first sentence. The second one." > "$T/m.md"
input="$(OB_PROFILE_DIR="$T" "$OB" prose read "$T/m.md" --print-input 2>&1)"
grep -qF "[2] The first sentence. [3] The second one." <<<"$input" && grep -qF "whether that person needs each part of it" <<<"$input" \
  && ok "ob prose read --print-input numbers the units and fills both instructions, calling no model" || bad "print-input: $(head -3 <<<"$input")"
rm -rf "$T"
# Every session starts with the standard's core block: the output style carries it word for word.
core_of() { awk '/<!-- core -->/{f=1} f; /<!-- \/core -->/{f=0}' "$1"; }
RS="$PL/output-styles/readable.md"
[ -n "$(core_of "$P/standard.md")" ] && [ "$(core_of "$RS")" = "$(core_of "$P/standard.md")" ] \
  && ok "the Readable output style carries the standard's core block word for word" || bad "the core block in readable.md differs from standard.md's"
m="$(mktemp)"; sed 's/^1\. Never let/1. Do not let/' "$RS" > "$m"
[ "$(core_of "$m")" != "$(core_of "$P/standard.md")" ] && ok "teeth: a changed core block in the output style is caught" || bad "teeth: a changed core block survived"
rm -f "$m"

# Teeth.
CHECK=true PROSE="$OB prose check - --only label" bash "$0" --cases >/dev/null && bad "teeth: a checker that misses dashes survived" || ok "teeth: a checker that misses dashes is caught"
T="$(mktemp -d)"; mkdir -p "$T/guidance/writing"
grep -v 'check round' "$P/words.md" > "$T/guidance/writing/words.md"
printf '%s\n' "The second check round found two problems." | OB_PLUGIN_ROOT="$T" "$OB" prose check - >/dev/null \
  && ok "teeth: a word list without \"check round\" lets it through" || bad "teeth: the word list is not read from the plugin"
rm -rf "$T"
[ $fails -eq 0 ] && echo "all writing-style checks passed" || { echo "$fails failed"; exit 1; }
