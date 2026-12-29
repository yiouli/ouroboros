export PLAYWRIGHT_BROWSERS_PATH=/work/pw
# say <id> <log>: the CHECK line of a command that just ended, with the end of its log as the reason
say() { if [ $? = 0 ]; then echo "CHECK $1 pass"; else echo "CHECK $1 fail $(grep -v '^\s*$' "$2" | grep -i 'error\|fail\|warn\|✖\|×' | head -8 | sed 's/\x1b\[[0-9;]*m//g' | tr '\n' ';' | cut -c1-900)"; fi; }
vitest="./node_modules/.bin/vitest run --config test/vitest.config.ts"

node "$VERIFY/files/checks.mjs" test/e2e/app/dist

skill=.agents/skills/ha-frontend-query-params/SKILL.md
if ! grep -q '^name: *"\?ha-frontend-query-params' $skill 2>/dev/null; then echo "CHECK skill fail no $skill with that name in it"
elif ! grep -q ha-frontend-query-params AGENTS.md; then echo "CHECK skill fail AGENTS.md, which lists the skills, does not list it"
else echo "CHECK skill pass"; fi

# What CI holds a merge on, over the files the change touches
./node_modules/.bin/gulp gather-gallery-pages > /dev/null 2>&1
rm -rf node_modules/.cache/typescript # its record of the last run mixes up changes
pnpm run lint:types > /tmp/types.log 2>&1; say types /tmp/types.log
git diff --name-only --diff-filter=d "$BASE" HEAD > /tmp/changed
grep -E '^(src|demo/src|gallery/src|cast/src|landing-page/src)/.*\.ts$' /tmp/changed > /tmp/sources
{ [ ! -s /tmp/changed ] || { ./node_modules/.bin/eslint --quiet $(cat /tmp/sources) && ./node_modules/.bin/prettier --check --ignore-unknown $(cat /tmp/changed) && ./node_modules/.bin/lit-analyzer --quiet $(cat /tmp/sources); }; } > /tmp/lint.log 2>&1 < /dev/null; say lint /tmp/lint.log

# The change's own tests
tests=$(grep -E '^test/.*\.test\.ts$' /tmp/changed | grep -v '^test/e2e/')
if [ -z "$tests" ]; then echo "CHECK own-tests pass"; else $vitest $tests > /tmp/own.log 2>&1; say own-tests /tmp/own.log; fi

# The project's tests around the code, as they were before
rm -rf test/common test/components test/layouts test/panels test/test_helper test/mixins; git checkout -q "$BASE" -- test
$vitest test/common/url test/common/navigate.test.ts test/common/dom/is-navigation-click.test.ts test/layouts test/components test/panels/marketplace test/panels/config -t '^(?!.*sees all of)' \
  $(for f in panels/marketplace/dashboard panels/marketplace/dashboard-repositories panels/config/integrations/dialog-live-log panels/config/integrations/matter/matter-network-data \
    components/ha-control-number-buttons components/ha-tab components/ha-form/ha-form-conditions; do echo "--exclude test/$f.test.ts"; done) > /tmp/existing.log 2>&1; say existing-tests /tmp/existing.log
git reset -q --hard; git clean -fdq
