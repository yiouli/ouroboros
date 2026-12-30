set -eu
[ -d /work/verify-repo ] || exit 1
export PATH="/work/node-$(tr -d 'v \n' < .nvmrc)/bin:$PATH"
# From here on a failed step is a result, not the end.
set +e
L=$(mktemp -d)
mkdir -p src/verify-1473
cp "$VERIFY/files/pauseVoiceover.test.tsx" src/verify-1473/
timeout 15m npx vitest --run --testTimeout=60000 --reporter=default --reporter=json --outputFile.json="$L/pause.json" src/verify-1473 > "$L/pause.log" 2>&1
rm -rf src/verify-1473
grep -vE '^\s+at ' "$L/pause.log" | tail -c 6000
node "$VERIFY/files/report.mjs" "$L/pause.json"

# The whole suite takes minutes. Under load a test can run out of time, so the files that fail run once more on their own.
timeout 25m npx vitest --run --reporter=default --reporter=json --outputFile.json="$L/all.json" > "$L/all.log" 2>&1; all=$?
if [ $all != 0 ]; then
  files=$(node -e 'for (const f of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).testResults) if (f.status !== "passed") console.log(require("path").relative(".", f.name))' "$L/all.json")
  [ -n "$files" ] && timeout 10m npx vitest --run $files > "$L/again.log" 2>&1; all=$?
fi
if [ $all = 0 ]; then echo "CHECK existing-tests pass"
else tail -60 "$L/again.log" "$L/all.log"; echo "CHECK existing-tests fail $(grep -hE '^ *(FAIL|Error:|AssertionError)' "$L/again.log" | sort -u | head -8 | tr '\n' ' ')"; fi

bad=""
step() { local n=$1; shift; timeout 15m "$@" > "$L/$n.log" 2>&1 || { bad="$bad $n: $(grep -E 'error|Error|missing|✖|×' "$L/$n.log" | head -4 | cut -c1-200 | tr '\n' ' ');"; echo "== $n"; tail -30 "$L/$n.log"; }; }
step lint npm run lint
step typecheck npx tsc --noEmit
step typecheck-tests npx tsc -p tsconfig.test.json --noEmit
step docs npm run docs:check
step build npx vite build
echo "CHECK lint-types-build $([ -z "$bad" ] && echo pass || echo "fail $bad")"
step2=$(timeout 5m npm run i18n:check 2>&1) && echo "CHECK every-language pass" || echo "CHECK every-language fail $(echo "$step2" | tail -8 | tr '\n' ' ' | cut -c1-600)"
git clean -fdq
