set -eu
[ -d /work/verify-repo ] || exit 1
corepack enable
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
[ -d /work/venv-jgis ] || { uv venv -q --seed -p 3.12 /work/venv-jgis; /work/venv-jgis/bin/pip install -q --group build 'jupyter-collaboration>=5,<6' 'jupyterlab>=4.6,<5'; }
export PATH=/work/venv-jgis/bin:$PATH
pnpm install --frozen-lockfile
# Playwright and Galata, from the project's own browser tests.
(cd ui-tests && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile && PLAYWRIGHT_BROWSERS_PATH=/work/pw pnpm exec playwright install --with-deps chromium)
