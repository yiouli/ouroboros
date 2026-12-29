set -e
[ -d /work/venv-pytest ] || uv venv -q -p 3.12 /work/venv-pytest
export SETUPTOOLS_SCM_PRETEND_VERSION=9.2.0
uv pip install -q -p /work/venv-pytest/bin/python -e . attrs hypothesis mock requests setuptools xmlschema argcomplete
