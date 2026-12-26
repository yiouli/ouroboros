set -e
# The packages as they were when the work on the issue began: later ones break Scrapy's own tests of that time.
DATE=2026-09-16 OLDEST=3.10 TOX=$BASE
# By its last PR the real change's branch had dropped Python 3.10 and raised some pins.
if [ "$CHANGE" = real ]; then DATE=2026-10-21 OLDEST=3.11 TOX=HEAD; fi

V=/work/venv-scrapy
[ -x $V/bin/python ] || uv venv -q -p 3.13 $V
uv pip install -q -p $V/bin/python --exclude-newer $DATE -e . aiohttp attrs 'pexpect>=4.8.0' psutil 'pyftpdlib>=2.0.1' pygments \
  pytest pytest-cov pytest-rerunfailures pytest-timeout pytest-xdist 'pytest-twisted>=1.14.3' sybil

# Type checking as the project's tox.ini has it, on the oldest Python.
T=/work/venv-scrapy-types-$OLDEST
[ -x $T/bin/python ] || uv venv -q -p $OLDEST $T
git show "$TOX:tox.ini" | python3 -I "$VERIFY/files/mypy-deps.py" > /tmp/mypy-deps.txt
uv pip install -q -p $T/bin/python --exclude-newer $DATE -e . -r /tmp/mypy-deps.txt
ln -sfn $T /work/venv-scrapy-types
