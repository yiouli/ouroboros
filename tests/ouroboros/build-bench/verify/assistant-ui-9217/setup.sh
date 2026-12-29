set -e
# The checks' own tools: a bundler and the driver of the environment's Google Chrome.
if [ ! -f /work/aui-tools/.done ]; then
  mkdir -p /work/aui-tools && cd /work/aui-tools
  npm init -y > /dev/null && npm install --no-audit --no-fund esbuild@0.25.12 playwright-core@1.56.1
  command -v google-chrome > /dev/null || npx -y playwright-core@1.56.1 install --with-deps chrome
  touch .done
  cd - > /dev/null
fi
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
corepack enable
# x-buildutils and x-react18 are the package's only workspace dependencies, and neither has a build step.
pnpm install --frozen-lockfile --ignore-scripts --filter 'diagrammatic...' --filter .
