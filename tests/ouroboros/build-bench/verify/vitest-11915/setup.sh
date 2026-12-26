set -e
corepack enable
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm install --frozen-lockfile --filter '!docs'
pnpm run build
