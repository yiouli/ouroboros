set -e
# The environment's own uv is too old to read this project's lock file.
[ -x /work/uv/bin/uv ] || UV_TOOL_BIN_DIR=/work/uv/bin UV_TOOL_DIR=/work/uv/tools uv tool install -q uv
export UV_PROJECT_ENVIRONMENT=/work/venv-fastmcp
/work/uv/bin/uv sync -q --frozen --python 3.13
/work/uv/bin/uv pip install -q -p /work/venv-fastmcp/bin/python ruff==0.14.10
