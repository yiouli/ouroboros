[ -d /work/verify-repo ] || exit 1 # it resets the checkout it runs in
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 PLAYWRIGHT_BROWSERS_PATH=/work/pw
OUT=$(dirname "$ADAPTER") LOG=$(mktemp -d)
# say <id> <log>: the CHECK line of a command that just ended, with the errors in its log as the reason
say() { if [ $? = 0 ]; then echo "CHECK $1 pass"; else tail -40 "$2"; echo "CHECK $1 fail $(grep -iE 'error|●|✕|warning|unused|unlisted' "$2" | sed 's/\x1b\[[0-9;]*m//g' | head -8 | tr '\n' ';' | cut -c1-900)"; fi; }
cd ui
NODE_ENV=production pnpm build > "$LOG/build" 2>&1 || { tail -40 "$LOG/build"; echo "the UI does not build"; }
[ -f dist/app/index.html ] && timeout 20m node "$VERIFY/files/checks.mjs" "$PWD/dist/app" "$OUT/screens"

{ pnpm lint && pnpm knip; } > "$LOG/lint" 2>&1; say lint "$LOG/lint"

tests=src/app/applications/components
[ "$CHANGE" = real ] || git checkout -q "$BASE" -- $(git ls-tree -r --name-only "$BASE" $tests | grep '\.test\.tsx\?$')
NODE_ENV=test pnpm exec jest $tests > "$LOG/tests" 2>&1; say existing-tests "$LOG/tests"
git reset -q --hard; git clean -fdq
