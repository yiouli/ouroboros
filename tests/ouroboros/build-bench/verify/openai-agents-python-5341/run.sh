export PATH=/work/venv-openai-agents/bin:$PATH VIRTUAL_ENV=/work/venv-openai-agents
export OLD_PYTHON=/work/venv-openai-agents-old/bin/python
unset CI OPENAI_API_KEY
LOG=$(mktemp -d)

# Whose tool runs after a pause, a save and a resume, through the public API.
python "$VERIFY/files/checks.py"

# CI's lint and typecheck jobs on the change as it stands.
mypy src > "$LOG/mypy" 2>&1 & MYPY=$!
pyright --project pyrightconfig.json --threads 3 > "$LOG/pyright" 2>&1 & PYRIGHT=$!
: > "$LOG/lint"
ruff format --check > "$LOG/o" 2>&1 || { echo "ruff format:"; head -5 "$LOG/o"; } >> "$LOG/lint"
ruff check > "$LOG/o" 2>&1 || { echo "ruff check:"; head -12 "$LOG/o"; } >> "$LOG/lint"
python .github/scripts/check_optional_truthiness.py src/agents > "$LOG/o" 2>&1 || { echo "optional truthiness:"; head -5 "$LOG/o"; } >> "$LOG/lint"
wait $MYPY || { echo "mypy:"; grep error "$LOG/mypy" | head -6; } >> "$LOG/lint"
wait $PYRIGHT || { echo "pyright:"; grep error "$LOG/pyright" | head -6; } >> "$LOG/lint"
cat "$LOG/lint"
if [ -s "$LOG/lint" ]; then echo "CHECK lint-and-types fail $(head -c 1200 "$LOG/lint" | tr '\n' ' ')"; else echo "CHECK lint-and-types pass"; fi

# The whole test suite as the change leaves it, then the RunState tests as they were at the base. Left out: tests this
# environment breaks (Ctrl-C in a background process, rclone missing), and base tests that pin the schema version.
ok=1
python -m pytest -q -p no:cacheprovider -n 4 --dist worksteal -m "not serial" --ignore tests/test_code_change_verification_runner.py \
  --deselect tests/sandbox/integration_tests/test_runner_pause_resume.py::test_runner_preserves_unix_local_lifecycle_state_across_pause_and_resume \
  > "$LOG/own-head" 2>&1 || ok=0
rm -rf tests; git checkout -q "$BASE" -- tests
python -m pytest -q -p no:cacheprovider -n 4 --dist worksteal tests/test_run_state*.py \
  --deselect tests/test_run_state_compatibility_corpus.py::test_historical_fixture_corpus_matches_supported_schema_versions \
  --deselect tests/test_run_state.py::TestRunStateSerializationEdgeCases::test_supported_schema_versions_match_released_boundary \
  --deselect tests/test_run_state.py::TestRunState::test_tool_guardrail_boundary_requires_its_schema_version \
  > "$LOG/own-base" 2>&1 || ok=0
git reset -q --hard; git clean -fdq
if [ $ok = 1 ]; then tail -qn 1 "$LOG"/own-*; echo "CHECK existing-tests pass"
else tail -qn 40 "$LOG"/own-*; echo "CHECK existing-tests fail $(grep -hE '^(FAILED|ERROR)' "$LOG"/own-* | head -8 | cut -c1-250 | tr '\n' ' ')"; fi
