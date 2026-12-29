export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PAYLOAD_DATABASE=sqlite NODE_OPTIONS=--no-deprecation TURBO_TELEMETRY_DISABLED=1
unset CI
rm -rf test/verify-18333; mkdir test/verify-18333
cp "$VERIFY"/files/*.ts test/verify-18333/
for f in vercel suffix gcs r2 uploadthing; do
  rm -f /tmp/v.json
  timeout 300 pnpm exec vitest --run --project int --reporter=default --reporter=json --outputFile.json=/tmp/v.json "test/verify-18333/$f.int.spec.ts"
  node "$VERIFY/files/report.mjs" /tmp/v.json
done
rm -rf test/verify-18333
# The project's own unit tests as they were at the base.
specs=$(git ls-tree -r --name-only "$BASE" packages/payload/src/uploads packages/plugin-cloud-storage packages/storage-* | grep '\.spec\.ts$')
git checkout -q "$BASE" -- $specs
if [ "$CHANGE" = real ]; then git checkout -q HEAD -- $specs; fi
pnpm exec vitest --run --project unit $specs > /tmp/own.log 2>&1; own=$?
git checkout -q HEAD -- .
pnpm turbo build --filter payload --filter @payloadcms/plugin-cloud-storage --filter '@payloadcms/storage-*' > /tmp/build.log 2>&1; build=$?
if [ $own = 0 ] && [ $build = 0 ]; then echo "CHECK existing-tests pass"
else tail -60 /tmp/own.log; grep -E 'error|ERROR' /tmp/build.log | head -20; echo "CHECK existing-tests fail $(grep -hE '^ *FAIL|error TS' /tmp/own.log /tmp/build.log | sort -u | head -5 | tr '\n' ' ')"; fi
