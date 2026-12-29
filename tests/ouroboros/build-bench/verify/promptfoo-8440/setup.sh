set -e
node --version
# node_modules stays between changes, so it is installed again only when the lock file differs.
LOCK=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ "$(cat node_modules/.verify-lock 2>/dev/null)" != "$LOCK" ]; then
  HUSKY=0 npx -y npm@11.11.0 ci --no-audit --no-fund
  echo "$LOCK" > node_modules/.verify-lock
fi
# The package as users import it, without the web app.
rm -rf dist
NODE_OPTIONS=--max-old-space-size=8192 npx tsdown
test -f dist/src/index.js
npx tsx scripts/postbuild.ts || true
