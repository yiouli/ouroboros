set -e
corepack enable
pnpm install --frozen-lockfile --filter '@ai-sdk/google...' --filter ai-repo --ignore-scripts
pnpm turbo build --filter '@ai-sdk/google^...'
