unset CI
# The built command against a stub Gemini API.
node "$VERIFY/files/checks.mjs"

# The change's types, lint and formatting, which CI holds every merge for.
mapfile -t changed < <(git diff --name-only --diff-filter=d "$BASE" HEAD)
mapfile -t code < <(printf '%s\n' "${changed[@]}" | grep -E '^(packages|integration-tests)/.*\.tsx?$')
if npm run typecheck > /tmp/types.log 2>&1 && npx eslint --max-warnings 0 --no-warn-ignored "${code[@]:-packages/cli/src/nonInteractiveCli.ts}" > /tmp/lint.log 2>&1 && npx prettier --check --ignore-unknown "${changed[@]:-package.json}" > /tmp/format.log 2>&1
then echo "CHECK types-and-lint pass"
else tail -n 40 /tmp/types.log /tmp/lint.log /tmp/format.log; echo "CHECK types-and-lint fail $(cat /tmp/types.log /tmp/lint.log /tmp/format.log 2>/dev/null | grep -E 'error|\[warn\]' | head -4 | tr '\n' ' ')"; fi
rm -f /tmp/types.log /tmp/lint.log /tmp/format.log

node "$VERIFY/files/own-tests.mjs"
git reset -q --hard
