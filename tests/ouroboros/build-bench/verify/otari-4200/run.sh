set -u
T=/work/otari-tools
export PATH=$T/venv/bin:$PATH TEST_DATABASE_URL=postgresql+psycopg2://otari:otari@localhost:5432/postgres
LOG=$(mktemp -d)
trap 'rm -rf "$LOG"' EXIT

timeout 900 python "$VERIFY/files/checks.py" "$LOG/work" $T/codex/node_modules/.bin/codex

# The project's lint hooks look at Python files only.
lint() { git ls-files -z '*.py' '*.pyi' | xargs -0 ruff "$@" --force-exclude; }
static() {
  local ok=0
  lint check || ok=1
  lint format --check || ok=1
  python scripts/check_architecture.py || ok=1
  python scripts/check_alembic_heads.py || ok=1
  mypy || ok=1
  python scripts/generate_openapi.py --check || ok=1
  return $ok
}
if static > "$LOG/static" 2>&1; then echo "CHECK static-checks pass"
else tail -60 "$LOG/static"; echo "CHECK static-checks fail $(grep -E 'error|would be reformatted|out of date|❌|^[A-Z]+[0-9]+ ' "$LOG/static" | head -5 | tr '\n' ' ')"; fi

# The real change was merged long after the base, so what differs there is mostly other people's work.
near=$({ ls tests/integration/test_*.py | grep -E 'respons|web_|idempotency|client_tool|combined_gateway|otari_tool'; [ "$CHANGE" = real ] || git diff --name-only --diff-filter=d "$BASE" HEAD -- 'tests/integration/test_*.py'; } | sort -u)
# Some of the project's tests race a clock or a child process, so what failed gets a second run.
# The test left out waits for a killed orphan to be gone, and nothing in this container clears those away.
skip=not\ test_hook_run_check_verifier_timeout_also_kills_a_background_child
tests() { python -m pytest "$@" -q -n 4 -k "$skip" || python -m pytest "$@" -q -k "$skip" --last-failed --last-failed-no-failures all; }
if { tests tests/unit && tests $near; } > "$LOG/tests" 2>&1; then echo "CHECK project-tests pass"
else tail -60 "$LOG/tests"; echo "CHECK project-tests fail $(grep -E '^(FAILED|ERROR)' "$LOG/tests" | tail -6 | tr '\n' ' ')"; fi
