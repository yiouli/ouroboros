# Prints one CHECK line for each check item. The parts run apart, so one that crashes doesn't hide the others.
export PATH="/work/node-$(tr -d 'v \n' < .nvmrc)/bin:$PATH" TZ=utc NODE_OPTIONS="--experimental-vm-modules --max_old_space_size=8192"
unset CI
OUT=$(mktemp -d)
report() { node "$VERIFY/files/report.mjs" "$@"; }

# Type checking the app takes minutes, so it starts first and the tests run beside it. The server's own projects are not touched.
( NODE_OPTIONS=--max_old_space_size=12288 timeout 25m npx tsc > "$OUT/tsc.log" 2>&1; echo $? > "$OUT/tsc.exit" ) &
TSC=$!
# tsc reads the file list when it starts: our test files come after that.
sleep 60

# 1. The screens and the whole app, rendered with our own tests.
cp "$VERIFY"/files/verify*.tsx tests/ui/
timeout 15m npx jest tests/ui/verifyScreens.tsx --json --outputFile="$OUT/screens.json" > "$OUT/screens.log" 2>&1 & SCREENS=$!
timeout 10m npx jest tests/ui/verifyApp.tsx --json --outputFile="$OUT/app.json" > "$OUT/app.log" 2>&1 & APP=$!
wait $SCREENS $APP
rm -f tests/ui/verify*.tsx
tail -c 6000 "$OUT/screens.log"; tail -c 3000 "$OUT/app.log"
report "$OUT/screens.json" share-tab user-filter-popup edit-report room-invite search-router chats-filter people-filter accountant expense-pickers member-invites other-pickers troubleshoot \
  no-false-attendee-error search-you-me old-chats-found waits-for-transition
report "$OUT/app.json" no-background-work

# 2. No code of the provider is left; a comment that names it does not count.
LEFT=$(grep -rnE 'useOptionsList|OptionListContextProvider|OptionsListContext' src | grep -vE '^[^:]+:[0-9]+: *(\*|//|/\*|\{/\*)' | cut -d: -f1 | sort -u)
if [ -z "$LEFT" ]; then echo "CHECK provider-removed pass"; else echo "CHECK provider-removed fail still used in $(echo $LEFT | cut -c1-600)"; fi

# 3. The project's own tests around the touched code: the base's versions, then the ones the change itself adds or edits.
TESTS="tests/unit/OptionsListUtilsTest.tsx tests/unit/TagsOptionsListUtilsTest.ts tests/unit/TaxOptionsListUtilsTest.ts tests/unit/SearchAutocompleteUtilsTest.ts tests/unit/SearchRouterUtilsTest.ts
 tests/unit/SidebarUtilsTest.ts tests/unit/tokenizedSearchTest.ts tests/actions/TaskTest.ts tests/ui/NewChatPageTest.tsx tests/ui/PureReportActionItemTest.tsx tests/ui/MoneyRequestReportPreview.test.tsx"
OWN=
if [ "$CHANGE" = real ]; then
  # Five months later the base's versions no longer fit: the ones of that commit, with the tests the real change added.
  TESTS=$(ls $TESTS tests/unit/PersonalDetailOptionsListUtilsTest.ts tests/unit/usePersonalDetailSearchSelectorTest.tsx tests/unit/useSearchSelectorTest.tsx tests/unit/SearchAutocompleteListTest.tsx \
    tests/ui/IOURequestEditReportCommonTest.tsx 2>/dev/null)
else
  OWN=$(git diff --name-only --diff-filter=AMR "$BASE" HEAD -- tests | grep -E '[tT]est\.tsx?$' | grep -v perf-test)
  git checkout -q "$BASE" -- $TESTS
  # The running app sets this flag on its first load; the test leaves it out, and a list may well wait for it.
  sed -i "s/^describe('NewChatPage', () => {$/&\n    beforeEach(() => Onyx.set(ONYXKEYS.HAS_LOADED_APP, true));/" tests/ui/NewChatPageTest.tsx
  # Pins the exact cap of 500 newest chats, which the maintainers had to loosen later (pull request 104453).
  sed -i "s/  it('should return report options limited by maxRecentReports'/  it.skip('should return report options limited by maxRecentReports'/" tests/unit/OptionsListUtilsTest.tsx
  # Three of these files wrap their page in the old provider, which does nothing for them, and OptionsListUtilsTest builds its lists with
  # createOptionList. A change may delete both, so the tests get a stand-in and the base's function.
  PROVIDER=src/components/OptionListContextProvider
  if [ ! -e $PROVIDER.tsx ] && [ ! -e $PROVIDER ]; then
    STUB=$PROVIDER.tsx
    echo 'export default ({children}: {children: unknown}) => children;' > $STUB
  fi
  if ! grep -qE 'createOptionList\b' src/libs/OptionsListUtils/index.ts; then
    git show "$BASE:src/libs/OptionsListUtils/index.ts" > src/libs/OptionsListUtils/verifyBase.ts
    sed -i -E '0,/^    createOptionList,$/{/^    createOptionList,$/d}' tests/unit/OptionsListUtilsTest.tsx
    sed -i "1i import {createOptionList} from '@libs/OptionsListUtils/verifyBase';" tests/unit/OptionsListUtilsTest.tsx
  fi
fi
timeout 15m npx jest $TESTS --json --outputFile="$OUT/existing.json" > "$OUT/existing.log" 2>&1
rm -f $STUB src/libs/OptionsListUtils/verifyBase.ts
git reset -q --hard
tail -c 3000 "$OUT/existing.log"
if [ -n "$OWN" ]; then timeout 15m npx jest $OWN --json --outputFile="$OUT/own.json" > "$OUT/own.log" 2>&1; tail -c 3000 "$OUT/own.log"; fi
wait $TSC
grep 'error TS' "$OUT/tsc.log" | head -60
[ "$(cat "$OUT/tsc.exit")" = 0 ] || TYPES="the type check exits $(cat "$OUT/tsc.exit") with $(grep -c 'error TS' "$OUT/tsc.log") errors: $(grep 'error TS' "$OUT/tsc.log" | cut -c1-200 | head -5 | tr '\n' ' ')"
report --all existing-tests "$TYPES" "$OUT/existing.json" ${OWN:+"$OUT/own.json"}
