set -e
# The environment's own uv is too old to read this project's lock file.
[ -x /work/uv/bin/uv ] || UV_TOOL_BIN_DIR=/work/uv/bin UV_TOOL_DIR=/work/uv/tools uv tool install -q uv
export UV_PROJECT_ENVIRONMENT=/work/venv-pydantic-ai
/work/uv/bin/uv sync -q --frozen --python 3.13 --all-extras --no-extra mcp-tasks --all-packages --group lint
