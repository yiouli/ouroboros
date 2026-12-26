export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_verify_deps_before_run=false pnpm_config_verify_deps_before_run=false
P=packages/diagrammatic
timeout 900 node "$VERIFY/files/drive.mjs" /work/aui-tools "$PWD/$P"

cd $P
# A pictogram spec with its number of units, and one that must stay an error.
cat > src/verify-spec-type.ts <<'TS'
import type { ChartSpec } from "./spec/index";
export const good: ChartSpec = { type: "pictogram", items: [{ label: "A", value: 20 }], unit: 10 };
export const text: ChartSpec = { type: "line", data: [1, 2], unit: "percent" };
TS
pnpm exec tsc --noEmit > /tmp/types.log 2>&1
rm src/verify-spec-type.ts
if grep -q '^src/verify-spec-type' /tmp/types.log
then echo "CHECK pictogram-spec-type fail $(grep '^src/verify-spec-type' /tmp/types.log | head -2 | cut -c1-300 | tr '\n' ' ')"; else echo "CHECK pictogram-spec-type pass"; fi
if grep 'error TS' /tmp/types.log | grep -vq '^src/verify-spec-type'
then echo "CHECK typecheck fail $(grep 'error TS' /tmp/types.log | grep -v '^src/verify-spec-type' | head -4 | cut -c1-300 | tr '\n' ' ')"
elif grep -q . /tmp/types.log && ! grep -q 'error TS' /tmp/types.log
then echo "CHECK typecheck fail tsc: $(tail -3 /tmp/types.log | tr '\n' ' ')"; else echo "CHECK typecheck pass"; fi

tests() { # <item id> <vitest files...>
  if pnpm exec vitest run "${@:2}" > "/tmp/$1.log" 2>&1
  then echo "CHECK $1 pass"
  else tail -80 "/tmp/$1.log"; echo "CHECK $1 fail $(sed 's/\x1b\[[0-9;]*m//g' "/tmp/$1.log" | grep -E '^ *(FAIL|Error:|AssertionError)' | sort -u | head -8 | cut -c1-200 | tr '\n' ' ')"; fi
}
tests own-suite
# The project's own tests as they were at the base.
FILES=$(git ls-tree -r --name-only "$BASE" src | grep -E '\.test\.tsx?$|testUtils\.tsx$')
for f in $FILES; do git show "$BASE:$P/$f" > "$f"; done
# Left out: one pins that a constant value sits at the plot's edge, one reads what an internal function returns.
tests existing-tests -t '^(?!.*(survives a zero-width domain|labels the largest marks and skips crowded leaves))' $(echo "$FILES" | grep '\.test\.')
git checkout -q HEAD -- . && git clean -fdq .
cd ../..
if node scripts/check-changesets.mjs > /tmp/changesets.log 2>&1
then echo "CHECK changesets pass"; else echo "CHECK changesets fail $(tail -3 /tmp/changesets.log | tr '\n' ' ')"; fi
