export PATH=/work/venv-pydantic-ai/bin:$PATH PYRIGHT_PYTHON_IGNORE_WARNINGS=1 VIRTUAL_ENV=/work/venv-pydantic-ai COLUMNS=150
unset CI
LOG=$(mktemp -d)
PKG=src/pydantic_ai_harness/pydantic_ai_harness
say() { if [ -s "$2" ]; then echo "CHECK $1 fail $(head -c 1200 "$2" | tr '\n' ' ')"; else echo "CHECK $1 pass"; fi; }

# How the feature behaves, through the public API.
python "$VERIFY/files/checks.py"

# How it is typed: the files stand in the tests folder, so the project's own strict settings apply.
cp "$VERIFY"/files/typing_*.py tests/
python "$VERIFY/files/typing_checks.py"
rm -f tests/typing_*.py

# CI's gates on the change as it stands: format, lint, function complexity, strict types.
: > "$LOG/lint"
git diff --name-only --diff-filter=AMR "$BASE" HEAD -- '*.py' > "$LOG/py"
if [ -s "$LOG/py" ]; then
  xargs ruff format --check < "$LOG/py" > "$LOG/o" 2>&1 || { echo "ruff format:"; head -5 "$LOG/o"; } >> "$LOG/lint"
  xargs ruff check < "$LOG/py" > "$LOG/o" 2>&1 || { echo "ruff check:"; head -12 "$LOG/o"; } >> "$LOG/lint"
fi
python scripts/check_complexity.py --base "$BASE" > "$LOG/o" 2>&1 || { echo "complexity:"; tail -12 "$LOG/o"; } >> "$LOG/lint"
pyright "$PKG/spend_limits" "$PKG/spend" tests/harness/spend_limits > "$LOG/o" 2>&1 || { echo "pyright:"; grep -E "error" "$LOG/o" | head -6; } >> "$LOG/lint"
cat "$LOG/lint"
say lint-and-types "$LOG/lint"

# The project's documentation checks on the change's own pages, and its tests as they were at the base.
rm -rf tests; git checkout -q "$BASE" -- tests
: > "$LOG/tests"
python -m pytest -q -p no:cacheprovider -n 4 --dist=loadgroup tests/harness/spend_limits tests/harness/test_callback_events.py \
  tests/harness/test_capability_combine.py tests/harness/test_docs_parity.py tests/harness/test_doc_snippets.py \
  --deselect tests/harness/spend_limits/test_postgres.py > "$LOG/o" 2>&1 || { grep -E '^(FAILED|ERROR)' "$LOG/o" | head -6; echo "exit"; } > "$LOG/tests"
tail -30 "$LOG/o"
git reset -q --hard HEAD; git clean -fdq tests
say existing-tests "$LOG/tests"

# CI holds every change to full line and branch coverage; here, the lines the change adds to the package.
rm -rf .coverage; mkdir -p .coverage
python -m coverage run --include="$PKG/spend_limits/*" -m pytest -q -p no:cacheprovider tests/harness/spend_limits \
  --deselect tests/harness/spend_limits/test_postgres.py > "$LOG/o" 2>&1; tail -5 "$LOG/o"
python -m coverage combine -q > /dev/null 2>&1; python -m coverage json -q --fail-under=0 -o "$LOG/cov.json"
git diff -U0 "$BASE" HEAD -- "$PKG/spend_limits" > "$LOG/diff"
python "$VERIFY/files/coverage_check.py" "$LOG/cov.json" "$LOG/diff"
rm -rf .coverage
