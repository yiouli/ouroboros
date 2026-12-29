set -e
export HUSKY=0 PLAYWRIGHT_BROWSERS_PATH=/work/pw SKIP_FETCH_NIGHTLY_TRANSLATIONS=1
corepack enable
pnpm install --frozen-lockfile
npx playwright install --with-deps chromium > /dev/null
# The project's own end-to-end test app: the real app on mocked data. It gets the fixed data of verify-data.ts, and
# real paths instead of the demo's hash paths. The change's edits to this app are put aside for the build.
if [ "$CHANGE" != real ]; then git checkout -q "$BASE" -- test/e2e/app; fi
cp "$VERIFY/files/verify-data.ts" test/e2e/app/src/
sed -i -e '1i import { verifyData } from "./verify-data";' -e 's/await scenario(hass);/await scenario(hass); verifyData(hass);/' test/e2e/app/src/ha-test.ts
grep -q 'verifyData(hass)' test/e2e/app/src/ha-test.ts
sed -i '/E2E-TEST/{n;s/__DEMO__: true/__DEMO__: false/}' build-scripts/bundle.cjs
grep -A1 E2E-TEST build-scripts/bundle.cjs | grep -q '__DEMO__: false'
rm -rf test/e2e/app/dist
./node_modules/.bin/gulp build-e2e-test-app-e2e
git reset -q --hard; git clean -fdq
