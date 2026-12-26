set -e
corepack enable
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
pnpm install --frozen-lockfile
