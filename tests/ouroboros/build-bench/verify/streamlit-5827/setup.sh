set -e
export PATH=/work/st-tools/bin:$PATH
if [ ! -x /work/st-tools/bin/protoc ]; then
  python3 -m venv /work/st-tools
  /work/st-tools/bin/pip install -q uv==0.11.8
  curl -fsSL --retry 5 -o /tmp/protoc.zip https://github.com/protocolbuffers/protobuf/releases/download/v26.1/protoc-26.1-linux-x86_64.zip
  unzip -qo /tmp/protoc.zip -d /work/st-tools bin/protoc 'include/*'
fi
# The base has no lock file of its own: its dependencies are taken as they were when it was the newest commit.
if ! git ls-files --error-unmatch uv.lock > /dev/null 2>&1; then rm -f uv.lock; export UV_EXCLUDE_NEWER=2026-04-17T00:00:00Z; fi
uv sync -q --python 3.12 --group dev
# mypy reports false errors from a cache that another change left.
rm -rf .mypy_cache
rm -rf lib/streamlit/proto/*_pb2.py lib/streamlit/proto/*_pb2.pyi lib/streamlit/static frontend/app/build frontend/protobuf/proto.js frontend/protobuf/proto.d.ts
.venv/bin/python -c 'import mypy_protobuf'
PATH=$PWD/.venv/bin:$PATH protoc --proto_path=proto --python_out=lib --mypy_out=lib proto/streamlit/proto/*.proto
cd frontend
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 YARN_ENABLE_HARDENED_MODE=0
yarn install --immutable
yarn workspace @streamlit/protobuf run generate-protobuf
yarn workspaces foreach --recursive --topological --parallel --from @streamlit/app --exclude @streamlit/lib run build
cp -r app/build ../lib/streamlit/static
