set -e
export SETUPTOOLS_SCM_PRETEND_VERSION=9.1.0
V=/work/venv-pytest-13893
[ -d $V ] || uv venv -q -p 3.12 $V
uv pip install -q -p $V/bin/python -e . attrs hypothesis mock requests setuptools xmlschema argcomplete pytest-xdist pre-commit
# Not 3.13 or later: Sphinx stumbles there on classes that say they live in another module (sphinx-doc/sphinx#14345).
[ -d $V-docs312 ] || uv venv -q -p 3.12 $V-docs312
uv pip install -q -p $V-docs312/bin/python -e . -r doc/en/requirements.txt
