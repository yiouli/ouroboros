export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
node "$VERIFY/files/checks.mjs"
# The project's own tests of its pools, as they were at the base.
T="pool-worker-exit pool.test custom-pool cancel-run workers-option hook-timeout"
git checkout -q "$BASE" -- test/e2e/test
if (cd test/e2e && CI=true timeout 900 pnpm exec vitest run $T) > /tmp/own.log 2>&1
then tail -8 /tmp/own.log; echo "CHECK existing-tests pass"
else tail -80 /tmp/own.log; echo "CHECK existing-tests fail $(grep -aE 'FAIL|Error:' /tmp/own.log | head -5 | tr '\n' ' ')"; fi
git checkout -q -f HEAD -- . && git clean -fdq
pnpm run lint > /tmp/lint.log 2>&1; LINT=$?
pnpm run typecheck >> /tmp/lint.log 2>&1; TYPES=$?
if [ $LINT = 0 ] && [ $TYPES = 0 ]
then echo "CHECK lint-and-types pass"
else tail -60 /tmp/lint.log; echo "CHECK lint-and-types fail lint exit $LINT, type check exit $TYPES. $(grep -aE 'error TS|^ *[×x] |Found [0-9]+|Format issues' /tmp/lint.log | head -5 | tr '\n' ' '); unformatted by folder: $(grep -aoE '^[^ ]+ \([0-9]+ms\)' /tmp/lint.log | cut -d/ -f1 | sort | uniq -c | tr -s '\n ' ' ')"; fi
