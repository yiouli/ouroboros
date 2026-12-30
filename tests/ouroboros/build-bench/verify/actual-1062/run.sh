[ -d /work/verify-repo ] || exit 1 # it resets the checkout it runs in
YARN="node $PWD/.yarn/releases/yarn-4.19.0.cjs"
unset CI
export TZ=UTC
OUT=$(mktemp -d)

# 1. Our own checks, through the public API. The file stays out of the lint and the type check below.
cp "$VERIFY/files/schedules-1062.test.ts" packages/api/
(cd packages/api && timeout 15m $YARN vitest --run schedules-1062.test.ts --reporter=default --reporter=json --outputFile.json="$OUT/own.json") 2>&1 | tail -150
rm -f packages/api/schedules-1062.test.ts
node "$VERIFY/files/report.mjs" "$OUT/own.json"

# 2. What CI requires: the project's tests around schedules in the base's version and in the change's, lint and types.
failed=
part() { # <name> <command>...
  local name=$1; shift
  timeout 20m "$@" > "$OUT/$name.log" 2>&1 && return
  echo "== $name"; tail -c 6000 "$OUT/$name.log"
  failed="$failed $name: $(grep -E ' FAIL |error TS|×|Format issues' "$OUT/$name.log" | sort -u | head -4 | cut -c1-200 | tr '\n' ' ')"
}
tests() { # <name>
  part "$1-core" env ENV=node $YARN workspace @actual-app/core vitest --run schedule forecast src/server/rules src/shared/rules goal-template transaction-rules
  part "$1-api" $YARN workspace @actual-app/api vitest --run methods.test.ts
  part "$1-client" $YARN workspace @actual-app/web vitest --run chedule orecast alidateAutomation applyRules
}
tests change
part lint $YARN lint
part types $YARN typecheck
SPECS=$(git diff --name-only --diff-filter=MD "$BASE" HEAD -- 'packages/loot-core/src/**.test.ts' 'packages/api/*.test.ts' 'packages/desktop-client/src/**.test.ts*')
if [ -n "$SPECS" ]; then git checkout -q "$BASE" -- $SPECS; tests base; git reset -q --hard; fi
if [ -z "$failed" ]; then echo "CHECK existing-tests pass"; else echo "CHECK existing-tests fail$(echo "$failed" | tr '\n' ' ' | cut -c1-900)"; fi
