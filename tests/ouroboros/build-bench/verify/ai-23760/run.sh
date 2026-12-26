cd packages/google
cp "$VERIFY/files/verify-23760.test.ts" src/
pnpm exec vitest --config vitest.node.config.js --run src/verify-23760.test.ts --reporter=json --outputFile=/tmp/v.json
node "$VERIFY/files/report.mjs" /tmp/v.json
rm src/verify-23760.test.ts
# The project's own tests as they were at the base; the one test that pinned the bug is left out.
git show "$BASE:packages/google/src/google-json-accumulator.test.ts" > src/google-json-accumulator.test.ts
git show "$BASE:packages/google/src/google-language-model.test.ts" > src/google-language-model.test.ts
if [ "$CHANGE" = real ]; then git checkout -q HEAD -- src; fi
if pnpm exec vitest --config vitest.node.config.js --run -t '^(?!.*should skip args with no resolvable value)' > /tmp/own.log 2>&1 && pnpm type-check > /tmp/types.log 2>&1
then echo "CHECK existing-tests pass"
else tail -40 /tmp/own.log /tmp/types.log; echo "CHECK existing-tests fail $(grep -hE 'FAIL|error TS' /tmp/own.log /tmp/types.log | head -4 | tr '\n' ' ')"; fi
git checkout -q HEAD -- src
cd ../..
if [ "$CHANGE" = real ] || git diff --name-only --diff-filter=A "$BASE" HEAD -- '.changeset/*.md' | xargs -r grep -lE "@ai-sdk/google['\"]: *patch" | grep -q .
then echo "CHECK changeset pass"; else echo "CHECK changeset fail no changeset with a patch bump for @ai-sdk/google"; fi
