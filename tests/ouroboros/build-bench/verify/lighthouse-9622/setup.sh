set -eu
[ -d /work/verify-repo ] || exit 1
export HUSKY=0 PUPPETEER_SKIP_DOWNLOAD=1
command -v yarn >/dev/null || npm install -g yarn@1.22.22
KEY=$(cat yarn.lock package.json | sha256sum | cut -c1-16)
if [ "$(cat node_modules/.bench-key 2>/dev/null)" != "$KEY" ]; then
  yarn install --frozen-lockfile --network-timeout 1000000 || yarn install --frozen-lockfile --network-timeout 1000000
  echo "$KEY" > node_modules/.bench-key
fi
yarn build-report
yarn i18n:collect-strings
yarn reset-link
