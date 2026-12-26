export PATH=/work/st-tools/bin:$PATH YARN_ENABLE_HARDENED_MODE=0
.venv/bin/python "$VERIFY/files/checks.py"

# Runs one command and keeps what it printed when it fails; `failed` collects the names.
try() { local name=$1; shift; if ! "$@" > "/tmp/st-$name.log" 2>&1; then failed="$failed $name"; echo "== $name failed"; tail -60 "/tmp/st-$name.log"; fi; }
item() { if [ -z "$failed" ]; then echo "CHECK $1 pass"; else echo "CHECK $1 fail$failed: $(for n in $failed; do grep -hE '^ *(FAILED|ERROR|FAIL|error|Would reformat|×)|error( TS|:|\[)' "/tmp/st-$n.log" | head -4; done | tr '\n' ' ' | cut -c1-900)"; fi; }

failed=
try ruff .venv/bin/ruff check
try ruff-format .venv/bin/ruff format --check
try mypy .venv/bin/mypy
try ty .venv/bin/ty check
cd frontend
try tsc yarn workspaces foreach --all --parallel run typecheck
try format yarn formatCheck
try lint yarn lint
item static-checks

failed=
# The frontend's tests name internals any design may change, so they run as the change left them, as CI does.
try frontend-tests yarn vitest run --retry 2 lib/src
cd ..
# The Python tests go through st.*, so they run as they were before the change.
if [ "$CHANGE" != real ]; then rm -rf lib/tests; git checkout -q "$BASE" -- lib/tests; fi
uv pip install -q -p .venv/bin/python pytest-xdist
# A failed test gets a second run without the parallel load: a few depend on timing.
pytests() { "$@" -n 8 lib/tests/streamlit/elements lib/tests/streamlit/runtime lib/tests/streamlit/testing || "$@" --last-failed --last-failed-no-failures none lib/tests/streamlit/elements lib/tests/streamlit/runtime lib/tests/streamlit/testing; }
try python-tests pytests .venv/bin/python -m pytest -c lib/pyproject.toml -q --no-cov -m "not performance"
git reset -q --hard; git clean -fdq
item existing-tests
