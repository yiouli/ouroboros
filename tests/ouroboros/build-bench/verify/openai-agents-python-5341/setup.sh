set -e
# The environment's own uv is too old to read this project's lock file.
[ -x /work/uv/bin/uv ] || UV_TOOL_BIN_DIR=/work/uv/bin UV_TOOL_DIR=/work/uv/tools uv tool install -q uv
export UV_PROJECT_ENVIRONMENT=/work/venv-openai-agents
/work/uv/bin/uv sync -q --frozen --python 3.12 --all-extras --all-packages --group dev
# The release before the change, which writes the old saves.
[ -d /work/venv-openai-agents-old ] || /work/uv/bin/uv venv -q -p 3.12 /work/venv-openai-agents-old
/work/uv/bin/uv pip install -q -p /work/venv-openai-agents-old/bin/python openai-agents==0.23.1
