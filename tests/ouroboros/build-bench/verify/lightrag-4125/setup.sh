set -e
T=/work/lr-tools
if [ ! -f $T/.done ]; then
  mkdir -p $T && cd $T
  npm init -y > /dev/null && npm install --no-audit --no-fund bun@1.3.5 playwright-core@1.56.1
  python3 -m venv $T/py && $T/py/bin/pip install -q uv==0.11.8
  touch .done
  cd - > /dev/null
fi
export PATH=$T/node_modules/.bin:$T/py/bin:$PATH
uv sync -q --locked --python 3.12 --extra api --extra offline-storage --extra offline-llm --extra pytest
rm -rf lightrag/api/webui
cd lightrag_webui
bun install --frozen-lockfile
# A failed build is the change's own fault: run.sh reports it, and the pages are then missing.
bun run build > /tmp/lr-build.log 2>&1 && echo ok > /tmp/lr-build.status || { echo failed > /tmp/lr-build.status; tail -40 /tmp/lr-build.log; }
