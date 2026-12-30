set -eu
[ -d /work/verify-repo ] || exit 1
corepack enable
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
cd ui
pnpm install --frozen-lockfile
[ -d /work/argo-browser/node_modules/playwright ] || { mkdir -p /work/argo-browser; npm install -s --prefix /work/argo-browser playwright@1.57.0; }
PLAYWRIGHT_BROWSERS_PATH=/work/pw /work/argo-browser/node_modules/.bin/playwright install --with-deps chromium > /dev/null
