node "$VERIFY/files/checks.mjs"

# The issue's TypeScript, against the package's types. Its untyped parameters need noImplicitAny off, as in the issue.
mkdir -p verify-consumer
cp "$VERIFY/files/consumer.ts" verify-consumer/
echo '{"extends":"../tsconfig.json","compilerOptions":{"noEmit":true,"composite":false,"declaration":false,"declarationMap":false,"noImplicitAny":false,"rootDir":".."},"include":["consumer.ts","../src/types/globals.d.ts","../src/types/optional-deps.d.ts"],"exclude":[]}' > verify-consumer/tsconfig.json
npx tsc -p verify-consumer/tsconfig.json --pretty false > /tmp/consumer.log 2>&1
if [ $? = 0 ]; then echo "CHECK typescript pass"
elif grep -q '^verify-consumer/' /tmp/consumer.log; then cat /tmp/consumer.log; echo "CHECK typescript fail $(grep '^verify-consumer/' /tmp/consumer.log | head -4 | cut -c1-250 | tr '\n' ' ')"
elif grep -q '^src/' /tmp/consumer.log; then echo "CHECK typescript pass"  # errors inside the project belong to ci-style
else cat /tmp/consumer.log; echo "CHECK typescript fail tsc did not run"; fi
rm -rf verify-consumer

# As the "Generate Assets" job does.
npm run jsonSchema:generate > /tmp/schema.log 2>&1; GEN=$?
if [ $GEN = 0 ] && git diff --quiet HEAD -- site/static/config-schema.json; then echo "CHECK json-schema-generated pass"
else tail -20 /tmp/schema.log; git diff HEAD -- site/static/config-schema.json | head -60; echo "CHECK json-schema-generated fail generator exit $GEN, $(git diff --numstat HEAD -- site/static/config-schema.json | cut -f1,2 | tr '\t' '/') lines differ"; fi
git checkout -q HEAD -- .

# As the "Style Check" and build jobs do.
BAD=""
step() { local name="$1"; shift; if ! timeout 900 "$@" > /tmp/step.log 2>&1; then echo "--- $name"; tail -40 /tmp/step.log; BAD="$BAD $name: $(grep -aE 'error TS|^[^ ]+ .*━━|\[warn\]|^[0-9]+\)' /tmp/step.log | head -3 | cut -c1-200 | tr '\n' ' ');"; fi; }
step "type check" npx tsc --noEmit --pretty false
step "web app type check" sh -c 'cd src/app && npx tsc -b --pretty false'
step "lint" npx @biomejs/biome ci . --colors=off --diagnostic-level=error
CHANGED=$(git diff --name-only --diff-filter=ACMR "$BASE" HEAD | grep -E '\.(css|scss|html|md|mdc|mdx|yaml|yml)$')
if [ -n "$CHANGED" ]; then step "prettier" npx prettier --check $CHANGED; fi
step "circular imports" sh -c "npx madge \$(git ls-files '*.ts') --circular"
if [ -z "$BAD" ]; then echo "CHECK ci-style pass"; else echo "CHECK ci-style fail$BAD"; fi
git checkout -q HEAD -- .

# The project's own tests as they were at the base.
git checkout -q "$BASE" -- test
npx vitest run --reporter=json --outputFile=/tmp/own.json test/assertions test/evaluator test/evaluator.test.ts test/evaluatorHelpers.test.ts \
  test/util/transform.test.ts test/util/config test/util/provider.test.ts test/providers/index.test.ts test/providers.test.ts test/providers/sagemaker.test.ts \
  test/sagemaker.test.ts test/providers/echo.test.ts test/validators test/types test/prompts test/config-schema.test.ts test/index.test.ts test/redteam/providers > /tmp/own.log 2>&1
node "$VERIFY/files/own-tests.mjs" /tmp/own.json || tail -40 /tmp/own.log
git checkout -q -f HEAD -- . && git clean -fdq test
