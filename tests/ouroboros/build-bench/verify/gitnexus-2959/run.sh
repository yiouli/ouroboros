export GITNEXUS_NO_GLOBAL_IGNORE=1
node "$VERIFY/files/graph.mjs"
cd gitnexus

suite=$(git ls-files test | grep external-import-conformance.test.ts | head -1)
rm -f /tmp/suite.json
npx vitest run "$suite" --reporter=json --outputFile=/tmp/suite.json > /tmp/suite.log 2>&1
node "$VERIFY/files/suite.mjs" "$suite" /tmp/suite.json

# The benchmark's timing limits depend on the machine; what it resolves and how much it keeps do not.
bench=""
for b in import-target kotlin-import-target; do
  [ -f "bench/$b/measure.mjs" ] || continue
  started=$SECONDS
  timeout 300 node --expose-gc --import tsx "bench/$b/measure.mjs" --check > /tmp/bench.log 2>&1
  code=$?
  echo "$b took $((SECONDS - started)) s, exit $code"
  [ $code = 0 ] && continue
  [ $code = 124 ] && bench="$bench $b: not done after 300 s" && continue
  bench="$bench $(node "$VERIFY/files/bench.mjs" "$b" /tmp/bench.log)"
done
if [ -z "${bench// /}" ]; then echo "CHECK bench pass"; else echo "CHECK bench fail ${bench:0:900}"; fi

# Tests that call the resolvers by their internal names or pin the guesses the issue removes: the change's own copies.
own() { npx vitest run "$@" --reporter=json --outputFile=/tmp/own.json > /tmp/own.log 2>&1; node "$VERIFY/files/own.mjs" /tmp/own.json; }
rm -f /tmp/own-failures.txt
npx tsc --noEmit > /tmp/types.log 2>&1 || grep -m 3 'error TS' /tmp/types.log > /tmp/own-failures.txt
[ -s /tmp/own-failures.txt ] || : > /tmp/own-failures.txt
own $(cat "$VERIFY/files/internal-tests.txt" | xargs ls 2>/dev/null) >> /tmp/own-failures.txt
# The other tests of import and scope resolution: as they were at the base.
if [ "$CHANGE" != real ]; then rm -rf test; git checkout -q "$BASE" -- test; fi
own $(git ls-tree -r --name-only "$BASE" -- test/unit/scope-resolution test/unit/import-resolvers test/integration/resolvers | grep '\.test\.ts$' \
  | grep -E '^test/unit|/(c|cpp|go|kotlin|php|ruby|swift|dart|cobol|java)[-.][^/]*$' \
  | grep -vFf "$VERIFY/files/internal-tests.txt" | grep -v external-import-conformance | xargs ls 2>/dev/null) >> /tmp/own-failures.txt
cat /tmp/own-failures.txt
if grep -qv ' tests in ' /tmp/own-failures.txt
then echo "CHECK existing-tests fail $(grep -v ' tests in ' /tmp/own-failures.txt | head -6 | tr '\n' ';' | cut -c1-900)"
else echo "CHECK existing-tests pass"; fi
git reset -q --hard
