# Prints one CHECK line for each check item. The parts run apart, so one that crashes doesn't hide the others.
export PATH="/work/node-$(tr -d 'v \n' < .nvmrc)/bin:$PATH" TZ=utc NODE_OPTIONS="--experimental-vm-modules --max_old_space_size=8192"
unset CI
OUT=$(mktemp -d)
report() { node "$VERIFY/files/report.mjs" "$@"; }

# Type checking the app takes minutes, so it runs beside the tests. Newer checkouts split it into projects.
BUILD=$(grep -q '"references"' tsconfig.json && echo --build)
( NODE_OPTIONS=--max_old_space_size=12288 timeout 25m npx tsc $BUILD > "$OUT/tsc.log" 2>&1; echo $? > "$OUT/tsc.exit" ) &
TSC=$!

# 1. Our own tests: the shared pieces through the adapter, the presets without it, and the flash of the Search rows.
# They stay in a folder of their own, which the type check does not read. Its path needs "tests": newer checkouts choose how to build a file by that.
rm -rf verify-bench; mkdir -p verify-bench/tests
cp "$VERIFY"/files/*.tsx "$VERIFY/files/presets.json" "$ADAPTER/pieces.tsx" verify-bench/tests/
for t in Rows Presets Highlight; do
  timeout 10m npx jest --testMatch "**/verify-bench/tests/verify$t.tsx" --json --outputFile="$OUT/$t.json" > "$OUT/$t.log" 2>&1 &
  PIDS="$PIDS $!"
done
wait $PIDS
rm -rf verify-bench
for t in Rows Presets Highlight; do echo "== $t"; grep -vE '^\s+at ' "$OUT/$t.log" | tail -c 5000; done
report "$OUT/Rows.json" composed-row state-from-row search-query-row single-select-rows card-row multi-select-rows user-rows remaining-rows
report "$OUT/Presets.json" presets-unchanged focus-look

# 2. What is left in the source. Another pull request took the flash out of the Search rows before the last of the real ones
# merged, so for the real change only the source is looked at.
node "$VERIFY/files/static.mjs" "$([ "$CHANGE" = real ] && echo - || echo "$OUT/Highlight.json")"

# 3. The project's own tests around the lists and rows: the base's versions, then the ones the change itself adds or edits.
TESTS="tests/ui/ApproverSelectionListTest.tsx tests/ui/BankAccountPurposeCountrySelectionTest.tsx tests/ui/BaseVacationDelegateSelectionComponentTest.tsx tests/ui/CountrySelectionListTest.tsx
 tests/ui/CurrencySelectionListTest.tsx tests/ui/DynamicCountrySelectionPageTest.tsx tests/ui/DynamicStateSelectionPageTest.tsx tests/ui/NewReportWorkspaceSelectionPageTest.tsx tests/ui/SplitListItemTest.tsx
 tests/ui/ValueSelectionListTest.tsx tests/ui/WorkspaceMembersSelectionListTest.tsx tests/ui/NewChatPageTest.tsx tests/ui/CategoryPickerTest.tsx tests/unit/BaseSelectionListDataDetailsTest.tsx
 tests/unit/BaseSelectionListSectionsTest.tsx tests/unit/BaseSelectionListTest.tsx tests/unit/CategoryTagPickerAutoFocusTest.tsx tests/unit/TransactionGroupListItemTest.tsx tests/unit/UserSelectionListItemTest.tsx
 tests/unit/SuggestionMentionTest.tsx tests/unit/useSelectedItemFocusSyncTest.ts"
OWN=
if [ "$CHANGE" = real ]; then
  # Seven weeks later the base's versions no longer fit: the ones of that commit, with the tests the real change added.
  TESTS=$(ls $TESTS tests/unit/{ListItemPressable,SelectableListItem,UserListItem,InviteMemberListItem,MultiSelectListItem,SingleSelectWithAvatarListItem,SpendRuleListItem,ListItemAvatarPrimitives,ListItemCompactAvatar,ListItemRightCaret,useListItemBackdropColor,MentionSuggestionItem,ListSelectionButton}Test.tsx \
    tests/unit/{getListItemAccessibilityProps,shouldShowRBRIndicator,useRowHighlightAnimation}Test.ts 2>/dev/null)
else
  OWN=$(git diff --name-only --diff-filter=AMR "$BASE" HEAD -- tests | grep -E '[tT]est\.tsx?$' | grep -v perf-test)
  # The old pressable may go, and its test with it.
  [ -e src/components/SelectionList/ListItem/BaseListItem.tsx ] && TESTS="$TESTS tests/ui/BaseListItemTest.tsx"
  git checkout -q "$BASE" -- $TESTS
fi
timeout 15m npx jest $TESTS --json --outputFile="$OUT/existing.json" > "$OUT/existing.log" 2>&1
git reset -q --hard
tail -c 3000 "$OUT/existing.log"
if [ -n "$OWN" ]; then timeout 15m npx jest $OWN --json --outputFile="$OUT/own.json" > "$OUT/own.log" 2>&1; tail -c 3000 "$OUT/own.log"; fi
wait $TSC
grep 'error TS' "$OUT/tsc.log" | head -60
[ "$(cat "$OUT/tsc.exit")" = 0 ] || TYPES="the type check exits $(cat "$OUT/tsc.exit") with $(grep -c 'error TS' "$OUT/tsc.log") errors: $(grep 'error TS' "$OUT/tsc.log" | cut -c1-200 | head -5 | tr '\n' ' ')"
report --all existing-tests "$TYPES" "$OUT/existing.json" ${OWN:+"$OUT/own.json"}
# Out of the way, since a change that has a node_modules of its own can't be applied over a folder of that name.
KEY=$(cat node_modules/.bench-key) && rm -rf "/work/expensify-node-modules/$KEY" && mv node_modules "/work/expensify-node-modules/$KEY"
