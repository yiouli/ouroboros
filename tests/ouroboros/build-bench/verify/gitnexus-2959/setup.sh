set -e
export HUSKY=0 GITNEXUS_SKIP_OPTIONAL_GRAMMARS=
rm -rf gitnexus/dist gitnexus-shared/dist gitnexus/tsconfig.tsbuildinfo gitnexus-shared/tsconfig.tsbuildinfo
# Dependencies are installed again only when a lock file differs from the last install in this checkout.
want=$(cat gitnexus-shared/package-lock.json gitnexus/package-lock.json | sha256sum)
if [ "$(cat gitnexus/node_modules/.verify-lock 2>/dev/null)" != "$want" ]; then
  (cd gitnexus-shared && npm ci --no-audit --no-fund && npm run build)
  (cd gitnexus && npm ci --no-audit --no-fund)
  echo "$want" > gitnexus/node_modules/.verify-lock
fi
(cd gitnexus && npm run build)
