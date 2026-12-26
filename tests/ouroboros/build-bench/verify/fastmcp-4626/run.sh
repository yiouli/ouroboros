export PATH=/work/venv-fastmcp/bin:$PATH
LOG=$(mktemp -d)
for c in inherited-in-schema inherited-required inherited-in-body child-flat parent-not-a-union every-level child-overrides refs-resolve cycles one-argument; do
  timeout 60 python "$VERIFY/files/checks.py" $c || echo "CHECK $c fail stopped with exit $?"
done

if ruff check . > "$LOG/static" 2>&1 && ruff format --check . >> "$LOG/static" 2>&1 && ty check >> "$LOG/static" 2>&1
then echo "CHECK static-checks pass"
else tail -60 "$LOG/static"; echo "CHECK static-checks fail $(grep -E '^(error|Would reformat|  *-->)|^[A-Z]+[0-9]+ ' "$LOG/static" | head -6 | tr '\n' ' ')"; fi

# The OpenAPI tests as the change leaves them, then as they were at the base. The two files that only time code are left out.
DIRS="tests/server/providers/openapi tests/utilities/openapi"
own() { python -m pytest -q -n 4 -p no:cacheprovider $DIRS --ignore-glob='*performance*' > "$LOG/own-$1" 2>&1; }
ok=1
own head || ok=0
if [ "$CHANGE" != real ]; then
  rm -rf $DIRS; git checkout -q "$BASE" -- $DIRS
  own base || ok=0
  git reset -q --hard; git clean -fdq
fi
if [ $ok = 1 ]; then tail -qn 1 "$LOG"/own-*; echo "CHECK existing-tests pass"
else tail -qn 40 "$LOG"/own-*; echo "CHECK existing-tests fail $(grep -hE '^(FAILED|ERROR)' "$LOG"/own-* | head -5 | tr '\n' ' ')"; fi
