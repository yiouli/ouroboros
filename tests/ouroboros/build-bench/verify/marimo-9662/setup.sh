set -e
T=/work/mo-tools
if [ ! -f $T/.done ]; then
  mkdir -p $T && cd $T
  npm init -y > /dev/null && npm install --no-audit --no-fund playwright-core@1.56.1
  python3 -m venv $T/py && $T/py/bin/pip install -q uv==0.11.8
  $T/py/bin/uv venv -q -p 3.12 $T/s3 && $T/py/bin/uv pip install -q -p $T/s3/bin/python 'moto[s3,server]==5.1.4' boto3
  touch .done
  cd - > /dev/null
fi
export PATH=$T/py/bin:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
# The project has no lock file for Python: its dependencies are taken as they were just after the base.
export UV_EXCLUDE_NEWER=2026-06-20T00:00:00Z
[ -d $T/app ] || uv venv -q -p 3.12 $T/app
uv pip install -q -p $T/app/bin/python -e . --group dev --group test --group typecheck ruff==0.15.16
corepack enable
pnpm install --frozen-lockfile
# A failed build is the change's own fault: run.sh reports it, and the pages are then missing.
rm -rf frontend/dist marimo/_static
export NODE_OPTIONS=--max-old-space-size=8192
if ./scripts/buildfrontend.sh > /tmp/mo-build.log 2>&1 && [ -f marimo/_static/index.html ]; then echo ok > /tmp/mo-build.status
else echo failed > /tmp/mo-build.status; tail -40 /tmp/mo-build.log; fi
git checkout -q -- .
